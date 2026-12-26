# Decision log

## 2026-12-23

- The project is named **VBrowser**: a VM-like structure where several guest browsers run inside one host.
- Build a real browser, not a dashboard app.
- Core intent: install the Muse browser extension separately in each VB and manage them centrally from the host. Extension compatibility is the top architecture criterion.
- Start with an Electron prototype; move to a Chromium fork if it proves useful.

## 2026-12-26

- Hierarchy fixed: supervisor Muse (always-present panel) > VB group > several windows.
- The supervisor Muse can access all VBs; the Muse inside a VB operates only that VB's windows.
- Managed in a public GitHub repository with docs kept up to date. The user's PC only pulls.
- The project is developed in English: docs, UI, and code-facing text.
- The supervisor is a special VB: it holds several windows, has its own address bar, and runs the extension like a browser. The toolbar stays compact (3 rows, extension picker collapsible).
- Supervisor control goes through the extension API layer: the supervisor's extension sees all windows as `chrome.tabs`; VB extensions see only their own. `electron-chrome-extensions` is pinned at 4.10.0 because cross-session tab registration uses its internal store.
- Missing Chrome APIs the Muse extension needs (`sidePanel`, `tabGroups`, `debugger`) are host shims forwarded over IPC with the same scope rule, not stubs that silently fail. Extension load failures open the picker and show in red; stale extension paths from Chrome updates self-repair.
