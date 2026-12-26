# Development

The project language is English: documentation, UI text, code comments, and commit messages are all written in English.

## Run

```bash
npm install
npm start
```

`npm install` was required after pulling v0.5 (Electron 44 and the `electron-chrome-extensions` API layer); v0.6 adds no new dependencies. Do not start with `--no-sandbox`; extension service-worker preloads (the API layer and the compatibility shims) require the sandbox, so without it `chrome.sidePanel` and friends will be missing in the service worker.

## Files

- `main.js` — host shell main process: VB/window/supervisor management, extension detection and loading, diagnostic report.
- `toolbar.html` — compact host UI at the top (holder row, window row, address bar, collapsible extension picker).
- `extension-compat-preload.js` — template for the per-holder extension-context preload; the host generates a copy per holder under the app's userData folder.
- `preload.js` — IPC bridge between the host UI and the main process.

## Workflow

- Changes are made in the GitHub repository; on the user's PC, `git pull` then `npm start` to check.
- Changes are pushed bundled in one commit, not file by file.
- Syntax check: `node --check main.js`, `node --check preload.js`.
- Electron runtime verification happens on the user's PC. If something fails, the app's **Diagnostics** report shows why, including how many tabs each holder's extension instance tracks.
