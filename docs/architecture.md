# Architecture

## The mental model

Think of VBrowser as a tiny hypervisor for browsers. The **host shell** is the hypervisor: it creates, arranges, and destroys guest browsers. Each **VB** (virtual browser) is a guest: a group of windows that share one isolated session, like one browser profile. Above the guests sits the **supervisor panel**, an always-present window with its own session where the supervising Muse lives.

```
┌─ Host shell (Electron main process + toolbar) ─────────────────┐
│  ┌─ Supervisor panel ─┐  ┌─ VB 1 ──────────┐  ┌─ VB 2 ──────┐  │
│  │ own session        │  │ session guest-1 │  │ session …   │  │
│  │ Muse extension   │  │ Muse extension│  │ Muse ext. │  │
│  │                    │  │ Window 1        │  │ Window 1    │  │
│  │                    │  │ Window 2        │  │             │  │
│  └────────────────────┘  └─────────────────┘  └─────────────┘  │
└────────────────────────────────────────────────────────────────┘
```

## Layers

| Layer | Role | Session |
|---|---|---|
| Host shell | Creates/deletes/arranges VBs, loads extensions, shows status | — |
| Supervisor panel | Always-present home of the supervisor Muse | `persist:supervisor` |
| VB (guest group) | Isolated browser group with its own Muse extension instance | `persist:guest-N` |
| Window | An individual page inside a VB | Shares the VB session |

## Components

- **`main.js`** — the host shell's main process. Owns every `WebContentsView` (supervisor, VB windows, toolbar), session partitions, extension detection/loading, layout, state persistence, and the diagnostic report.
- **`toolbar.html`** — the host UI: VB chips, window chips, address bar, extension picker, status line. It holds no state of its own; it renders what the main process sends.
- **`preload.js`** — the narrow IPC bridge between the toolbar and the main process. Guest pages and the supervisor panel get no preload and no Node access.

## Sessions and isolation

- Each VB and the supervisor get a session via Electron's `session.fromPartition()`. The `persist:` prefix keeps cookies, logins, and storage across app restarts.
- Isolation is by partition: nothing logged in inside one VB is visible to another VB or to the supervisor.
- Windows inside one VB share that VB's partition, so they behave like tabs of one browser profile.
- `window.open` / `target=_blank` from a guest page is intercepted and opened as a new window **in the same VB**, so pages never leak into another VB's session. Links from the supervisor stay inside the supervisor panel.

## Extension model

- The same extension is loaded **separately into each session** (supervisor + every VB), so each VB runs its own extension instance with its own storage and login.
- On launch the host scans Chrome/Edge/Brave profiles for installed extensions and offers them in the toolbar; an unpacked extension folder can also be chosen manually.
- Extension compatibility is the top architecture criterion: the point of a VB is that its Muse extension works inside it. Electron implements only part of the Chrome extension API, so this is the main thing being validated.

## Control and permissions

Current state (v0.4): the supervisor panel and the VBs are isolated from each other. The supervisor Muse can see its own panel only; it cannot yet operate other VBs.

Target model:

- The Muse inside a VB operates only that VB's windows. VBs cannot reach each other; session isolation enforces this.
- The supervisor Muse can access all VBs — but **through a host-provided control interface** (API/MCP), never by extensions talking to each other directly. The host main process already holds references to every window's `webContents`, so the interface can expose operations such as listing VBs/windows, opening windows and URLs, taking screenshots, and sending input, scoped to the supervisor only.
- Building that control interface is the next major step (see [Roadmap](roadmap.md)).

## State and persistence

VBs, their windows and last URLs, the supervisor panel's URL and visibility, the layout mode, and the chosen extension path are saved to a config file and restored on restart. Session data itself persists through the `persist:` partitions.

## Technology choices

- Engine: Chromium. Shell: Electron (JavaScript) to start.
- Electron limits: partial Chrome extension API support, no full Web Store extension compatibility, unpacked extensions only, and browser basics (tabs, history, bookmarks, downloads) must be built by hand.
- If the prototype proves useful, move to a Chromium fork for full extension compatibility and browser features. The cost of a fork is continuously tracking Chromium security updates.

## Security notes

- Every VB session lives inside one host app, so app locking, session-data protection, and Electron security updates matter.
- Passwords are never stored by the host. Logins happen inside each VB session directly.
- The future supervisor control interface must be reachable only from the supervisor, not from guest pages.
