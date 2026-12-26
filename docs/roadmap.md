# Roadmap

## Now: Electron prototype

- v0.4: supervisor panel + VB groups + multiple windows per VB + extension auto-detection/loading/diagnostics.
- The app runs on the user's PC. Next validation: whether the Muse extension really works in the supervisor panel and inside VBs.

## Depending on validation

- **If the extension works**: keep building on Electron, in this order — supervisor control interface, VB management (rename/clone/reset), browser basics (history/bookmarks/downloads).
- **If it doesn't**: evaluate a Chromium fork. Extension compatibility is guaranteed there, but tracking security updates is a real maintenance cost. Managing existing Chromium browser profiles from the host is another candidate.

## Long term

- The supervisor Muse oversees all VBs while each VB's Muse handles only its own group.
- Remote control from a phone, showing only the supervisor, is a later consideration.
