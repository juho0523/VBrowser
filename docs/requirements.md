# Requirements

## Core

- [x] Add/delete VBs as group units.
- [x] Each VB's session is isolated (cookies, logins, storage).
- [x] A VB can hold several windows (add/select/close).
- [x] An always-present supervisor oversees the whole, as a browser group with its own windows and address bar.
- [x] The Muse extension can be loaded separately into each VB and the supervisor panel.
- [x] Extensions installed in Chrome/Edge/Brave are auto-detected and listed.
- [x] The extension UI opens as a Chrome-style popup overlay over the focused pane.
- [x] VBs, windows, sessions, and the extension path are restored on restart.
- [ ] Verify the Muse extension actually works inside an Electron guest (user PC test).
- [x] Supervisor extension sees every window as `chrome.tabs` and can activate/navigate/close VB windows; VB extensions see only their own.
- [ ] Verify the Muse extension itself operates VBs through that tab layer (user PC test).
- [x] Rename a VB (double-click its chip), resize the supervisor (drag the divider), keyboard shortcuts (Ctrl+T/W/L/Tab/R), page context menu, downloads.
- [ ] Clone a VB, reset a session.

## Non-goals (for now)

- Building a browser engine from scratch.
- Automating platform approval cards on the user's behalf. Approval flows are not bypassed.
