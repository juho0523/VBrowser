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

## Packaging (installable app)

`npm start` stays the dev loop. For an installable build, electron-builder
is configured in `package.json` (`build` field, placeholder icon at
`build/icon.png`, placeholder `appId` `com.example.vbrowser`):

```bash
npm install        # once, fetches electron-builder
npm run pack       # unpacked app in dist/ (quick smoke test)
npm run dist       # installer for the current OS in dist/
```

Build the Windows NSIS installer on Windows (or a Windows CI runner);
cross-building it from Linux/macOS needs Wine and is not supported here.
The installer is unsigned, so Windows SmartScreen will warn on first run
("More info" → "Run anyway") until a code-signing certificate exists.
The app takes a single-instance lock: launching it again focuses the
running window instead of opening a second copy (which would fight over
the same session partitions).

## Self-test

```bash
VBROWSER_SELFTEST=1 npm start   # headless checks, writes vbrowser-selftest.json to userData, quits
VBROWSER_SELFTEST=2 npm start   # same userData: verifies session restore
```

Covers the holder-window model, targeted/unspecified `tabs.create`, scope
enforcement, `window.open` about:blank-then-location, the error page,
find, zoom, split view, and reopen-closed. Extension service-worker
behavior still needs validation on Windows with the real extension.

## Workflow

- Changes are made in the GitHub repository; on the user's PC, `git pull` then `npm start` to check.
- Changes are pushed bundled in one commit, not file by file.
- Syntax check: `node --check main.js`, `node --check preload.js`.
- Electron runtime verification happens on the user's PC. If something fails, the app's **Diagnostics** report shows why, including how many tabs each holder's extension instance tracks.
