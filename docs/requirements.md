# Requirements

## Core

- [x] Add/delete VBs as group units.
- [x] Each VB's session is isolated (cookies, logins, storage).
- [x] A VB can hold several windows (add/select/close).
- [x] An always-present supervisor panel oversees the whole.
- [x] The Muse extension can be loaded separately into each VB and the supervisor panel.
- [x] Extensions installed in Chrome/Edge/Brave are auto-detected and listed.
- [x] The extension UI can be opened inside the supervisor panel and inside a VB.
- [x] VBs, windows, sessions, and the extension path are restored on restart.
- [ ] Verify the Muse extension actually works inside an Electron guest (user PC test).
- [ ] Host control interface so the supervisor Muse can operate VBs.
- [ ] Rename a VB, clone a VB, reset a session.

## Non-goals (for now)

- Building a browser engine from scratch.
- Automating platform approval cards on the user's behalf. Approval flows are not bypassed.
