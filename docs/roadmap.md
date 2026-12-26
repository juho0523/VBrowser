# Roadmap

## Now: Electron prototype

- v0.6: supervisor as a full browser group (own windows, focus-following address bar, draggable divider), compact toolbar, extension popup overlay, an extension API layer where the supervisor's extension sees all windows as tabs, and host shims for `sidePanel`/`tabGroups`/`debugger` plus stale-extension-path repair.
- v0.6.1: register the extension-API IPC handlers at module load (a restored extension service worker could call the shims before the `whenReady` registration and hit "No handler registered"), with retry in the compatibility preload.
- v0.7.2: custom tab groups (`tabs.group`) are now visible to their owning holder, not only the supervisor (`tabGroups.get` failed with "No group with id: 1000" for guest-1). The v0.7.1 log also proved real control: the guest-1 extension created tabs and drove them via `debugger.attach`/`sendCommand` repeatedly. Native messaging host `com.meta.muse.endo` is not registered in the Windows registry (`searching []`, "unable to find"), so `endo.hello` cannot connect; browser control works over the extension's own connection regardless.
- v0.7.1: enable `electron-chrome-extensions:nativeMessaging` debug logging. v0.7.0 log confirmed shim calls now reach the host from service workers (`sidePanel.setPanelBehavior ok`, `tabGroups.query/update/get ok`, `debugger.getTargets ok` in all holders, no handler errors); the remaining blocker is `runtime.connectNative` to `com.meta.muse.endo` connecting and immediately disconnecting in a retry loop.
- v0.7.0: extension UI is a docked, persistent right side panel (Chrome side-panel style) instead of a dismiss-on-click overlay: content shrinks to make room, a header labels which holder the panel belongs to (Supervisor/VB name with color dot), width is draggable and persisted, and it stays open across holder switches and external-link navigation.
- v0.6.4: register shim IPC on each extension service worker (`worker.ipc` is a separate namespace from `ipcMain`; without this every shim call from the worker hit "No handler registered" even though extension pages worked). v0.6.3 log also confirmed: service workers start in all holders, supervisor `tabs.query` sees all windows, and the extension repeatedly tries `runtime.connectNative` to `com.meta.muse.endo`.
- v0.6.3: guard timers in the compatibility preload — the service-worker preload realm has no `setTimeout`, and referencing it killed the preload on Windows so the shims never installed and the extension worker died on `chrome.sidePanel.setPanelBehavior`.
- v0.6.2: observability for the test-fix loop — shim API calls and extension service-worker console messages are logged to the console (`[vb]` / `[vb-sw]`) and included in Diagnostics with running service workers; the host wakes the extension service worker after load so pairing setup runs.
- The app runs on the user's PC and the real Muse extension panel opens in the supervisor. Next validation: whether that panel can see and operate VB windows through `chrome.tabs`, and whether the panel works inside VBs.

## Depending on validation

- **If the extension works**: keep building on Electron, in this order — VB management (rename/clone/reset), browser basics (history/bookmarks/downloads), supervisor panel resizing.
- **If it doesn't**: evaluate a Chromium fork. Extension compatibility is guaranteed there, but tracking security updates is a real maintenance cost. Managing existing Chromium browser profiles from the host is another candidate.

## Long term

- The supervisor Muse oversees all VBs while each VB's Muse handles only its own group.
- Remote control from a phone, showing only the supervisor, is a later consideration.
