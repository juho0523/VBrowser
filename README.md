# VBrowser

A virtual browser: several guest browsers running inside one host shell, the way virtual machines run inside a host. Each guest browser (a **VB**) is a group with its own isolated session, and a supervising Muse lives in an always-present panel on the host side.

## How it fits together

```
Supervisor Muse (host, always-present panel, own session)
 ├─ VB 1 (group, isolated session, Muse extension)
 │   ├─ Window 1
 │   ├─ Window 2
 │   └─ Window 3
 ├─ VB 2
 │   └─ Windows…
 └─ VB 3
```

- **Supervisor Muse** — lives in the panel on the left of the host window. It has its own session and is positioned to oversee every VB.
- **VB (virtual browser)** — the group unit. Each VB gets its own session partition, so cookies, logins, and storage never mix between VBs. The Muse browser extension is loaded separately into each VB.
- **Window** — a page inside a VB. A VB can hold several windows, and windows in the same VB share that VB's session.

The supervisor is a browser too: it holds several windows, has its own address bar (the address bar follows whichever pane is focused), and runs its own copy of the extension. Permission model: the Muse inside a VB operates only that VB's windows, while the supervisor Muse oversees the whole. Through the extension API layer, the supervisor's extension sees every window (supervisor + all VBs) as `chrome.tabs`, so it can query, activate, and navigate VB windows like tabs in Chrome; each VB's extension sees only its own windows.

## Run

Requires Node.js.

```bash
npm install
npm start
```

Two VBs side by side: focus a VB and press **Detach** (Ctrl+Shift+D) to
give it its own OS window with its own toolbar, then snap the windows like
two Chrome windows. Closing the detached window docks the VB back.
In-window split view is also available: toolbar **Split** button or
Ctrl+Shift+S; Alt+click / right-click a chip sends it to the other pane.
Find is Ctrl+F, zoom is Ctrl +/-/0, reopen-closed is Ctrl+Shift+T.

For an installable build instead of `npm start`, see
[Development](docs/development.md#packaging-installable-app)
(`npm run dist`; build the Windows installer on Windows).

## Testing the extension

1. On launch, the app auto-detects extensions installed in Chrome/Edge/Brave. Open **Extensions** in the toolbar to pick one.
2. Pick the Muse extension and click **Load this extension**. It is loaded into the supervisor and into every VB session separately.
3. Focus a pane (Supervisor or a VB) and click **Extension** to open the extension popup over that pane, Chrome-style. Esc closes it.
4. If something fails, click **Diagnostics** and check `vbrowser-diagnostic-*.txt` in your Downloads folder.

Electron supports only part of the Chrome extension API, so the key validation is whether the Muse extension really works inside an Electron guest. If it does, development continues on Electron; if not, a Chromium fork is the fallback.

## Status

v0.6 (Electron prototype): the supervisor is a full browser group with its own windows and a draggable divider, the toolbar is compact (3 rows, extension picker collapsible), the extension popup opens as an overlay, and an extension API layer (`electron-chrome-extensions`) plus host compatibility shims (`chrome.sidePanel`, `chrome.tabGroups`, `chrome.debugger`, `chrome.tabs.group`) give the supervisor's extension every window as `chrome.tabs` while each VB's extension sees only its own. Stale extension paths left by Chrome updates are repaired automatically. Whether the Muse extension itself works inside Electron guests is the open validation item. See [Requirements](docs/requirements.md) and [Roadmap](docs/roadmap.md).

## Documentation

- [Architecture](docs/architecture.md) — layers, sessions, extension model, control flow
- [Requirements](docs/requirements.md)
- [Roadmap](docs/roadmap.md)
- [Development](docs/development.md)
- [Decision log](docs/decisions.md)
