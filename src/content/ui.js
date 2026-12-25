(() => {
	'use strict';

	// The panel is attached to <body> and only *positioned* next to the message box.
	// Nothing is inserted into Claude's own layout, so a redesign can't hide it.
	const CC = (globalThis.ClaudeCounter = globalThis.ClaudeCounter || {});

	const EDITOR_SELECTORS = [
		'[data-testid="chat-input"]',
		'.ProseMirror[contenteditable="true"]',
		'[role="textbox"][contenteditable="true"]',
		'[contenteditable="true"]',
		'textarea'
	];

	const el = (className, text) => {
		const node = document.createElement('span');
		node.className = className;
		if (text) node.textContent = text;
		return node;
	};

	function formatCountdown(ms) {
		const s = Math.max(0, Math.floor(ms / 1000));
		if (s < 60) return `${s}s`;
		const m = Math.floor(s / 60);
		if (m < 60) return `${m}m`;
		const h = Math.floor(m / 60);
		if (h < 24) return `${h}h ${m % 60}m`;
		return `${Math.floor(h / 24)}d ${h % 24}h`;
	}

	function isVisible(node) {
		const r = node.getBoundingClientRect();
		return r.width > 200 && r.height > 0;
	}

	// The message box: the first rounded, painted ancestor of the editor.
	function findComposer() {
		let editor = null;
		for (const selector of EDITOR_SELECTORS) {
			editor = Array.from(document.querySelectorAll(selector)).find(isVisible);
			if (editor) break;
		}
		if (!editor) return null;
		let cur = editor.parentElement;
		for (let i = 0; i < 12 && cur && cur !== document.body; i++, cur = cur.parentElement) {
			const cs = getComputedStyle(cur);
			const painted = cs.boxShadow !== 'none' || parseFloat(cs.borderTopWidth) > 0 || cs.backgroundColor !== 'rgba(0, 0, 0, 0)';
			if (painted && parseFloat(cs.borderTopLeftRadius) >= 10 && isVisible(cur)) return cur;
		}
		return editor;
	}

	class CounterUI {
		constructor({ onUsageRefresh } = {}) {
			this.onUsageRefresh = onUsageRefresh || null;
			this.usage = null;
			this.tokens = null;
			this.cachedUntil = null;
			this.pendingCache = false;
			this.rows = new Map();
		}

		initialize() {
			this.panel = document.createElement('div');
			this.panel.className = 'cc-panel';
			this.panel.title = 'Claude Counter. Click to refresh.\nWhite line = time passed in the window.\nToken count is an estimate.';
			this.bars = el('cc-bars');
			this.meta = el('cc-meta');
			this.metaText = el('');
			this.report = el('cc-report', 'Copy report');
			this.report.addEventListener('click', async (e) => {
				e.stopPropagation();
				try {
					const report = await CC.bridge.request('debug', {});
					await navigator.clipboard.writeText(JSON.stringify({ version: '0.6.0', ...report }, null, 1));
					this.report.textContent = 'Copied';
				} catch {
					this.report.textContent = 'Copy failed';
				}
			});
			this.meta.append(this.metaText, this.report);
			this.panel.append(this.bars, this.meta);
			this.panel.addEventListener('click', () => this.onUsageRefresh?.());
			document.body.appendChild(this.panel);
			this.tick();
			window.addEventListener('resize', () => this.position());
		}

		setUsage(usage) {
			this.usage = usage;
			this.render();
		}

		setPendingCache(pending) {
			this.pendingCache = pending;
			this.render();
		}

		setConversationMetrics({ totalTokens, cachedUntil } = {}) {
			this.pendingCache = false;
			this.tokens = typeof totalTokens === 'number' ? totalTokens : null;
			this.cachedUntil = cachedUntil ?? null;
			this.render();
		}

		tick() {
			if (!this.panel) return;
			if (!this.panel.isConnected) document.body.appendChild(this.panel);
			this.render();
		}

		_row(key) {
			let row = this.rows.get(key);
			if (row) return row;
			const group = el('cc-group');
			const text = el('cc-text');
			const bar = el('cc-bar');
			const fill = el('cc-fill');
			const marker = el('cc-marker');
			bar.append(fill, marker);
			if (key === 'session') group.append(text, bar);
			else group.append(bar, text);
			row = { group, text, fill, marker };
			this.rows.set(key, row);
			return row;
		}

		render() {
			const now = Date.now();
			const u = this.usage;
			// Session and Weekly are always drawn; without data they stay empty
			const windows = [
				['session', 'Session', u?.five_hour],
				['weekly', 'Weekly', u?.seven_day],
				...(u?.scoped || []).map((w) => [`model:${w.label}`, w.label, w])
			];

			const groups = windows.map(([key, name, w]) => {
				const row = this._row(key);
				const resetMs = w?.resets_at ? Date.parse(w.resets_at) : null;
				const expired = resetMs && resetMs <= now;
				const pct = !w || expired ? 0 : w.utilization;
				const value = w ? `${Math.round(pct * 10) / 10}%` : '—';
				const reset = resetMs && !expired ? ` · resets in ${formatCountdown(resetMs - now)}` : '';
				row.text.textContent = `${name}: ${value}${reset}`;
				row.group.title = w ? '' : 'Claude has not sent this figure for your account.';
				row.fill.style.width = `${pct}%`;
				row.fill.classList.toggle('cc-warn', pct >= 90);
				row.marker.hidden = !reset;
				if (reset) {
					const length = w.window_hours * 3600000;
					row.marker.style.left = `${Math.max(0, Math.min(100, 100 - ((resetMs - now) / length) * 100))}%`;
				}
				return row.group;
			});
			if (groups.length !== this.bars.childElementCount || groups.some((g, i) => this.bars.children[i] !== g)) {
				this.bars.replaceChildren(...groups);
			}
			this.report.hidden = Boolean(u);

			const meta = [];
			if (this.tokens !== null) meta.push(`~${this.tokens.toLocaleString()} tokens`);
			if (this.pendingCache) meta.push('updating…');
			else if (this.cachedUntil > now) {
				const s = Math.ceil((this.cachedUntil - now) / 1000);
				meta.push(`cached for ${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`);
			}
			this.metaText.textContent = meta.join(' · ');
			this.position();
		}

		// Inside the bottom of the message box, on extra padding reserved for it;
		// bottom-right corner if no message box is found.
		position() {
			const style = this.panel.style;
			const box = findComposer();
			if (this.box && this.box !== box) this.box.style.paddingBottom = this.boxPadding;
			if (!box) {
				this.box = null;
				this.panel.classList.add('cc-floating');
				Object.assign(style, { left: 'auto', top: 'auto', right: '12px', bottom: '12px', width: 'auto' });
				return;
			}
			if (this.box !== box) {
				this.box = box;
				this.boxPadding = box.style.paddingBottom;
				this.basePadding = parseFloat(getComputedStyle(box).paddingBottom) || 0;
			}
			this.panel.classList.remove('cc-floating');
			const before = box.getBoundingClientRect();
			Object.assign(style, { right: 'auto', bottom: 'auto', width: `${before.width - 24}px`, left: `${before.left + 12}px` });
			const height = this.panel.offsetHeight;
			const padding = `${this.basePadding + height + 2}px`;
			if (box.style.paddingBottom !== padding) box.style.paddingBottom = padding;
			style.top = `${box.getBoundingClientRect().bottom - height - 4}px`;
		}
	}

	CC.ui = { CounterUI };
})();
