# Development

The project language is English: documentation, UI text, code comments, and commit messages are all written in English.

## Run

```bash
npm install
npm start
```

## Files

- `main.js` — host shell main process: VB/window/supervisor management, extension detection and loading, diagnostic report.
- `toolbar.html` — host UI at the top (VB row, window row, address bar, extension picker).
- `preload.js` — IPC bridge between the host UI and the main process.

## Workflow

- Changes are made in the GitHub repository; on the user's PC, `git pull` then `npm start` to check.
- Changes are pushed bundled in one commit, not file by file.
- Syntax check: `node --check main.js`, `node --check preload.js`.
- Electron runtime verification happens on the user's PC. If something fails, the app's **Save diagnostics** report shows why.
