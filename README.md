# Conversation Timeline for Hermes Desktop

A question timeline strip for Hermes Desktop. It adds a slim bar of numbered chips across the top of every chat: one chip per user prompt in that conversation. Click a chip to jump to the message; the strip follows your reading position, highlights the prompt you are reading, and offers previous / next buttons.

Version 1.0.0 · MIT licensed · requires Hermes **1.0.4 or later** (Desktop) and its public plugin SDK.

## Preview

![Synthetic question timeline strip above a fictional chat](docs/preview.png)

**Synthetic fixture preview, not a live Hermes screenshot** — the conversation and theme values are fictional; `docs/preview.html` reproduces it from the plugin's own stylesheet. Real colors follow the active Hermes theme.

## Features

- **Question chips** — every user prompt in the current conversation, numbered in order with a one-line preview (up to 120 characters). Hover shows the prompt's time and up to 600 characters. Background-process notifications, assistant/tool rows and display-only markers (model switch etc.) are skipped.
- **Click to jump** — clicking a chip asks the core chat to reveal that message (loading older history when needed) and scrolls it just below the strip. The virtual list is re-aligned on the next frame and again after 180 ms / 520 ms so the target stays put.
- **Follows reading position** — the active chip tracks the core timeline rail's current tick, falling back to rendered message positions; when you are at the bottom (`data-following`) the latest prompt is highlighted. The active chip is scrolled into view in the strip.
- **Previous / next** — step through prompts with the two arrow buttons (shown when there are at least two prompts and the chat is at least 340 px wide); a position counter shows `current/total`.
- **Horizontal wheel** — a vertical mouse wheel over the strip scrolls it sideways; both ends fade when more chips are hidden.
- **Only where it belongs** — registered in `CHAT_OVERLAY_AREA` (the per-ChatView overlay), so it appears only inside an existing chat with prompts. Settings/plugin pages, the new-chat landing, empty chats and the HUD window never show it; split view / multiple tabs each show only their own conversation's prompts.
- **Localized** — English (fallback), Simplified Chinese and Traditional Chinese through `ctx.i18n`.

## Install

From the Hermes plugin catalog (Hermes Market → Plugins), install **Conversation Timeline** and enable its Desktop component. Or install from git with:

```text
https://github.com/Azawa2000/hermes-conversation-timeline
```

Standalone alternative: copy `desktop/plugin.js` into `$HERMES_HOME/desktop-plugins/conversation-timeline/plugin.js` (the folder name must equal the plugin id) and reload plugins. Do not install both forms at once. No npm dependencies or build step are needed at runtime.

## How it works

- Registers one `chat.overlay` contribution. Each instance reads its own `useChatOverlay()` session id, so two chats never share entries.
- **Data**: `host.request('session.history', { session_id: <chat session id> })`; for a chat owned by another profile's gateway it looks the route up with `host.profileRoutes(...)` and calls `host.requestProfile(route, 'session.history', …)`. Messages are filtered to user prompts (see above) and de-duplicated by `row_id`.
- **Jump**: dispatches the core `hermes:timeline-reveal` `CustomEvent` on this chat's thread viewport with `{ id: 'history:<row_id>', rowId, signal, complete }` — the same event the core timeline rail uses — then scrolls the rendered message's turn pair under the strip.
- **Active prompt**: reads the core timeline rail's `[aria-current="location"]` tick inside its own chat surface (`data-timeline-id` → preview label → `data-timeline-index`), or falls back to rendered message positions in its viewport.
- **Refresh**: React Query cache (15 s stale time) is invalidated per session on `message.start`, `message.complete`, `session.updated`, `gateway.ready` (180 ms debounce) and when the chat's busy state flips.
- **Top inset**: while the strip is visible the plugin marks its own chat surface with `data-ct-topbar="true"` and relies on two CSS rules (injected once, removed on dispose) to reserve the 36 px strip height above the thread content.

## Disclosure

What the plugin reads and does, so you can decide before enabling it:

- **Session history via Hermes**: reads the current conversation's message history through the gateway RPC above (and profile routing for chats owned by another profile). History is held only in the in-memory React Query cache; nothing is persisted, exported or sent anywhere.
- **Desktop markup**: like the core timeline rail, the plugin uses a handful of Desktop DOM attributes inside **its own chat surface** — `[data-chat-surface]`, `[data-slot="aui_thread-viewport"]`, `[data-slot="thread-timeline"]`, `[data-message-id]`, `[data-timeline-id]`, `[data-slot="aui_turn-pair"]` and the `data-following` flag — to attach a scroll listener, compute the active prompt and align the jump target. It also sets `data-timeline-jumping` on that viewport while a jump is in flight (the same flag the core uses) and injects two CSS rules scoped to its own surface (`data-ct-topbar`) that reserve the strip's height above thread content and shift the portal agent chip anchor below it. It does not restyle, hide, click or rewrite anything else, and does not touch other chats or the app's stores.
- **Core event**: dispatches `hermes:timeline-reveal` on its own chat viewport to have older messages loaded and rendered. No other events are dispatched; it only listens to the gateway events named above.
- **No network calls of its own, no telemetry, no credentials, no filesystem or shell access, no background processes and no self-updater.**

## Known issues and limitations

- The DOM attributes and the `hermes:timeline-reveal` event are Desktop-core behaviour rather than a documented SDK hook; if core changes its markup the jump or highlight falls back or stops working until the plugin is updated.
- The strip is an overlay bar; it reserves its height by shifting the thread content down, so very short viewports see slightly less message area while it is shown.
- It is hidden in the HUD window and on pages without a chat. Prompts without a `row_id` (transient rows) are listed but cannot be jumped to until the session reloads.
- `hermes plugins validate` reports four review cues for the `data-slot` selectors listed above (rule 8); they are used for reading position and scrolling in the plugin's own chat surface, as disclosed here.

## Development and verification

Tests use `node:test` with jsdom and React from a Hermes Desktop install:

```sh
HERMES_DESKTOP="$HOME/.hermes/hermes-agent/apps/desktop" node --test tests/timeline.test.cjs
```

The suite covers entry filtering, active-prompt detection, jump alignment and chip rendering with a stubbed SDK; it does not launch Hermes.

## License

[MIT](LICENSE)
