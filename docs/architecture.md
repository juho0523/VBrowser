# Architecture

## What VBrowser is

VBrowser is a browser that contains browsers. One host window holds several
**virtual browsers (VBs)**. Each VB is a group of windows sharing one isolated
session — the equivalent of one Chrome profile with its tabs. A special VB,
the **supervisor**, is always present on the left.

The same Chrome extension (in practice, Muse) is loaded separately into the
supervisor and into every VB. Each copy has its own storage and login, and
sees only the windows it is allowed to see:

- a VB's extension sees only that VB's windows;
- the supervisor's extension sees every window in every VB.

That scope split is the product. Everything else — the toolbar, the shims,
the tab mapping — exists to make a real Chrome extension believe it is
running in Chrome, inside the right profile, with the right tabs.

## The four layers

```
┌─────────────────────────────────────────────────────────────────────┐
│ Layer 4  Muse server agent (outside this repo)                     │
│          Pairs with one extension instance; drives it remotely.     │
└──────────────────────────────▲──────────────────────────────────────┘
                               │ pairing connection (extension-side)
┌──────────────────────────────┴──────────────────────────────────────┐
│ Layer 3  Extension copies (one per holder, isolated storage)        │
│          Supervisor copy · VB 1 copy · VB 2 copy · …                │
│          Each copy = panel UI (a page) + service worker (the body   │
│          that calls chrome.* APIs and does the browser control).    │
└──────────────────────────────▲──────────────────────────────────────┘
                               │ chrome.tabs / sidePanel / debugger …
┌──────────────────────────────┴──────────────────────────────────────┐
│ Layer 2  Chrome API translation                                     │
│          electron-chrome-extensions  → tabs, windows, action,       │
│                                        contextMenus, webNavigation, │
│                                        notifications, nativeMessaging│
│          extension-compat-preload    → sidePanel, tabGroups,        │
│          (host shims over IPC)         debugger, tabs.group, …      │
│          Electron itself             → scripting, storage, alarms,  │
│                                        declarativeNetRequest, …     │
└──────────────────────────────▲──────────────────────────────────────┘
                               │ IPC / library callbacks
┌──────────────────────────────┴──────────────────────────────────────┐
│ Layer 1  Host shell (main.js, Electron main process)                │
│          Owns holders, windows, sessions, layout, extension         │
│          loading, scope enforcement, config, diagnostics.           │
│                                                                     │
│   ┌─ Supervisor ────┐  ┌─ VB 1 ─────────┐  ┌─ VB 2 ─────────┐      │
│   │ persist:        │  │ persist:guest-1│  │ persist:guest-2│      │
│   │   supervisor    │  │ Window 1       │  │ Window 1       │      │
│   │ Window 1, 2 …   │  │ Window 2       │  │                │      │
│   └─────────────────┘  └────────────────┘  └────────────────┘      │
└─────────────────────────────────────────────────────────────────────┘
```

The mapping the extension experiences:

| Chrome concept | VBrowser equivalent |
|---|---|
| Browser profile | One holder (supervisor or VB) with its own session partition |
| Window | One holder (`windowId` 1 = supervisor, 1+N = VB N) |
| Tab | One window inside a holder |
| Tab group | One holder (`groupId` 0 = supervisor, N = VB N) |
| Last-focused window | The focused holder |
| Side panel | Docked host panel labeled with its holder |
| Extension install | Same unpacked extension loaded once per session |

The holder = window mapping is what lets the supervisor extension tell the
VBs apart and target one (`tabs.create({windowId})`); unspecified tab
creation goes to the focused holder, like a new tab in Chrome's
last-focused window. Each holder window has its own active tab. A VB
extension only ever sees its own holder window.

## Components

