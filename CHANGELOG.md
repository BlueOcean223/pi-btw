# Changelog

## [1.1.0] - 2026-11-30

### Fixed

- Reused snapshots on Anthropic, OpenCode, OpenRouter, and GitHub Copilot Claude 5.x models with `compat.supportsMidConvoEffort` enabled, instead of falling back to rebuild because of the trailing effort-only system marker (`pi` 1.7.0 #12316).
- Kept `X-Initiator: agent` on GitHub Copilot tool-loop and mid-conversation system-update requests when trailing `configuration_update` or Anthropic effort markers sit at the end of the captured payload (`pi` 1.7.0 #12316).
- Preserved wire order on OpenAI, Codex, and Copilot Responses snapshots by lifting trailing `configuration_update` items past appended side turns.
- Aborted in-flight `/btw` requests (including collapsed background requests) on `session_shutdown`.
- Mirrored pi's `images.blockImages` setting on the rebuild path.

### Changed

- Reused `Markdown` instances in the side panel across streaming deltas and scrolling to benefit from pi-tui's render and syntax-highlight caches.
- Derived panel keybinding hints (`Esc`, scroll, and remapped collapse keys) from pi's active `KeybindingsManager`.

## [1.0.0] - 2026-11-16

- First release on npm, as `@blueocean223/pi-btw`.
