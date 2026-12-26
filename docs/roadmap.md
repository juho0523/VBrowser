# Roadmap

## Now: Electron prototype

- v0.6: supervisor as a full browser group (own windows, focus-following address bar, draggable divider), compact toolbar, extension popup overlay, an extension API layer where the supervisor's extension sees all windows as tabs, and host shims for `sidePanel`/`tabGroups`/`debugger` plus stale-extension-path repair.
- The app runs on the user's PC. Next validation: whether the Muse extension really works in the supervisor and inside VBs, including operating VB windows through `chrome.tabs`.

## Depending on validation

- **If the extension works**: keep building on Electron, in this order — VB management (rename/clone/reset), browser basics (history/bookmarks/downloads), supervisor panel resizing.
- **If it doesn't**: evaluate a Chromium fork. Extension compatibility is guaranteed there, but tracking security updates is a real maintenance cost. Managing existing Chromium browser profiles from the host is another candidate.

## Long term

- The supervisor Muse oversees all VBs while each VB's Muse handles only its own group.
- Remote control from a phone, showing only the supervisor, is a later consideration.