| File | Runs in | Responsibility |
|---|---|---|
| `main.js` | Electron main process | Everything structural: holder/window lifecycle, session partitions, layout (single/grid/split, supervisor and split dividers), toolbar state, extension scan/load/repair, API-layer wiring, shim IPC handlers with scope enforcement, context menus, downloads, shortcuts, config persistence, diagnostics, `[vb]`/`[vb-sw]` logging |
| `toolbar.html` | Host window (top strip) | Stateless rendering of host state: holder chips, window chips, address bar, extension picker, status line. Sends user actions to `main.js` over IPC |
| `preload.js` | Toolbar + divider views | Narrow IPC bridge (`window.vbrowser`) between toolbar UI and main process. Guest pages get no preload and no Node access |
| `extension-compat-preload.js` | Extension pages + extension service workers, per holder | Defines the Chrome APIs Electron and the API layer lack, forwarding each call to the host over the `vbrowser-extension-api` IPC channel. A per-holder copy is generated into userData with the holder id baked in |
| `electron-chrome-extensions` (pinned 4.10.0) | Main process + its own preload | Implements the bulk of `chrome.tabs`/`windows`/`action`/`contextMenus`/`webNavigation`/`notifications` and native messaging. Pinned because the host registers cross-session windows in its internal tab store, which the public `addTab()` rejects |

## Holders, windows, sessions

- A **holder** is the supervisor or one VB. Each holder has: an id
  (`supervisor`, `guest-1`, …), a display name, a persistent session
  partition (`persist:supervisor`, `persist:guest-N`), a list of windows,
  an active window, and its own extension-API instance.
- A **window** is one `WebContentsView` showing one page. Windows in a
  holder share the holder's session, like tabs in one profile.
- Isolation is by partition: cookies, logins, and storage never cross
  holders, and survive restarts via the `persist:` prefix.
- `window.open` / `target=_blank` / Ctrl+click: Electron creates the child
  window in the same session and the host adopts its webContents as a new
  window in the **same** holder, so a page can never leak into another
  session and `window.opener` / "open about:blank then set location" keep
  working. Background dispositions do not steal focus.
- Load failures show a host error page with Retry (the failed URL stays in
  the address bar and in `chrome.tabs`); about:blank and the error page are
  never persisted as the restored URL.
- The **focused holder** drives the toolbar: address bar, navigation,
  window chips, and the Extension button all act on it.

### Layout modes

