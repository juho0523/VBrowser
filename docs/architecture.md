# Architecture

## The mental model

Think of VBrowser as a tiny hypervisor for browsers. The **host shell** is the hypervisor: it creates, arranges, and destroys guest browsers. Each **VB** (virtual browser) is a guest: a group of windows that share one isolated session, like one browser profile. Above the guests sits the **supervisor**, an always-present browser group with its own session and its own windows where the supervising Muse lives. The supervisor is a special VB, not a single page.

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
| Supervisor | Always-present browser group, home of the supervisor Muse; holds several windows like a VB | `persist:supervisor` |
| VB (guest group) | Isolated browser group with its own Muse extension instance | `persist:guest-N` |
| Window | An individual page inside a VB | Shares the VB session |

## Components

- **`main.js`** — the host shell's main process. Owns every `WebContentsView` (supervisor, VB windows, toolbar), session partitions, extension detection/loading, layout, state persistence, and the diagnostic report.
- **`toolbar.html`** — the compact host UI (3 rows): holder chips (Supervisor + VBs), window chips for the focused holder, and an address bar that follows the focused pane. The extension picker is a collapsible fourth row. It holds no state of its own; it renders what the main process sends.
- **`preload.js`** — the narrow IPC bridge between the toolbar/divider and the main process. Guest pages get no preload and no Node access.
- **`extension-compat-preload.js`** — a per-holder preload registered in extension contexts only (extension pages and service workers). It supplies Chrome APIs Electron and the API layer lack — `sidePanel`, `tabGroups`, `debugger`, `tabs.group/ungroup`, plus `contextMenus`/`alarms`/`webNavigation`/`notifications` fallbacks — by forwarding calls to the host, which enforces the same scope rule as tabs.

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

Current state (v0.5): control goes through the extension API layer (`electron-chrome-extensions`), not through extensions talking to each other.

- Each holder gets an extension-API instance for its session. A VB's extension sees only that VB's windows as `chrome.tabs`; session isolation keeps VBs apart.
- The supervisor's extension sees **every** window — supervisor and all VBs — as tabs. It can query them, activate one (`chrome.tabs.update({active: true})` focuses that holder/window), navigate, reload, and close them. `chrome.tabs.create` from the supervisor opens a window in the active VB; `chrome.windows.create` opens a new VB. Tab `groupId` identifies the holder (0 = supervisor, N = VB N).
- Registering VB windows in the supervisor's tab store crosses sessions, which the library's public `addTab()` rejects; the host uses the library's internal store for that, so the library version is pinned (4.10.0).
- Current state (v0.6): `chrome.scripting` is native in Electron; `chrome.sidePanel`, `chrome.tabGroups`, and `chrome.debugger` are host shims (side panel opens as the host overlay, tab groups map to holders, debugger attaches through the host). APIs beyond that remain unavailable. Whether the Muse extension works within these limits is the open validation item.

## State and persistence

Every holder's windows and last URLs, the supervisor's visibility and width, the focused holder, the layout mode, and the chosen extension path are saved atomically to a config file and restored on restart. If Chrome updated the extension and the saved version folder is gone, the path is repaired from the scan by extension id. Session data itself persists through the `persist:` partitions.

## Technology choices

- Engine: Chromium. Shell: Electron (JavaScript) to start.
- Electron limits: partial Chrome extension API support, no full Web Store extension compatibility, unpacked extensions only, and browser basics (tabs, history, bookmarks, downloads) must be built by hand.
- If the prototype proves useful, move to a Chromium fork for full extension compatibility and browser features. The cost of a fork is continuously tracking Chromium security updates.

## Security notes

- Every VB session lives inside one host app, so app locking, session-data protection, and Electron security updates matter.
- Passwords are never stored by the host. Logins happen inside each VB session directly.
- Cross-session tab access is granted only to the supervisor's extension instance. VB extensions never see other holders' windows.
