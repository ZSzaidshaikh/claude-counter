(() => {
	'use strict';

	const CC_MARKER = 'ClaudeCounter';
	if (window.__ccBridge) return;
	window.__ccBridge = true;

	// For the "Copy report" button: request paths, types and sizes only, no chat text
	const seen = { requests: {}, frames: [], sseTypes: {}, sseEvents: {}, shapes: {}, usage: null };
	const cleanPath = (url) => {
		try {
			return new URL(url, location.origin).pathname.replace(/[0-9a-f]{8}-[0-9a-f-]{27}/gi, ':id');
		} catch {
			return '?';
		}
	};

	// Capture original fetch before anyone else can wrap it
	const originalFetch = window.fetch;

	// Wrap history methods early to detect SPA navigation (before frameworks cache them)
	const originalPushState = history.pushState.bind(history);
	const originalReplaceState = history.replaceState.bind(history);

	history.pushState = function (...args) {
		const result = originalPushState(...args);
		window.dispatchEvent(new CustomEvent('cc:urlchange'));
		return result;
	};

	history.replaceState = function (...args) {
		const result = originalReplaceState(...args);
		window.dispatchEvent(new CustomEvent('cc:urlchange'));
		return result;
	};

	window.fetch = async (...args) => {
		const url = toAbsoluteUrl(args[0]);
		const method = String(args[1]?.method || args[0]?.method || 'GET').toUpperCase();

		// Detect generation start (old completion API and new RPC API)
		if (method === 'POST' && /\/(completion|retry_completion)\b|ConversationService\/PerformAction/.test(url)) {
			post('cc:generation_start', {});
		}

		const response = await originalFetch.apply(window, args);

		const contentType = response.headers.get('content-type') || '';
		if (/\/api\/|rpc/.test(url) && Object.keys(seen.requests).length < 80) {
			seen.requests[`${method} ${cleanPath(url)}`] = `${response.status} ${contentType.split(';')[0]}`;
		}
		if (contentType.includes('event-stream')) {
			handleEventStream(response);
		} else if (contentType.includes('application/connect+proto')) {
			handleConnectStream(response);
		}

		// Catch conversation tree fetches
		if (url && url.includes('/chat_conversations/') && url.includes('tree=')) {
			const meta = getConversationMeta(url);
			if (meta) {
				handleConversationResponse(meta, response);
			}
		}

		return response;
	};

	function post(type, payload) {
		window.postMessage({ cc: CC_MARKER, type, payload }, '*');
	}

	function postResponse(requestId, ok, payload, error) {
		window.postMessage(
			{
				cc: CC_MARKER,
				type: 'cc:response',
				requestId,
				ok,
				payload,
				error
			},
			'*'
		);
	}

	function toAbsoluteUrl(input) {
		if (typeof input === 'string') {
			if (input.startsWith('/')) return `https://claude.ai${input}`;
			return input;
		}
		if (input instanceof URL) return input.href;
		if (input instanceof Request) return input.url;
		return '';
	}

	function getConversationMeta(url) {
		// /api/organizations/{orgId}/chat_conversations/{conversationId}
		const match = url.match(/^https:\/\/claude\.ai\/api\/organizations\/([^/]+)\/chat_conversations\/([^/?]+)/);
		return match ? { orgId: match[1], conversationId: match[2] } : null;
	}

	async function handleConversationResponse({ orgId, conversationId }, response) {
		try {
			const cloned = response.clone();
			const data = await cloned.json();
			post('cc:conversation', { orgId, conversationId, data });
		} catch {
			// ignore parse failures
		}
	}

	async function handleEventStream(response) {
		try {
			const cloned = response.clone();
			const reader = cloned.body?.getReader?.();
			if (!reader) return;
			const decoder = new TextDecoder();
			let buffer = '';

			while (true) {
				const { done, value } = await reader.read();
				if (done) break;

				buffer += decoder.decode(value, { stream: true });
				const lines = buffer.split(/\r\n|\r|\n/);
				buffer = lines.pop() || '';
				for (const line of lines) {
					if (line.startsWith('event:')) {
						const name = line.slice(6).trim().slice(0, 60);
						seen.sseEvents[name] = (seen.sseEvents[name] || 0) + 1;
					}
					if (!line.startsWith('data:')) continue;
					const raw = line.slice(5).trim();
					if (!raw) continue;
					try {
						const json = JSON.parse(raw);
						if (typeof json?.type === 'string') seen.sseTypes[json.type] = (seen.sseTypes[json.type] || 0) + 1;
						addShape(json, 'sse');
						const windows = searchLimits(json, 0);
						if (windows) post('cc:message_limit', { windows });
					} catch {
						const windows = fromBase64(raw);
						seen.shapes[windows ? 'sse: base64 with limits' : 'sse: not JSON'] = raw.length;
						if (windows) post('cc:message_limit', { windows });
					}
				}
			}
		} catch {
			// best-effort; don't break claude.ai
		}
	}

	// Field names and value types only (never the values), for the report
	function addShape(value, path, depth = 0) {
		if (value && typeof value === 'object' && depth < 7) {
			for (const [k, v] of Object.entries(value).slice(0, 40)) {
				addShape(v, Array.isArray(value) ? `${path}[]` : `${path}.${k.length > 30 ? ':id' : k}`, depth + 1);
			}
		} else if (Object.keys(seen.shapes).length < 200) {
			seen.shapes[path] = value === null ? 'null' : typeof value;
		}
	}

	function fromBase64(text) {
		if (text.length < 16 || text.length > 200000 || !/^[A-Za-z0-9+/_-]+={0,2}$/.test(text)) return null;
		try {
			const bin = atob(text.replace(/-/g, '+').replace(/_/g, '/'));
			const out = {};
			findWindows(Uint8Array.from(bin, (c) => c.charCodeAt(0)), out, 0);
			return Object.keys(out).length ? out : null;
		} catch {
			return null;
		}
	}

	// Look anywhere inside a JSON value for limit windows named "5h" / "7d"
	function searchLimits(value, depth) {
		if (typeof value === 'string') return fromBase64(value);
		if (!value || typeof value !== 'object' || depth > 8) return null;

		const out = {};
		for (const key of ['5h', '7d']) {
			const w = value[key];
			if (!w || typeof w !== 'object') continue;
			const reset = w.resets_at ?? w.resetsAt;
			let seconds = Number(reset?.seconds ?? reset);
			if (!Number.isFinite(seconds)) seconds = Date.parse(reset) / 1000;
			if (!Number.isFinite(seconds)) continue;
			out[key] = { status: w.status, resets_at: seconds, utilization: Number(w.utilization ?? 0) };
		}
		if (Object.keys(out).length) return out;

		for (const child of Object.values(value)) {
			const found = searchLimits(child, depth + 1);
			if (found) return found;
		}
		return null;
	}

	// New claude.ai interface: binary "Connect" stream. Each frame is
	// 1 flag byte + 4 byte length + protobuf payload. The usage limits arrive in a
	// small uncompressed frame holding entries labelled "5h" and "7d".
	async function handleConnectStream(response) {
		try {
			const reader = response.clone().body?.getReader?.();
			if (!reader) return;
			let buf = new Uint8Array(0);
			let skip = 0;
			while (true) {
				const { done, value } = await reader.read();
				if (done) break;
				let chunk = value;
				if (skip) {
					const n = Math.min(skip, chunk.length);
					skip -= n;
					chunk = chunk.subarray(n);
				}
				const next = new Uint8Array(buf.length + chunk.length);
				next.set(buf);
				next.set(chunk, buf.length);
				buf = next;

				while (buf.length >= 5) {
					const flags = buf[0];
					const len = new DataView(buf.buffer, buf.byteOffset + 1, 4).getUint32(0);
					// Ignore end-of-stream and large frames
					if (flags > 1 || len > 1048576) {
						skip = Math.max(0, 5 + len - buf.length);
						buf = buf.subarray(Math.min(buf.length, 5 + len));
						continue;
					}
					if (buf.length < 5 + len) break;
					const windows = {};
					let payload = buf.slice(5, 5 + len);
					if (flags === 1) {
						try {
							const unzipped = new Blob([payload]).stream().pipeThrough(new DecompressionStream('gzip'));
							payload = new Uint8Array(await new Response(unzipped).arrayBuffer());
						} catch {
							payload = new Uint8Array(0); // not gzip
						}
					}
					findWindows(payload, windows, 0);
					seen.frames.push(`${flags}:${len}:${payload.length}:${Object.keys(windows).join('+')}`);
					if (seen.frames.length > 60) seen.frames.shift();
					if (Object.keys(windows).length) post('cc:message_limit', { windows });
					buf = buf.subarray(5 + len);
				}
			}
		} catch {
			// best-effort; don't break claude.ai
		}
	}

	// Schema-free protobuf reader. Returns null if the bytes are not a valid message.
	function readFields(bytes) {
		const fields = [];
		let i = 0;
		const varint = () => {
			let result = 0;
			let scale = 1;
			while (i < bytes.length && scale < 2 ** 70) {
				const byte = bytes[i++];
				result += (byte & 0x7f) * scale;
				if (byte < 0x80) return result;
				scale *= 128;
			}
			return null;
		};
		while (i < bytes.length) {
			const tag = varint();
			if (tag === null || tag < 8) return null;
			const wire = tag % 8;
			if (wire === 0) {
				const v = varint();
				if (v === null) return null;
				fields.push({ wire, v });
			} else if (wire === 1) {
				if (i + 8 > bytes.length) return null;
				fields.push({ wire, v: new DataView(bytes.buffer, bytes.byteOffset + i, 8).getFloat64(0, true) });
				i += 8;
			} else if (wire === 2) {
				const len = varint();
				if (len === null || i + len > bytes.length) return null;
				fields.push({ wire, v: bytes.subarray(i, i + len) });
				i += len;
			} else if (wire === 5) {
				i += 4;
				if (i > bytes.length) return null;
			} else {
				return null;
			}
		}
		return fields;
	}

	function findWindows(bytes, out, depth) {
		if (depth > 8) return;
		const fields = readFields(bytes);
		if (!fields) return;
		for (const f of fields) {
			if (f.wire !== 2) continue;
			const label = f.v.length === 2 ? String.fromCharCode(f.v[0], f.v[1]) : '';
			if (label === '5h' || label === '7d') {
				const found = { utilization: 0, resets_at: null }; // proto3 omits a 0 value
				readWindow(fields, found, 0);
				if (found.resets_at) out[label] = found;
			} else {
				findWindows(f.v, out, depth + 1);
			}
		}
	}

	function readWindow(fields, found, depth) {
		if (!fields || depth > 4) return;
		const now = Date.now() / 1000;
		for (const f of fields) {
			if (f.wire === 1 && f.v >= 0 && f.v <= 1.5) found.utilization = f.v;
			else if (f.wire === 0 && f.v > now - 3600 && f.v < now + 8 * 86400) found.resets_at = f.v;
			else if (f.wire === 2 && f.v.length > 2) readWindow(readFields(f.v), found, depth + 1);
		}
	}

	window.addEventListener('message', async (event) => {
		if (event.source !== window) return;
		const data = event.data;
		if (!data || data.cc !== CC_MARKER) return;
		if (data.type !== 'cc:request') return;

		const { requestId, kind, payload } = data;
		try {
			if (kind === 'hash') {
				const text = typeof payload?.text === 'string' ? payload.text : '';
				if (!text || !crypto?.subtle?.digest) {
					postResponse(requestId, false, null, 'Hash unavailable');
					return;
				}
				const buffer = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
				const bytes = new Uint8Array(buffer);
				const hash = Array.from(bytes.slice(0, 8), (b) => b.toString(16).padStart(2, '0')).join('');
				postResponse(requestId, true, { hash }, null);
				return;
			}

			if (kind === 'debug') {
				const loaded = performance.getEntriesByType('resource')
					.filter((e) => /\/api\/|rpc/.test(e.name))
					.map((e) => `${e.initiatorType} ${cleanPath(e.name)}`);
				postResponse(requestId, true, { ...seen, loaded: [...new Set(loaded)].slice(-80) }, null);
				return;
			}

			if (kind === 'usage') {
				const orgId = payload?.orgId;
				if (!orgId) throw new Error('Missing orgId');
				const res = await originalFetch(`https://claude.ai/api/organizations/${orgId}/usage`, {
					method: 'GET',
					credentials: 'include'
				});
				seen.usage = { status: res.status };
				if (!res.ok) throw new Error(`Usage HTTP ${res.status}`);
				const json = await res.json();
				const { five_hour, seven_day, limits } = json || {};
				seen.usage = { status: res.status, keys: Object.keys(json || {}), five_hour, seven_day, limits };
				for (const k of ['message_limit', 'meter', 'indicator', 'pace', 'seven_day_breakdown']) seen.usage[k] = json?.[k];
				const windows = searchLimits(json, 0);
				if (windows) post('cc:message_limit', { windows });
				postResponse(requestId, true, json, null);
				return;
			}

			if (kind === 'conversation') {
				const orgId = payload?.orgId;
				const conversationId = payload?.conversationId;
				if (!orgId || !conversationId) throw new Error('Missing orgId/conversationId');

				const url = `https://claude.ai/api/organizations/${orgId}/chat_conversations/${conversationId}?tree=true&rendering_mode=messages&render_all_tools=true`;
				const res = await originalFetch(url, {
					method: 'GET',
					credentials: 'include'
				});
				if (!res.ok) throw new Error(`Conversation HTTP ${res.status}`);
				const json = await res.json();
				post('cc:conversation', { orgId, conversationId, data: json });
				postResponse(requestId, true, json, null);
				return;
			}

			throw new Error(`Unknown request kind: ${kind}`);
		} catch (e) {
			postResponse(requestId, false, null, e?.message || String(e));
		}
	});
})();