The guest area (right of the supervisor panel, left of the docked extension
panel) has three layouts: **single** (active VB fills it), **grid** (every
VB's active window in a cell), and **split** (Chrome-style split view: two
panes side by side, each showing any holder's window, cross-VB allowed).
Split panes have headers labeling holder + title, a draggable divider with
a persisted ratio and minimum pane width, and a focused pane that drives
the toolbar; activating another window replaces the focused pane, and
Alt+click / right-click on a chip sends that window to the other pane.
Panes and ratio persist in config; closing a pane's window or holder
refills the pane or exits split. Layout is purely host-side placement of
`WebContentsView`s — the extension tab model is unchanged.

### Detached VB windows (OS-level)

The primary way to put two VBs side by side is OS windows, like two Chrome
windows snapped on Windows: a VB can detach into its own `BrowserWindow`
(toolbar **Detach**, Ctrl+Shift+D, or View menu) with its own toolbar and
address bar, and be moved/resized/snapped independently. The supervisor
stays in the host window. Detaching moves the holder's `WebContentsView`s
to the new window (same session, same extension copy); closing the
detached window re-docks the VB instead of closing it. Toolbar IPC is
sender-aware, so each window's address bar/navigation/window chips act on
its own holder, and the extension side panel opens in the holder's current
window. Detached state and bounds persist in config and are restored on
launch. A detached VB leaves the main window's grid/split candidate pool
until it docks back.

## How control flows

### Supervisor sees and drives VBs

1. Every window is registered as a tab in its own holder's API instance.
2. VB windows are additionally registered in the supervisor's instance
   (cross-session, via the library's internal store). The supervisor's
   extension therefore sees all windows as `chrome.tabs`, each tagged with
   `groupId` = its holder.
3. Library callbacks map extension intent back to host actions:
   - `chrome.tabs.create` — `windowId` targets that holder; otherwise the
     focused holder in scope (a VB extension always stays in its VB).
   - `chrome.tabs.update({active: true})` — focus that holder and window.
   - `chrome.tabs.remove` — close the window (last window resets to the
     start page instead of destroying the holder).
   - `chrome.windows.create` — supervisor: new VB. VB: new window.
   - `chrome.windows.update({focused: true})` — focus that holder.
   - `chrome.windows.remove` — closing a VB window closes that VB; the
     supervisor window is the host and cannot be closed from an extension.

### Shim APIs (sidePanel, tabGroups, debugger, …)

1. The compat preload runs inside the extension context before extension
   code and defines the missing `chrome.*` namespaces.
2. Each call is forwarded over IPC with the holder id; the host checks
   scope (a VB reaches only its own windows; the supervisor reaches all),
   performs the action, and returns the result.
3. Events flow back the same way: the host pushes `sidePanel.onOpened`,
   `tabGroups.onUpdated`, `debugger.onEvent`, `contextMenus.onClicked`,
   `alarms.onAlarm`, and basic `webNavigation` events to subscribers.
4. Concrete mappings:
   - `sidePanel.open` → host extension overlay for that holder.
   - `tabGroups.query/get/update` → holders as groups; renaming a group
     renames the VB.
   - `debugger.attach/sendCommand/getTargets` → Electron
     `webContents.debugger` on the target window.
   - `tabs.group/ungroup` → host-tracked group overrides.

### Extension loading

1. On launch the host scans Chrome/Edge/Brave profiles for installed
   extensions (any profile folder with an `Extensions` directory), Muse
   first, then newest. A folder can also be chosen manually; the chooser
   resolves the extension folder, its id folder, or a nested version folder.
2. If the saved path went stale (Chrome updated the extension), it is
   repaired by extension id from the scan.
3. The extension is loaded into every holder's session, replacing whatever
   was loaded before. Load failures are shown in the status line and open
   the picker instead of failing silently.
4. After loading, the host wakes the extension service worker
   (`startWorkerForScope`) — pairing setup usually happens there, and a
   dormant worker would never connect.
5. Unknown-permission warnings (`debugger`, `tabGroups`, `sidePanel`, …)
   are expected: Electron does not know those permissions, the shims
   provide the APIs anyway.

## Chrome API surface

| API | Provided by | Notes |
|---|---|---|
| `tabs`, `windows`, `action`, `commands`, `cookies`, `permissions`, `runtime` (incl. native messaging) | electron-chrome-extensions | Native-messaging hosts are looked up in the Chrome registry keys on Windows |
| `contextMenus`, `webNavigation`, `notifications`, `storage` | electron-chrome-extensions (host fallbacks if absent) | |
| `scripting`, `alarms`, `declarativeNetRequest`, `management` (partial) | Electron | |
| `sidePanel`, `tabGroups`, `debugger`, `tabs.group/ungroup` | Host shims (compat preload) | Scope-enforced by the host |
| Anything else | — | Unavailable; add a shim when a real extension needs it |

## State and persistence

Holder/window structure, last URLs, supervisor visibility and width, focused
holder, layout mode (including split panes and divider ratio), and the
chosen extension path are saved atomically
(temp file + rename) to a config file in userData and restored on restart.
Session data persists through the partitions. Generated per-holder compat
preloads also live in userData.

## Observability (the test-fix loop)

- Every shim call is logged as `[vb] <holder> <api.method> ok|FAILED: …`.
- Extension service-worker console output is forwarded as `[vb-sw <holder>] …`.
- **Diagnostics** (toolbar button) copies a report: API-layer status,
  per-holder tab counts and running service workers, recent shim calls and
  service-worker messages, layout/focus state.

## Hard-won constraints

- **Service-worker preload realm has no timers.** `setTimeout` is undefined
  there; referencing it kills the compat preload before any shim installs
  (v0.6.2 bug, fixed in v0.6.3). Guard every non-essential global.
- **IPC handlers must exist before extensions load.** A restored service
  worker can call shim APIs during startup; handlers are registered at
  module load, not in `whenReady` (v0.6.0 bug, fixed in v0.6.1).
- **Sandbox is required.** Without it, extension service-worker preloads do
  not inject. Never run the user build with `--no-sandbox`.
- **Electron is not Chrome.** Arbitrary Web Store extension compatibility is
  an Electron non-goal; only unpacked extensions load, per session. The
  strategy is to shim exactly the API surface the target extension touches,
  discovered from logs — not to clone Chrome.
- If shimming hits a wall, the fallback is a Chromium fork: full
  compatibility, at the cost of tracking Chromium security updates forever.

## Security notes

- Guest pages get no preload, no Node, and a permission handler that allows
  only benign permissions (notifications, fullscreen, clipboard, media, …).
- Passwords are never stored by the host; logins happen inside each VB.
- Cross-holder access exists only in the supervisor's extension instance.
  VB extensions cannot see or reach other holders, enforced host-side on
  every shim call.
