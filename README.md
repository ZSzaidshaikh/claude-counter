# Claude Counter (patched fork)

A browser extension that shows an approximate token count, cache timer and usage bars on claude.ai.

This is a fork of [she-llac/claude-counter](https://github.com/she-llac/claude-counter), updated for the newer claude.ai interface.

![Layout with sample values on a mock page](./screenshot.png)

*Sample values on a mock page, not real usage.*

## Changes in 0.6.0

- The counter is positioned over the message box instead of being inserted into Claude's layout
- Reads usage limits from JSON, event-stream and protobuf responses
- Handles a missing 5-hour window and the newer `limits` array
- Remembers the last limits received
- "Copy report" button for debugging when no limits arrive

## Known limitations

- Usage bars stay empty (`—`) if Claude sends no usage figure. This was the case on the one real account tried (Free plan).
- Reading real limit values has been tested only against a mock page.
- The userscript in `userscript/` has **not** been updated.
- Token counts are estimates.

## Install (Chrome, Edge, Brave)

1. Download this repository (**Code → Download ZIP**) and extract it
2. Open `chrome://extensions` and turn on **Developer mode**
3. Click **Load unpacked** and select the folder containing `manifest.json`

## Privacy

- The extension makes requests only to `claude.ai` and has no tracking
- It reads your `lastActiveOrg` cookie to query Claude's usage endpoint
- It keeps the last usage figures in the browser's local storage
- "Copy report" copies request paths, response types, sizes, field names and usage fields to your clipboard. Check it before sharing.

## Credits

- Original extension by the [Claude Counter](https://github.com/she-llac/claude-counter) contributors
- Token counting via [gpt-tokenizer](https://github.com/niieani/gpt-tokenizer) (MIT)
- Inspired by [Claude Usage Tracker](https://github.com/lugia19/Claude-Usage-Extension) by lugia19

This is an unofficial project, not affiliated with Anthropic.

## License

MIT. See [LICENSE](./LICENSE) and [THIRD_PARTY_NOTICES.md](./THIRD_PARTY_NOTICES.md).
