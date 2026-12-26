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

The intended permission model: the Muse inside a VB operates only that VB's windows, while the supervisor Muse oversees the whole. The channel the supervisor uses to actually operate VBs is a host-provided control interface, planned as the next step — it is not implemented yet.

## Run

Requires Node.js.

```bash
npm install
npm start
```

## Testing the extension

1. On launch, the app auto-detects extensions installed in Chrome/Edge/Brave and lists them in the toolbar.
2. Pick the Muse extension and click **Load this extension**. It is loaded into the supervisor panel and into every VB session separately.
3. Use **Extension UI (Supervisor)** / **Extension UI (VB)** to check whether the extension UI actually opens.
4. If something fails, click **Save diagnostics** and check `vbrowser-diagnostic-*.txt` in your Downloads folder.

Electron supports only part of the Chrome extension API, so the key validation is whether the Muse extension really works inside an Electron guest. If it does, development continues on Electron; if not, a Chromium fork is the fallback.

## Status

v0.4 (Electron prototype): supervisor panel, VB groups with multiple windows, per-session extension loading, extension auto-detection, and diagnostics. The app itself runs; extension behavior inside guests and the supervisor control interface are the open items. See [Requirements](docs/requirements.md) and [Roadmap](docs/roadmap.md).

## Documentation

- [Architecture](docs/architecture.md) — layers, sessions, extension model, control flow
- [Requirements](docs/requirements.md)
- [Roadmap](docs/roadmap.md)
- [Development](docs/development.md)
- [Decision log](docs/decisions.md)
