// VBrowser Electron prototype: host shell + supervisor + guest browsers
// (VBs). A "holder" is a group with one persistent session partition and
// several windows (tab-like WebContentsViews) sharing that session. The
// supervisor is a special holder: always present on the left, with its own
// partition (persist:supervisor) and its own windows, just like a VB. The
// chosen extension is loaded into every holder's session separately, so
// each side runs its own copy.
//
// Chrome translation model (v0.9): one holder = one Chrome window
// (distinct windowId per holder), the windows inside it = its tabs, the
// focused holder = windows.getLastFocused(). That is how the supervisor
// extension knows which VB it is looking at and can target one with
// tabs.create({windowId}); unspecified creation goes to the focused
// holder, exactly like a new tab in Chrome's last-focused window.
//
// Extension API layer (electron-chrome-extensions): each holder gets an
// ElectronChromeExtensions instance for its session. A VB's extension sees
// only that VB's windows as chrome.tabs. The supervisor's extension sees
// every window (supervisor + all VBs) as tabs, so the supervisor Muse can
// query/activate/navigate VB windows the way a Chrome extension works with
// tabs. Cross-session tab registration uses the library's internal store
// because its public addTab() rejects tabs from another session; the
// library version is pinned for that reason.
const { app, BrowserWindow, WebContentsView, ipcMain, session, dialog, Menu, Notification, clipboard, shell } = require('electron');
const fs = require('fs');
const os = require('os');
const path = require('path');

// Surface native-messaging launch failures (the pairing channel): the API
// layer logs them only through the `debug` package.
process.env.DEBUG = [process.env.DEBUG, 'electron-chrome-extensions:nativeMessaging,electron-chrome-extensions:winreg']
  .filter(Boolean).join(',');
let ElectronChromeExtensions = null;
try {
  ({ ElectronChromeExtensions } = require('electron-chrome-extensions'));
} catch { /* extension API layer unavailable; app still runs without it */ }

const TOOLBAR_HEIGHT = 108;          // compact: 3 rows
const TOOLBAR_HEIGHT_EXPANDED = 144; // + extension picker row
const SUPERVISOR_WIDTH_DEFAULT = 380;
const SUPERVISOR_WIDTH_MIN = 280;
const SUPERVISOR_WIDTH_MAX = 760;
const START_URL = 'https://muse.ai';
let win = null, toolbar = null, divider = null, activeGuestId = null, layout = 'single';
// Chrome-style split view: two panes side by side in the guest area, each
// showing any holder's window (cross-VB allowed). splitPanes[i] =
// { holderId, winId }; splitRatio is the left pane's share of the area.
let splitPanes = null, splitRatio = 0.5, splitFocusIndex = 0;
let splitDivider = null, splitHeaders = [null, null], splitHeaderKeys = ['', ''];
let lastSplitAreaWidth = 0;
const SPLIT_HEADER_HEIGHT = 28, SPLIT_MIN_PANE = 240;
let focusedHolderId = 'supervisor';
let toolbarExpanded = false;
let nextGuestNumber = 1, extensionPath = null, extensionManifest = null;
let candidates = [];        // extensions found in installed browsers
let diagnosticPath = null;  // last report written, shown in the status line
const guests = new Map();   // id -> VB holder
let supervisor = null;      // holder with id 'supervisor'
let supervisorVisible = true;
let supervisorWidth = SUPERVISOR_WIDTH_DEFAULT;
let notice = null; // transient host message shown in the status line
const tabGroupOverrides = new Map(); // webContentsId -> groupId (tabs.group)
const customTabGroups = new Map(); // groupId -> {id,title,color,collapsed}
const holderGroupMeta = new Map(); // holderId -> {color,collapsed}
let nextCustomGroupId = 1000;
const extensionSubscribers = new Map(); // holderId -> Set<sender>
// Observability for the test-fix loop: what the extension actually asks
// the host for, and what its service worker logs. Shown in Diagnostics
// and echoed to the console with a [vb] prefix.
const extensionApiLog = []; // {at, holderId, call, ok, error}
const serviceWorkerLog = []; // {at, holderId, level, message, sourceUrl}
function pushLog(list, entry) {
  list.push(entry);
  if (list.length > 300) list.splice(0, list.length - 300);
}
// Extension shim IPC. Extension pages reach these through ipcMain, but
// extension service workers have their own IPC namespace
// (session.serviceWorkers worker.ipc) and never see ipcMain handlers —
// that mismatch produced endless "No handler registered" on Windows even
// with module-load registration. The same handlers are therefore also
// registered on every extension worker as it starts (setupSessionHandlers).
function onExtensionSubscribe(sender, { holderId }) {
  if (!extensionSubscribers.has(holderId)) extensionSubscribers.set(holderId, new Set());
  extensionSubscribers.get(holderId).add(sender);
}
async function onExtensionApi(_e, payload) {
  const call = `${payload?.api}.${payload?.method}`;
  try {
    const result = await handleExtensionApi(payload);
    pushLog(extensionApiLog, { at: Date.now(), holderId: payload?.holderId, call, ok: true });
    console.log(`[vb] ${payload?.holderId} ${call} ok`);
    return result;
  } catch (error) {
    pushLog(extensionApiLog, { at: Date.now(), holderId: payload?.holderId, call, ok: false, error: error.message });
    console.log(`[vb] ${payload?.holderId} ${call} FAILED: ${error.message}`);
    throw error;
  }
}
ipcMain.on('vbrowser-extension-subscribe', (e, payload) => onExtensionSubscribe(e.sender, payload));
ipcMain.handle('vbrowser-extension-api', onExtensionApi);
const contextMenuItems = new Map(); // holderId -> Map<itemId,item>
const extensionAlarms = new Map(); // holderId -> Map<name,{name,scheduledTime,periodInMinutes,timer}>
const sidePanelState = new Map(); // holderId -> {openPanelOnActionClick,path,enabled}
const debuggerAttachments = new Map(); // webContentsId -> {holderId,extensionId}
let extensionPopup = null;  // docked side panel { view, header, divider, holderId }
let findOpen = false;       // find-in-page bar under the toolbar
let findResult = null;      // {matches, activeMatchOrdinal} for the focused window
const closedWindows = [];   // {holderId, url} for Ctrl+Shift+T, newest last
let extensionPanelWidth = 400;
const closingWebContents = new Set();
let suppressSelectCallback = false;
let startupComplete = false; // focus/select events during restore must not steal focus

const toolbarHeight = () => (toolbarExpanded ? TOOLBAR_HEIGHT_EXPANDED : TOOLBAR_HEIGHT) +
  (findOpen ? 34 : 0);
const allHolders = () => [...(supervisor ? [supervisor] : []), ...guests.values()];
const holderById = (id) => (id === 'supervisor' ? supervisor : guests.get(id));
const focusedHolder = () => holderById(focusedHolderId) || supervisor || guests.get(activeGuestId);

function findWindowByWebContents(wc) {
  for (const holder of allHolders()) {
    for (const [winId, entry] of holder.windows) {
      if (entry.view.webContents === wc) return { holder, winId, entry };
    }
  }
  return null;
}

// ---------- config ----------
const configPath = () => path.join(app.getPath('userData'), 'vbrowser-config.json');
function loadConfig() {
  try {
    const c = JSON.parse(fs.readFileSync(configPath(), 'utf8'));
    extensionPath = c.extensionPath || null;
    nextGuestNumber = c.nextGuestNumber || 1;
    if (typeof c.supervisorVisible === 'boolean') supervisorVisible = c.supervisorVisible;
    if (typeof c.toolbarExpanded === 'boolean') toolbarExpanded = c.toolbarExpanded;
    if (['grid', 'single', 'split'].includes(c.layout)) layout = c.layout;
    if (Array.isArray(c.splitPanes) && c.splitPanes.length === 2 &&
        c.splitPanes.every(p => p && p.holderId && p.winId)) splitPanes = c.splitPanes;
    if (Number.isFinite(c.splitRatio)) splitRatio = Math.min(0.85, Math.max(0.15, c.splitRatio));
    if (layout === 'split' && !splitPanes) layout = 'single';
    if (Number.isFinite(c.extensionPanelWidth)) {
      extensionPanelWidth = Math.min(640, Math.max(300, c.extensionPanelWidth));
    }
    if (Number.isFinite(c.supervisorWidth)) {
      supervisorWidth = Math.min(SUPERVISOR_WIDTH_MAX, Math.max(SUPERVISOR_WIDTH_MIN, c.supervisorWidth));
    }
    if (c.focusedHolderId) focusedHolderId = c.focusedHolderId;
    return c;
  } catch { return {}; }
}
function serializeHolder(h) {
  return {
    id: h.id, name: h.name,
    activeWindowId: h.activeWindowId,
    nextWindowNumber: h.nextWindowNumber,
    zoomFactor: h.zoomFactor || 1,
    detached: !!h.detached,
    detachedBounds: h.detachedBounds || null,
    windows: [...h.windows.entries()].map(([winId, w]) =>
      ({ id: winId, url: w.failedUrl || w.lastUrl || null })),
  };
}
function saveConfig() {
  try {
    fs.mkdirSync(path.dirname(configPath()), { recursive: true });
    const tmp = configPath() + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify({
      extensionPath, nextGuestNumber, supervisorVisible, toolbarExpanded,
      supervisorWidth, extensionPanelWidth, layout, splitPanes, splitRatio,
      activeGuestId, focusedHolderId,
      supervisor: supervisor ? serializeHolder(supervisor) : null,
      guests: [...guests.values()].map(serializeHolder),
    }, null, 2));
    fs.renameSync(tmp, configPath()); // atomic: a crash cannot corrupt config
  } catch { /* config is best-effort */ }
}
function setNotice(text) {
  notice = text ? { text, at: Date.now() } : null;
  sendState();
}

// ---------- extension discovery ----------
function browserUserDataDirs() {
  const home = os.homedir();
  if (process.platform === 'win32') {
    const local = process.env.LOCALAPPDATA || path.join(home, 'AppData', 'Local');
    return [
      ['Chrome', path.join(local, 'Google', 'Chrome', 'User Data')],
      ['Edge', path.join(local, 'Microsoft', 'Edge', 'User Data')],
      ['Brave', path.join(local, 'BraveSoftware', 'Brave-Browser', 'User Data')],
    ];
  }
  if (process.platform === 'darwin') {
    const support = path.join(home, 'Library', 'Application Support');
    return [
      ['Chrome', path.join(support, 'Google', 'Chrome')],
      ['Edge', path.join(support, 'Microsoft Edge')],
      ['Brave', path.join(support, 'BraveSoftware', 'Brave-Browser')],
    ];
  }
  const config = path.join(home, '.config');
  return [
    ['Chrome', path.join(config, 'google-chrome')],
    ['Chromium', path.join(config, 'chromium')],
    ['Brave', path.join(config, 'BraveSoftware', 'Brave-Browser')],
  ];
}

function readJson(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
}

// Manifest names are often "__MSG_appName__"; resolve via _locales.
function resolveName(extDir, manifest) {
  const raw = manifest.name || '';
  const match = /^__MSG_(.+)__$/.exec(raw);
  if (!match) return raw || path.basename(extDir);
  const locales = [manifest.default_locale, 'en', 'ko'].filter(Boolean);
  for (const locale of locales) {
    const messages = readJson(path.join(extDir, '_locales', locale, 'messages.json'));
    const entry = messages && (messages[match[1]] ||
      messages[Object.keys(messages).find(k => k.toLowerCase() === match[1].toLowerCase())]);
    if (entry && entry.message) return entry.message;
  }
  return raw;
}

function scanInstalledExtensions() {
  const found = [];
  for (const [browser, userData] of browserUserDataDirs()) {
    let profiles = [];
    try { profiles = fs.readdirSync(userData, { withFileTypes: true }); } catch { continue; }
    for (const profile of profiles) {
      if (!profile.isDirectory()) continue;
      // Default, Profile N, Guest Profile, Person N, ...: any profile
      // folder that actually contains an Extensions directory counts.
      const extensionsDir = path.join(userData, profile.name, 'Extensions');
      let ids = [];
      try { ids = fs.readdirSync(extensionsDir, { withFileTypes: true }); } catch { continue; }
      for (const idEntry of ids) {
        if (!idEntry.isDirectory()) continue;
        const idDir = path.join(extensionsDir, idEntry.name);
        let versions = [];
        try {
          versions = fs.readdirSync(idDir, { withFileTypes: true })
            .filter(v => v.isDirectory())
            .map(v => ({ name: v.name, mtime: fs.statSync(path.join(idDir, v.name)).mtimeMs }))
            .sort((a, b) => b.mtime - a.mtime);
        } catch { continue; }
        if (!versions.length) continue;
        const extDir = path.join(idDir, versions[0].name);
        const manifest = readJson(path.join(extDir, 'manifest.json'));
        if (!manifest) continue;
        found.push({
          browser, profile: profile.name, id: idEntry.name, path: extDir,
          name: resolveName(extDir, manifest),
          version: manifest.version || versions[0].name,
          manifestVersion: manifest.manifest_version || null,
          mtime: versions[0].mtime,
        });
      }
    }
  }
  // Muse first, then alphabetical: the experiment target should be one click.
  found.sort((a, b) =>
    (/muse/i.test(b.name) - /muse/i.test(a.name)) ||
    (b.mtime - a.mtime) || a.name.localeCompare(b.name));
  const seen = new Set();
  candidates = found.filter(c => !seen.has(c.path) && seen.add(c.path));
  return candidates;
}

// A saved extension path goes stale when Chrome updates the extension
// (the version folder changes). Repair it from the scan: same extension
// id first, then a lone Muse candidate.
function repairExtensionPath() {
  if (!extensionPath) return false;
  if (readManifest(extensionPath)) return false;
  const parts = extensionPath.split(/[\\/]/);
  const extIndex = parts.lastIndexOf('Extensions');
  const savedId = extIndex >= 0 ? parts[extIndex + 1] : null;
  const byId = savedId && candidates.find(c => c.id === savedId);
  const muse = candidates.filter(c => /muse/i.test(c.name));
  const replacement = byId || (muse.length === 1 ? muse[0] : null);
  if (!replacement) return false;
  extensionPath = replacement.path;
  extensionManifest = readManifest(extensionPath);
  saveConfig();
  setNotice(`Extension path updated to ${replacement.name} ${replacement.version} (the saved folder was gone)`);
  return true;
}

// Accept the extension folder itself, its parent id folder, or a folder
// containing version subfolders; return the folder with manifest.json.
function resolveExtensionDir(dir) {
  if (!dir) return null;
  if (readManifest(dir)) return dir;
  let entries = [];
  try { entries = fs.readdirSync(dir, { withFileTypes: true }).filter(e => e.isDirectory()); }
  catch { return null; }
  const withManifest = entries
    .map(e => path.join(dir, e.name))
    .filter(d => readManifest(d))
    .sort((a, b) => {
      try { return fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs; } catch { return 0; }
    });
  if (withManifest.length) return withManifest[0];
  for (const entry of entries) {
    const nested = resolveExtensionDir(path.join(dir, entry.name));
    if (nested) return nested;
  }
  return null;
}

// ---------- extension API layer (chrome.tabs etc.) ----------

// ---------- extension compatibility host (sidePanel/tabGroups/debugger) ----------
// The compat preload forwards missing chrome.* APIs here. Scope rule:
// a VB's extension reaches only its own windows; the supervisor's
// extension reaches every window.
function holderGroupId(holder) {
  return holder.isSupervisor ? 0 : (Number(holder.id.replace('guest-', '')) || -1);
}
function visibleHoldersFor(holder) {
  return holder.isSupervisor ? allHolders() : [holder];
}
// One holder = one Chrome window. Supervisor is window 1, VB N is 1+N:
// stable across restarts, never collides with groupIds (0 / N).
function holderWindowId(holder) {
  return holder.isSupervisor ? 1 : 1 + (Number(holder.id.replace('guest-', '')) || 0);
}
function holderByWindowId(holder, windowId) {
  if (windowId === -2) return visibleFocusedHolder(holder); // WINDOW_ID_CURRENT
  return visibleHoldersFor(holder).find(h => holderWindowId(h) === windowId) || null;
}
// The holder an extension call implicitly acts on: the focused holder when
// it is in scope, otherwise the caller's own holder (a VB extension whose
// user is looking at the supervisor still acts on its own VB).
function visibleFocusedHolder(holder) {
  const focused = focusedHolder();
  return focused && visibleHoldersFor(holder).includes(focused) ? focused : holder;
}
// URLs handed to tabs.create/update or window.open are not always absolute:
// a bare "example.org" used to fail loadURL silently and leave a permanent
// about:blank window. Normalize like the address bar, keep explicit
// schemes, and refuse script URLs.
function normalizeTabUrl(input) {
  if (typeof input !== 'string' || !input.trim()) return null;
  const text = input.trim();
  if (/^(https?|chrome-extension|file|data|blob):/i.test(text)) return text;
  if (/^about:(blank|srcdoc)$/i.test(text)) return text.toLowerCase();
  if (/^(javascript|vbscript):/i.test(text)) return null;
  return normalizeUrl(text);
}
function groupObject(holder) {
  const meta = holderGroupMeta.get(holder.id) || {};
  return {
    id: holderGroupId(holder),
    title: holder.name,
    color: meta.color || (holder.isSupervisor ? 'green' : 'blue'),
    collapsed: !!meta.collapsed,
    windowId: holderWindowId(holder),
  };
}
function allGroupsFor(holder) {
  const groups = visibleHoldersFor(holder).map(groupObject);
  // Custom groups (tabs.group) are visible to their owning holder and to
  // the supervisor; strip the internal owner tag from the public shape.
  for (const g of customTabGroups.values()) {
    if (holder.isSupervisor || g.ownerHolderId === holder.id) {
      const { ownerHolderId, ...pub } = g;
      groups.push(pub);
    }
  }
  return groups;
}
function findTabForExtension(holder, tabId) {
  for (const h of visibleHoldersFor(holder)) {
    for (const [winId, entry] of h.windows) {
      if (entry.view.webContents.id === tabId) return { holder: h, winId, entry };
    }
  }
  return null;
}
// Electron's native chrome.tabs is scoped to the extension's own session,
// so the supervisor extension only ever saw its own windows and never the
// VBs (reproduced 2026-12-27 with a test extension: the supervisor store
// held all 3 tabs, yet tabs.query({}) returned only its own). The compat
// preload therefore overrides chrome.tabs/chrome.windows and forwards here,
// where the scope rule above decides what each holder can reach.
function tabObject(holder, winId, entry, index) {
  const wc = entry.view.webContents;
  let bounds = {};
  try { bounds = entry.view.getBounds(); } catch { /* not laid out yet */ }
  return {
    id: wc.id,
    windowId: holderWindowId(holder),
    index: index ?? 0,
    groupId: tabGroupOverrides.has(wc.id) ? tabGroupOverrides.get(wc.id) : holderGroupId(holder),
    // Every Chrome window has its own active tab, focused or not.
    active: holder.activeWindowId === winId,
    highlighted: holder.activeWindowId === winId,
    pinned: false,
    audible: (() => { try { return wc.isCurrentlyAudible(); } catch { return false; } })(),
    mutedInfo: { muted: (() => { try { return wc.isAudioMuted(); } catch { return false; } })() },
    discarded: false,
    autoDiscardable: true,
    frozen: false,
    incognito: false,
    status: (() => { try { return wc.isLoading() ? 'loading' : 'complete'; } catch { return 'complete'; } })(),
    title: wc.getTitle() || '',
    url: entry.failedUrl || wc.getURL() || '',
    pendingUrl: entry.pendingUrl || '',
    favIconUrl: entry.favIconUrl || '',
    width: bounds.width || 0,
    height: bounds.height || 0,
    sessionId: holder.id,
  };
}
function visibleTabsFor(holder, onlyHolder = null) {
  const tabs = [];
  for (const h of onlyHolder ? [onlyHolder] : visibleHoldersFor(holder)) {
    let index = 0;
    for (const [winId, entry] of h.windows) tabs.push(tabObject(h, winId, entry, index++));
  }
  return tabs;
}
function matchPattern(pattern, value) {
  if (typeof pattern !== 'string') return true;
  const re = new RegExp('^' + pattern.split('*').map(part =>
    part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('.*') + '$');
  return re.test(value || '');
}
function windowObject(requester, target, populate) {
  const b = win ? win.getBounds() : { x: 0, y: 0, width: 0, height: 0 };
  const obj = {
    id: holderWindowId(target),
    focused: focusedHolderId === target.id,
    top: b.y, left: b.x, width: b.width, height: b.height,
    type: 'normal', state: 'normal', incognito: false, alwaysOnTop: false,
  };
  if (populate) obj.tabs = visibleTabsFor(requester, target);
  return obj;
}
function propsFocused(a) { return !!(a[1] && a[1].focused); }
// Tab events are NOT re-emitted by the host: every VB window is registered
// in the supervisor's electron-chrome-extensions store, so native
// tabs.onCreated/onUpdated/onActivated/onRemoved already broadcast to the
// supervisor extension (seen in the v0.7.1 Windows log for guest tabs).
// Only tabs.query/get were session-scoped. Host copies on top of the
// native events would double-fire every listener.
function emitExtensionEvent(holderId, api, event, args) {
  const subs = extensionSubscribers.get(holderId);
  if (!subs) return;
  for (const sender of [...subs]) {
    try {
      if (sender.isDestroyed && sender.isDestroyed()) { subs.delete(sender); continue; }
      sender.send('vbrowser-extension-event', { holderId, api, event, args });
    } catch { subs.delete(sender); }
  }
}
function registerCompatPreload(holder) {
  if (holder.compatRegistered) return;
  holder.compatRegistered = true;
  try {
    const template = fs.readFileSync(path.join(__dirname, 'extension-compat-preload.js'), 'utf8');
    const dir = path.join(app.getPath('userData'), 'extension-compat');
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, `${holder.id}.js`);
    fs.writeFileSync(file, template.replaceAll('__VBROWSER_HOLDER_ID__', holder.id));
    const ses = session.fromPartition(holder.partition);
    if (ses.registerPreloadScript) {
      ses.registerPreloadScript({ id: `vbrowser-compat-frame-${holder.id}`, type: 'frame', filePath: file });
      ses.registerPreloadScript({ id: `vbrowser-compat-sw-${holder.id}`, type: 'service-worker', filePath: file });
    }
  } catch (e) {
    holder.extensionApiError = `compat preload: ${e.message}`;
  }
}
function setupSessionHandlers(holder) {
  if (holder.sessionHandlersReady) return;
  holder.sessionHandlersReady = true;
  const ses = session.fromPartition(holder.partition);
  ses.on('will-download', (_e, item) => {
    const downloads = app.getPath('downloads');
    let name = item.getFilename() || 'download';
    let target = path.join(downloads, name);
    const ext = path.extname(name), base = path.basename(name, ext);
    for (let i = 1; fs.existsSync(target); i++) target = path.join(downloads, `${base} (${i})${ext}`);
    item.setSavePath(target);
    setNotice(`Downloading ${name}…`);
    let lastPercent = -1;
    item.on('updated', (_ev, state) => {
      if (state !== 'progressing') return;
      const total = item.getTotalBytes();
      const percent = total > 0 ? Math.floor(item.getReceivedBytes() / total * 100) : -1;
      if (percent >= 0 && percent !== lastPercent && percent % 10 === 0) {
        lastPercent = percent;
        setNotice(`Downloading ${name}… ${percent}%`);
      }
    });
    item.once('done', (_ev, state) => {
      setNotice(state === 'completed' ? `Downloaded: ${target}` : `Download ${state}: ${name}`);
    });
  });
  const allowed = new Set(['notifications', 'fullscreen', 'clipboard-read', 'clipboard-sanitized-write',
    'media', 'geolocation', 'pointerLock', 'persistent-storage', 'storage-access', 'local-fonts']);
  ses.setPermissionRequestHandler((_wc, permission, callback) => callback(allowed.has(permission)));
  ses.setPermissionCheckHandler((_wc, permission) => allowed.has(permission));
  // Register shim IPC on each extension service worker: worker IPC is a
  // separate namespace from ipcMain (see onExtensionApi above).
  try {
    const wiredWorkers = new WeakSet();
    ses.serviceWorkers.on('running-status-changed', ({ runningStatus, versionId }) => {
      if (runningStatus !== 'starting') return;
      const worker = ses.serviceWorkers.getWorkerFromVersionID(versionId);
      if (!worker || wiredWorkers.has(worker)) return;
      if (!String(worker.scope || '').startsWith('chrome-extension://')) return;
      wiredWorkers.add(worker);
      try {
        worker.ipc.handle('vbrowser-extension-api', onExtensionApi);
        worker.ipc.on('vbrowser-extension-subscribe', (_e, payload) => {
          onExtensionSubscribe({
            send: (channel, data) => worker.send(channel, data),
            isDestroyed: () => false,
          }, payload);
        });
      } catch { /* worker already gone */ }
    });
  } catch { /* serviceWorkers API unavailable */ }
  // Surface the extension service worker's console: pairing failures and
  // missing-API errors show up here first.
  try {
    ses.serviceWorkers.on('console-message', (_event, details) => {
      const entry = {
        at: Date.now(), holderId: holder.id, level: details.level,
        message: String(details.message || '').slice(0, 500),
        sourceUrl: details.sourceUrl || '',
      };
      pushLog(serviceWorkerLog, entry);
      console.log(`[vb-sw ${holder.id}] ${entry.message}`);
    });
  } catch { /* serviceWorkers API unavailable */ }
}

async function handleExtensionApi({ holderId, extensionId, api, method, args }) {
  const holder = holderById(holderId);
  if (!holder) throw new Error(`Unknown holder ${holderId}`);
  const a = args || [];
  if (api === 'sidePanel') {
    const state = sidePanelState.get(holderId) || { openPanelOnActionClick: false, path: null, enabled: true };
    sidePanelState.set(holderId, state);
    if (method === 'setPanelBehavior') { state.openPanelOnActionClick = !!a[0]?.openPanelOnActionClick; return null; }
    if (method === 'getPanelBehavior') return { openPanelOnActionClick: state.openPanelOnActionClick };
    if (method === 'setOptions') {
      if (a[0]?.path !== undefined) state.path = a[0].path;
      if (a[0]?.enabled !== undefined) state.enabled = a[0].enabled;
      return null;
    }
    if (method === 'getOptions') return { path: state.path || extensionUiPath(extensionManifest), enabled: state.enabled };
    if (method === 'open') {
      const target = a[0]?.windowId !== undefined
        ? holderByWindowId(holder, a[0].windowId) : holder;
      if (!target) throw new Error(`No window with id: ${a[0].windowId}`);
      openExtensionPopup(target, target.id === holderId ? state.path : null);
      return null;
    }
    if (method === 'close') { if (extensionPopup?.holderId === holderId) closeExtensionPopup(); return null; }
  }
  if (api === 'tabGroups') {
    if (method === 'query') {
      const q = a[0] || {};
      return allGroupsFor(holder).filter(g =>
        (q.title === undefined || g.title === q.title) &&
        (q.color === undefined || g.color === q.color) &&
        (q.collapsed === undefined || g.collapsed === q.collapsed) &&
        (q.windowId === undefined || g.windowId === q.windowId));
    }
    const group = allGroupsFor(holder).find(g => g.id === a[0]);
    if (!group) throw new Error(`No group with id: ${a[0]}`);
    if (method === 'get') return group;
    if (method === 'update') {
      const props = a[1] || {};
      const target = visibleHoldersFor(holder).find(h => holderGroupId(h) === a[0]);
      if (target) {
        const meta = holderGroupMeta.get(target.id) || {};
        if (props.color) meta.color = props.color;
        if (props.collapsed !== undefined) meta.collapsed = props.collapsed;
        holderGroupMeta.set(target.id, meta);
        if (props.title && !target.isSupervisor) { target.name = props.title; saveConfig(); }
      } else if (customTabGroups.has(a[0])) {
        Object.assign(customTabGroups.get(a[0]), props);
      }
      const updated = allGroupsFor(holder).find(g => g.id === a[0]);
      emitExtensionEvent(holderId, 'tabGroups', 'onUpdated', [updated]);
      sendState();
      return updated;
    }
    if (method === 'move') {
      const targetWindowId = a[1]?.windowId;
      if (targetWindowId !== undefined && targetWindowId !== group.windowId &&
          !holderByWindowId(holder, targetWindowId)) {
        throw new Error(`No window with id: ${targetWindowId}`);
      }
      return group; // a holder group stays in its holder's window
    }
  }
  if (api === 'tabs' && (method === 'group' || method === 'ungroup')) {
    const tabIds = method === 'group'
      ? (Array.isArray(a[0]?.tabIds) ? a[0].tabIds : [a[0]?.tabIds])
      : (Array.isArray(a[0]) ? a[0] : [a[0]]);
    if (method === 'ungroup') {
      for (const id of tabIds) if (findTabForExtension(holder, id)) tabGroupOverrides.set(id, -1);
      return null;
    }
    let groupId = a[0]?.groupId;
    if (groupId === undefined || groupId === null || groupId < 0) {
      groupId = nextCustomGroupId++;
      const group = { id: groupId, title: '', color: 'grey', collapsed: false, windowId: holderWindowId(holder), ownerHolderId: holderId };
      customTabGroups.set(groupId, group);
      const { ownerHolderId, ...pubGroup } = group;
      emitExtensionEvent(holderId, 'tabGroups', 'onCreated', [pubGroup]);
    }
    for (const id of tabIds) if (findTabForExtension(holder, id)) tabGroupOverrides.set(id, groupId);
    return groupId;
  }
  if (api === 'tabs' && method !== 'group' && method !== 'ungroup') {
    if (method === 'query') {
      const q = a[0] || {};
      return visibleTabsFor(holder).filter(t =>
        (q.active === undefined || q.active === t.active) &&
        (q.pinned === undefined || q.pinned === t.pinned) &&
        (q.audible === undefined || q.audible === t.audible) &&
        (q.muted === undefined || q.muted === t.mutedInfo.muted) &&
        (q.highlighted === undefined || q.highlighted === t.highlighted) &&
        (q.discarded === undefined || q.discarded === t.discarded) &&
        (q.autoDiscardable === undefined || q.autoDiscardable === t.autoDiscardable) &&
        (q.frozen === undefined || q.frozen === t.frozen) &&
        (q.groupId === undefined || q.groupId === t.groupId) &&
        (q.status === undefined || q.status === t.status) &&
        (q.title === undefined || matchPattern(q.title, t.title)) &&
        (q.url === undefined || (Array.isArray(q.url)
          ? q.url.some(p => matchPattern(p, t.url)) : matchPattern(q.url, t.url))) &&
        (q.index === undefined || q.index === t.index) &&
        // One holder = one Chrome window; current/last-focused window is
        // the focused holder (when in scope).
        (q.currentWindow === undefined ||
          q.currentWindow === (t.windowId === holderWindowId(visibleFocusedHolder(holder)))) &&
        (q.lastFocusedWindow === undefined ||
          q.lastFocusedWindow === (t.windowId === holderWindowId(visibleFocusedHolder(holder)))) &&
        (q.windowId === undefined ||
          t.windowId === (q.windowId === -2
            ? holderWindowId(visibleFocusedHolder(holder)) : q.windowId)));
    }
    if (method === 'get') {
      const loc = findTabForExtension(holder, a[0]);
      if (!loc) throw new Error(`No tab with id: ${a[0]}`);
      return tabObject(loc.holder, loc.winId, loc.entry);
    }
    if (method === 'getCurrent') {
      const focused = focusedHolder();
      if (!focused || !visibleHoldersFor(holder).includes(focused)) return undefined;
      const entry = focused.windows.get(focused.activeWindowId);
      return entry ? tabObject(focused, focused.activeWindowId, entry) : undefined;
    }
    if (method === 'getAllInWindow') {
      const target = a[0] === undefined || a[0] === null
        ? visibleFocusedHolder(holder) : holderByWindowId(holder, a[0]);
      if (!target) throw new Error(`No window with id: ${a[0]}`);
      return visibleTabsFor(holder, target);
    }
    if (method === 'create') {
      const details = a[0] || {};
      const target = details.windowId !== undefined
        ? holderByWindowId(holder, details.windowId)
        : visibleFocusedHolder(holder);
      if (!target) throw new Error(`No window with id: ${details.windowId}`);
      const prevFocused = focusedHolderId;
      const prevActive = target.activeWindowId;
      const winId = createWindow(target, { url: normalizeTabUrl(details.url) });
      if (details.active === false) {
        if (prevActive && target.windows.has(prevActive)) target.activeWindowId = prevActive;
        focusedHolderId = prevFocused;
        relayout(); saveConfig(); sendState();
      } else {
        activateWindow(target, winId);
      }
      return tabObject(target, winId, target.windows.get(winId));
    }
    if (method === 'move') {
      const tabIds = Array.isArray(a[0]) ? a[0] : [a[0]];
      const target = a[1]?.windowId !== undefined
        ? holderByWindowId(holder, a[1].windowId) : visibleFocusedHolder(holder);
      if (!target) throw new Error(`No window with id: ${a[1]?.windowId}`);
      const moved = [];
      for (const id of tabIds) {
        const loc = findTabForExtension(holder, id);
        if (!loc) throw new Error(`No tab with id: ${id}`);
        if (loc.holder.id === target.id) {
          // Reorder within the holder: rebuild the map at the new index.
          const entries = [...target.windows.entries()];
          const from = entries.findIndex(([winId]) => winId === loc.winId);
          const [item] = entries.splice(from, 1);
          const to = a[1]?.index === undefined || a[1].index < 0
            ? entries.length : Math.min(a[1].index, entries.length);
          entries.splice(to, 0, item);
          target.windows = new Map(entries);
          moved.push(tabObject(target, loc.winId, loc.entry));
        } else {
          // A window's session cannot change, so a cross-holder move is a
          // fresh window in the target holder at the same URL.
          const url = loc.entry.failedUrl || loc.entry.view.webContents.getURL();
          const winId = createWindow(target, { url: normalizeTabUrl(url) });
          closeWindow(loc.holder.id, loc.winId, { keepClosedStack: false });
          moved.push(tabObject(target, winId, target.windows.get(winId)));
        }
      }
      relayout(); saveConfig(); sendState();
      return Array.isArray(a[0]) ? moved : moved[0];
    }
    if (method === 'getZoom') {
      const loc = findTabForExtension(holder, a[0]);
      if (!loc) throw new Error(`No tab with id: ${a[0]}`);
      return loc.entry.view.webContents.getZoomFactor();
    }
    if (method === 'setZoom') {
      const loc = findTabForExtension(holder, a[0]);
      if (!loc) throw new Error(`No tab with id: ${a[0]}`);
      setHolderZoom(loc.holder, a[1] || 1);
      return null;
    }
    // Remaining methods act on one tab (explicit id, or the focused tab).
    const tabId = typeof a[0] === 'number' ? a[0] : null;
    const props = (typeof a[0] === 'object' && a[0]) || a[1] || {};
    const loc = tabId !== null
      ? findTabForExtension(holder, tabId)
      : (() => { const f = focusedHolder();
          return f && visibleHoldersFor(holder).includes(f) && f.activeWindowId
            ? { holder: f, winId: f.activeWindowId, entry: f.windows.get(f.activeWindowId) }
            : null; })();
    if (method === 'remove') {
      const ids = Array.isArray(a[0]) ? a[0] : [a[0]];
      for (const id of ids) {
        const l = findTabForExtension(holder, id);
        if (!l) continue;
        if (l.holder.windows.size <= 1) {
          l.entry.failedUrl = null;
          loadWindowUrl(l.entry, START_URL);
        }
        else closeWindow(l.holder.id, l.winId);
      }
      return null;
    }
    if (!loc) throw new Error(`No tab with id: ${tabId}`);
    const wc = loc.entry.view.webContents;
    if (method === 'update') {
      if (props.url) {
        const url = normalizeTabUrl(props.url);
        if (!url) throw new Error(`Invalid URL: ${props.url}`);
        loc.entry.failedUrl = null;
        await loadWindowUrl(loc.entry, url);
      }
      if (typeof props.muted === 'boolean') wc.setAudioMuted(props.muted);
      if (props.active) activateWindow(loc.holder, loc.winId);
      return tabObject(loc.holder, loc.winId, loc.entry);
    }
    if (method === 'reload') { wc.reload(); return null; }
    if (method === 'goBack') { if (wc.navigationHistory?.canGoBack()) wc.navigationHistory.goBack(); return null; }
    if (method === 'goForward') { if (wc.navigationHistory?.canGoForward()) wc.navigationHistory.goForward(); return null; }
    if (method === 'duplicate') {
      const winId = createWindow(loc.holder,
        { url: normalizeTabUrl(loc.entry.failedUrl || wc.getURL()) });
      activateWindow(loc.holder, winId);
      return tabObject(loc.holder, winId, loc.holder.windows.get(winId));
    }
  }
  if (api === 'windows') {
    const populate = !!(a[0] && typeof a[0] === 'object' && a[0].populate) ||
      !!(a[1] && typeof a[1] === 'object' && a[1].populate);
    if (method === 'getCurrent' || method === 'getLastFocused') {
      return windowObject(holder, visibleFocusedHolder(holder), populate);
    }
    if (method === 'get') {
      const target = holderByWindowId(holder, a[0]);
      if (!target) throw new Error(`No window with id: ${a[0]}`);
      return windowObject(holder, target, populate);
    }
    if (method === 'getAll') {
      return visibleHoldersFor(holder).map(h => windowObject(holder, h, populate));
    }
    if (method === 'create') {
      const details = a[0] || {};
      const urls = (Array.isArray(details.url) ? details.url : [details.url])
        .map(normalizeTabUrl).filter(Boolean);
      if (holder.isSupervisor) {
        // A new Chrome window from the supervisor is a new VB.
        const id = await createGuest(null, true, urls[0] || null);
        const guest = guests.get(id);
        for (const url of urls.slice(1)) createWindow(guest, { url });
        if (details.tabId !== undefined) {
          const loc = findTabForExtension(holder, details.tabId);
          if (loc && loc.holder.id !== guest.id) {
            createWindow(guest, { url: normalizeTabUrl(
              loc.entry.failedUrl || loc.entry.view.webContents.getURL()) });
            closeWindow(loc.holder.id, loc.winId, { keepClosedStack: false });
          }
        }
        if (guest?.activeWindowId && details.focused !== false) {
          activateWindow(guest, guest.activeWindowId);
        }
        return windowObject(holder, guest, true);
      }
      for (const url of urls.length ? urls : [null]) {
        const winId = createWindow(holder, { url });
        if (details.focused !== false) activateWindow(holder, winId);
      }
      return windowObject(holder, holder, true);
    }
    if (method === 'update') {
      const target = holderByWindowId(holder, a[0]);
      if (!target) throw new Error(`No window with id: ${a[0]}`);
      if (propsFocused(a) && target.activeWindowId) {
        activateWindow(target, target.activeWindowId);
        target.windows.get(target.activeWindowId)?.view.webContents.focus();
      }
      return windowObject(holder, target, populate);
    }
    if (method === 'remove') {
      const target = holderByWindowId(holder, a[0]);
      if (!target) throw new Error(`No window with id: ${a[0]}`);
      // Closing a VB window closes that VB. The supervisor window is the
      // host itself and cannot be closed from an extension.
      if (!target.isSupervisor) closeGuest(target.id);
      return null;
    }
  }
  if (api === 'debugger') {
    if (method === 'getTargets') {
      return visibleHoldersFor(holder).flatMap(h =>
        [...h.windows.values()].map(w => ({
          id: String(w.view.webContents.id),
          tabId: w.view.webContents.id,
          type: 'page',
          title: w.view.webContents.getTitle(),
          url: w.view.webContents.getURL(),
          attached: debuggerAttachments.has(w.view.webContents.id),
        })));
    }
    const target = a[0] || {};
    const tabId = target.tabId ?? (target.targetId ? Number(target.targetId) : null);
    const loc = tabId !== null ? findTabForExtension(holder, tabId) : null;
    if (!loc) throw new Error('Debugger target is outside this browser group');
    const wc = loc.entry.view.webContents;
    if (method === 'attach') {
      if (!wc.debugger.isAttached()) {
        wc.debugger.attach(a[1] || '1.3');
        wc.debugger.on('message', (_e, msgMethod, params) => {
          emitExtensionEvent(holderId, 'debugger', 'onEvent', [{ tabId }, msgMethod, params]);
        });
        wc.debugger.once('detach', (_e, reason) => {
          debuggerAttachments.delete(tabId);
          emitExtensionEvent(holderId, 'debugger', 'onDetach', [{ tabId }, reason]);
        });
      }
      debuggerAttachments.set(tabId, { holderId, extensionId });
      return null;
    }
    if (method === 'detach') {
      if (wc.debugger.isAttached()) wc.debugger.detach();
      debuggerAttachments.delete(tabId);
      return null;
    }
    if (method === 'sendCommand') {
      if (!wc.debugger.isAttached()) throw new Error('Debugger is not attached to this tab');
      return wc.debugger.sendCommand(a[1], a[2] || {});
    }
  }
  if (api === 'contextMenus') {
    if (!contextMenuItems.has(holderId)) contextMenuItems.set(holderId, new Map());
    const items = contextMenuItems.get(holderId);
    if (method === 'create') { const item = a[0] || {}; const id = item.id || `item-${items.size + 1}`; items.set(id, { ...item, id }); return id; }
    if (method === 'update') { if (items.has(a[0])) Object.assign(items.get(a[0]), a[1] || {}); return null; }
    if (method === 'remove') { items.delete(a[0]); return null; }
    if (method === 'removeAll') { items.clear(); return null; }
  }
  if (api === 'alarms') {
    if (!extensionAlarms.has(holderId)) extensionAlarms.set(holderId, new Map());
    const alarms = extensionAlarms.get(holderId);
    const pub = (al) => ({ name: al.name, scheduledTime: al.scheduledTime, periodInMinutes: al.periodInMinutes });
    if (method === 'create') {
      const name = typeof a[0] === 'string' ? a[0] : '';
      const info = (typeof a[0] === 'object' ? a[0] : a[1]) || {};
      const delay = info.when ? Math.max(0, info.when - Date.now())
        : (info.delayInMinutes || info.periodInMinutes || 0) * 60000;
      const alarm = { name, scheduledTime: Date.now() + delay, periodInMinutes: info.periodInMinutes };
      const fire = () => {
        emitExtensionEvent(holderId, 'alarms', 'onAlarm', [pub(alarm)]);
        if (alarm.periodInMinutes) {
          alarm.scheduledTime = Date.now() + alarm.periodInMinutes * 60000;
          alarm.timer = setTimeout(fire, alarm.periodInMinutes * 60000);
        } else alarms.delete(name);
      };
      if (alarms.get(name)?.timer) clearTimeout(alarms.get(name).timer);
      alarm.timer = setTimeout(fire, delay);
      alarms.set(name, alarm);
      return null;
    }
    if (method === 'get') { const al = alarms.get(a[0] || ''); return al ? pub(al) : undefined; }
    if (method === 'getAll') return [...alarms.values()].map(pub);
    if (method === 'clear') { const al = alarms.get(a[0] || ''); if (al?.timer) clearTimeout(al.timer); return alarms.delete(a[0] || ''); }
    if (method === 'clearAll') { for (const al of alarms.values()) if (al.timer) clearTimeout(al.timer); alarms.clear(); return true; }
  }
  if (api === 'webNavigation') {
    if (method === 'getAllFrames') {
      const loc = findTabForExtension(holder, a[0]?.tabId);
      return loc ? [{ frameId: 0, parentFrameId: -1, url: loc.entry.view.webContents.getURL(), errorOccurred: false }] : [];
    }
    if (method === 'getFrame') {
      const loc = findTabForExtension(holder, a[0]?.tabId);
      return loc ? { frameId: 0, parentFrameId: -1, url: loc.entry.view.webContents.getURL(), errorOccurred: false } : null;
    }
  }
  if (api === 'notifications') {
    if (method === 'create') {
      const id = typeof a[0] === 'string' ? a[0] : `notification-${Date.now()}`;
      const options = (typeof a[0] === 'object' ? a[0] : a[1]) || {};
      if (Notification.isSupported()) {
        const n = new Notification({ title: options.title || 'VBrowser', body: options.message || '' });
        n.on('click', () => emitExtensionEvent(holderId, 'notifications', 'onClicked', [id]));
        n.show();
      }
      return id;
    }
    if (method === 'getAll') return {};
    if (method === 'getPermissionLevel') return 'granted';
    if (method === 'clear' || method === 'update') return true;
  }
  throw new Error(`Unsupported extension API: ${api}.${method}`);
}

function setupExtensionApi(holder) {
  registerCompatPreload(holder);
  setupSessionHandlers(holder);
  if (!ElectronChromeExtensions || holder.extensionsApi) return;
  try {
    holder.extensionsApi = new ElectronChromeExtensions({
      session: session.fromPartition(holder.partition),
      // chrome.tabs.create (native path; the shim normally intercepts):
      // details.windowId targets that holder, otherwise the focused
      // holder in scope — never a hardcoded VB.
      createTab: async (details) => {
        const target = (details.windowId !== undefined &&
          holderByWindowId(holder, details.windowId)) || visibleFocusedHolder(holder);
        const prevFocused = focusedHolderId;
        const prevActive = target.activeWindowId;
        const winId = createWindow(target, { url: normalizeTabUrl(details.url) });
        if (details.active === false) {
          // Background tab: keep the previous active window and focus,
          // even if the API layer tries to select the new tab.
          if (prevActive && target.windows.has(prevActive)) target.activeWindowId = prevActive;
          focusedHolderId = prevFocused;
          relayout(); saveConfig(); sendState();
        } else {
          activateWindow(target, winId);
        }
        return [target.windows.get(winId).view.webContents, win];
      },
      // chrome.tabs.update({active:true}) and friends land here.
      selectTab: (tab) => {
        if (suppressSelectCallback || !startupComplete) return;
        const loc = findWindowByWebContents(tab);
        if (loc) activateWindow(loc.holder, loc.winId);
      },
      // chrome.tabs.remove
      removeTab: (tab) => {
        if (closingWebContents.has(tab)) return;
        const loc = findWindowByWebContents(tab);
        if (!loc) return;
        if (loc.holder.windows.size <= 1) {
          // A holder always keeps one window: reset it instead of closing,
          // and re-register the tab the library just dropped.
          loc.entry.failedUrl = null;
          loadWindowUrl(loc.entry, START_URL);
          queueMicrotask(() => registerTab(loc.holder, loc.entry));
          return;
        }
        closeWindow(loc.holder.id, loc.winId);
      },
      // chrome.windows.create: supervisor -> a new VB; VB -> a new window.
      createWindow: async (details) => {
        const url = normalizeTabUrl(Array.isArray(details.url) ? details.url[0] : details.url);
        if (holder.isSupervisor) {
          const id = await createGuest(null, true, url);
          const guest = guests.get(id);
          if (guest?.activeWindowId) activateWindow(guest, guest.activeWindowId);
        } else {
          const winId = createWindow(holder, { url });
          activateWindow(holder, winId);
        }
        return win;
      },
      // Native windows.remove cannot name a holder window; the shim path
      // handles holder removal. Keep the host window alive here.
      removeWindow: async () => {},
      assignTabDetails: (details, tab) => {
        const loc = findWindowByWebContents(tab);
        if (loc) {
          details.groupId = tabGroupOverrides.has(tab.id)
            ? tabGroupOverrides.get(tab.id)
            : holderGroupId(loc.holder);
          // Native tab events must carry the holder window model too.
          details.windowId = holderWindowId(loc.holder);
          details.active = loc.holder.activeWindowId === loc.winId;
          details.highlighted = details.active;
          details.index = [...loc.holder.windows.keys()].indexOf(loc.winId);
          if (loc.entry.failedUrl) details.url = loc.entry.failedUrl;
        }
      },
    });
    holder.extensionApiError = null;
  } catch (e) {
    holder.extensionsApi = null;
    holder.extensionApiError = e.message;
  }
}

function registerTab(holder, entry) {
  const wc = entry.view.webContents;
  suppressSelectCallback = true;
  try {
    // Own session: public API.
    try { holder.extensionsApi?.addTab(wc, win); } catch { /* already added */ }
    // Supervisor session also tracks every VB window as a tab. The public
    // addTab() rejects cross-session tabs, so go through the store.
    if (!holder.isSupervisor && supervisor?.extensionsApi) {
      const store = supervisor.extensionsApi.ctx?.store;
      if (store?.addTab) store.addTab(wc, win);
    }
  } finally {
    suppressSelectCallback = false;
  }
}

function unregisterTab(entry) {
  const wc = entry.view.webContents;
  for (const holder of allHolders()) {
    const store = holder.extensionsApi?.ctx?.store;
    try { store?.removeTab(wc); } catch { /* not registered there */ }
  }
}

function notifyTabActivated(holder, entry) {
  const wc = entry.view.webContents;
  suppressSelectCallback = true;
  try {
    try { holder.extensionsApi?.selectTab(wc); } catch { /* not tracked */ }
    if (!holder.isSupervisor && supervisor?.extensionsApi?.api?.tabs) {
      try { supervisor.extensionsApi.api.tabs.onActivated(wc.id); } catch { /* ignore */ }
    }
  } finally {
    suppressSelectCallback = false;
  }
}

// ---------- extension loading ----------
function readManifest(dir) {
  return dir ? readJson(path.join(dir, 'manifest.json')) : null;
}

async function loadExtensionIntoHolder(holder) {
  setupExtensionApi(holder);
  if (!extensionPath) {
    holder.extensionStatus = 'No extension selected';
    holder.extensionError = true;
    holder.extensionId = null;
    sendState();
    return false;
  }
  try {
    const ses = session.fromPartition(holder.partition);
    const api = ses.extensions || ses;
    // Drop every previously host-loaded copy first, so switching
    // extensions never leaves the old one running beside the new one.
    if (api.getAllExtensions && api.removeExtension) {
      for (const e of api.getAllExtensions()) {
        try { api.removeExtension(e.id); } catch { /* already gone */ }
      }
    }
    const loader = api.loadExtension && api.loadExtension.bind(api);
    if (!loader) throw new Error('Extension loading API unavailable');
    const ext = await Promise.race([
      loader(extensionPath, { allowFileAccess: true }),
      new Promise((_, reject) => setTimeout(
        () => reject(new Error('timed out after 15s')), 15000)),
    ]);
    holder.extensionId = ext.id;
    holder.extensionError = false;
    holder.extensionStatus = `Extension loaded: ${ext.name} (${ext.version})`;
    // Wake the extension service worker now: pairing/websocket setup
    // usually happens there, and a dormant worker would never connect.
    try {
      await ses.serviceWorkers.startWorkerForScope(`chrome-extension://${ext.id}/`);
      console.log(`[vb] ${holder.id} service worker started (${ext.id})`);
    } catch (e) {
      console.log(`[vb] ${holder.id} service worker start failed: ${e.message}`);
    }
    sendState();
    return true;
  } catch (e) {
    holder.extensionId = null;
    holder.extensionError = true;
    holder.extensionStatus = `Extension failed: ${e.message}`;
    sendState();
    return false;
  }
}

async function applyExtensionEverywhere(reloadPages) {
  extensionManifest = readManifest(extensionPath);
  saveConfig();
  let ok = true;
  for (const holder of allHolders()) {
    holder.extensionStatus = 'Loading extension…';
    holder.extensionError = false;
    ok = (await loadExtensionIntoHolder(holder)) && ok;
    if (reloadPages) {
      for (const w of holder.windows.values()) w.view.webContents.reload();
    }
  }
  if (!ok) {
    // Make the failure impossible to miss: open the picker where the
    // user can pick another extension or save diagnostics.
    toolbarExpanded = true;
    relayout(); saveConfig();
  }
  sendState();
  return ok;
}

// The extension's own page: action popup first, then side panel, then options.
function extensionUiPath(manifest) {
  if (!manifest) return null;
  return manifest.action?.default_popup ||
    manifest.browser_action?.default_popup ||
    manifest.side_panel?.default_path ||
    manifest.options_page ||
    manifest.options_ui?.page || null;
}

function extensionUiUrl(holder) {
  const uiPath = extensionUiPath(extensionManifest);
  if (!holder.extensionId || !uiPath) {
    holder.extensionStatus = !holder.extensionId
      ? 'Cannot open the UI because no extension is loaded'
      : 'This extension has no popup/options page in its manifest';
    sendState();
    return null;
  }
  return `chrome-extension://${holder.extensionId}/${String(uiPath).replace(/^\/+/, '')}`;
}

// Chrome-style extension side panel: docked on the right, persistent
// until closed, labeled with the holder it belongs to. Content shrinks
// to make room instead of being covered.
function closeExtensionPopup() {
  if (!extensionPopup) return;
  const holderId = extensionPopup.holderId;
  const hostWindow = extensionPopup.hostWindow || win;
  for (const v of [extensionPopup.view, extensionPopup.header, extensionPopup.divider]) {
    if (!v) continue;
    try { hostWindow.contentView.removeChildView(v); } catch { /* gone */ }
    v.webContents.close();
  }
  extensionPopup = null;
  relayout();
  const closedHolder = holderById(holderId);
  emitExtensionEvent(holderId, 'sidePanel', 'onClosed',
    [{ windowId: closedHolder ? holderWindowId(closedHolder) : -1 }]);
  sendState();
}

function openExtensionPopup(holder, pathOverride) {
  closeExtensionPopup();
  let url = null;
  if (pathOverride && holder.extensionId) {
    url = `chrome-extension://${holder.extensionId}/${String(pathOverride).replace(/^\/+/, '')}`;
  } else {
    url = extensionUiUrl(holder);
  }
  if (!url) {
    toolbarExpanded = true;
    relayout(); saveConfig(); sendState();
    return false;
  }
  const view = new WebContentsView({ webPreferences: {
    session: session.fromPartition(holder.partition),
    contextIsolation: true, nodeIntegration: false, sandbox: true,
  }});
  const header = new WebContentsView({ webPreferences: {
    preload: path.join(__dirname, 'preload.js'), contextIsolation: true, nodeIntegration: false,
  }});
  const panelDivider = new WebContentsView({ webPreferences: {
    preload: path.join(__dirname, 'preload.js'), contextIsolation: true, nodeIntegration: false,
  }});
  const hostWindow = hostWindowFor(holder);
  extensionPopup = { view, header, divider: panelDivider, holderId: holder.id, hostWindow };
  hostWindow.contentView.addChildView(view);
  hostWindow.contentView.addChildView(header);
  hostWindow.contentView.addChildView(panelDivider);
  const holderLabel = holder.isSupervisor ? 'Supervisor' : holder.name;
  const dotColor = holder.isSupervisor ? '#2e9e5b' : '#3b82f6';
  header.webContents.loadURL('data:text/html,' + encodeURIComponent(
    '<body style="margin:0;height:100vh;display:flex;align-items:center;gap:8px;padding:0 10px;' +
    'font:13px system-ui,sans-serif;background:#f4f4f5;color:#18181b;border-bottom:1px solid #d4d4d8;box-sizing:border-box">' +
    `<span style="width:9px;height:9px;border-radius:50%;background:${dotColor};flex:none"></span>` +
    `<span style="font-weight:600;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${holderLabel}</span>` +
    '<span style="color:#71717a">extension</span>' +
    '<button onclick="window.host.closeExtensionPanel()" title="Close panel" ' +
    'style="margin-left:auto;border:0;background:transparent;font-size:16px;cursor:pointer;padding:2px 6px">\u00d7</button></body>'));
  panelDivider.webContents.loadURL('data:text/html,' + encodeURIComponent(
    '<body style="margin:0;height:100vh;cursor:col-resize;background:transparent">' +
    '<script>let drag=null;addEventListener("mousedown",e=>{drag=e.screenX});' +
    'addEventListener("mousemove",e=>{if(drag!==null){window.host.resizeExtensionPanel(drag-e.screenX);drag=e.screenX}});' +
    'addEventListener("mouseup",()=>drag=null)</script></body>'));
  attachWindowOpen(view.webContents, holder);
  view.webContents.on('did-fail-load', (_e, code, description, failedUrl) => {
    if (code === -3) return; // aborted by a newer navigation
    holder.extensionStatus = `Extension UI failed to load: ${description} (${failedUrl})`;
    holder.extensionError = true;
    closeExtensionPopup();
    toolbarExpanded = true;
    relayout(); saveConfig(); sendState();
  });
  view.webContents.on('will-navigate', (e, navUrl) => {
    // Links out of the extension UI open as a window in the same holder,
    // like Chrome; navigation inside the extension stays in the popup.
    if (/^https?:\/\//i.test(navUrl)) {
      e.preventDefault();
      const winId = createWindow(holder, { url: normalizeTabUrl(navUrl) });
      activateWindow(holder, winId);
    } else if (/^(mailto|tel):/i.test(navUrl)) {
      e.preventDefault();
      shell.openExternal(navUrl).catch(() => {});
    }
  });
  view.webContents.loadURL(url);
  relayout(); sendState();
  view.webContents.focus();
  emitExtensionEvent(holder.id, 'sidePanel', 'onOpened', [{ windowId: holderWindowId(holder) }]);
  return true;
}

function toggleExtensionPopup(holder) {
  if (extensionPopup && extensionPopup.holderId === holder.id) {
    closeExtensionPopup();
    return;
  }
  if (!holder.extensionId) {
    // Nothing loaded: take the user to the picker instead of failing quietly.
    toolbarExpanded = true;
    relayout(); saveConfig(); sendState();
    return;
  }
  openExtensionPopup(holder);
}

// ---------- diagnostics ----------
function loadedExtensionsOf(holder) {
  const ses = session.fromPartition(holder.partition);
  const api = ses.extensions || ses;
  return api.getAllExtensions ? api.getAllExtensions() : [];
}

function writeDiagnosticReport() {
  const lines = [];
  lines.push('VBrowser diagnostic report');
  lines.push(`Generated: ${new Date().toISOString()}`);
  lines.push(`Platform: ${process.platform} ${os.release()} (${os.arch()})`);
  lines.push(`Electron: ${process.versions.electron} / Chrome: ${process.versions.chrome} / Node: ${process.versions.node}`);
  lines.push(`Extension API layer: ${ElectronChromeExtensions ? 'electron-chrome-extensions loaded' : 'unavailable'}`);
  lines.push('Compatibility shims: sidePanel, tabGroups, debugger, tabs.group/ungroup (host IPC)');
  lines.push(`Layout: ${layout}${layout === 'split' ? ` panes=${JSON.stringify(splitPanes)} ratio=${splitRatio.toFixed(2)}` : ''} · Supervisor width: ${supervisorWidth} · Focused: ${focusedHolderId} · Active VB: ${activeGuestId}`);
  lines.push('');
  lines.push(`Selected extension path: ${extensionPath || '(none)'}`);
  if (extensionManifest) {
    const m = extensionManifest;
    lines.push(`manifest: name=${resolveName(extensionPath, m)} version=${m.version} manifest_version=${m.manifest_version}`);
    lines.push(`permissions: ${(m.permissions || []).join(', ') || '(none)'}`);
    lines.push(`host_permissions: ${(m.host_permissions || []).join(', ') || '(none)'}`);
    lines.push(`background: ${JSON.stringify(m.background || null)}`);
    lines.push(`Extension UI page: ${extensionUiPath(m) || '(none)'}`);
    lines.push(`content_scripts: ${(m.content_scripts || []).length}`);
  }
  lines.push('');
  for (const holder of allHolders()) {
    const label = holder.isSupervisor ? 'Supervisor' : holder.name;
    const tracked = holder.extensionsApi?.ctx?.store?.tabs?.size;
    lines.push(`[${label}] id=${holder.id} partition=${holder.partition} windows=${holder.windows.size}` +
      (holder.isSupervisor ? ` visible=${supervisorVisible}` : ''));
    lines.push(`  Status: ${holder.extensionStatus}`);
    lines.push(`  Extension API: ${holder.extensionsApi ? `active, ${tracked ?? '?'} tabs tracked` : `inactive${holder.extensionApiError ? ` (${holder.extensionApiError})` : ''}`}`);
    lines.push(`  Extensions loaded in session: ${loadedExtensionsOf(holder).map(e => `${e.name} ${e.version} (${e.id})`).join('; ') || '(none)'}`);
    try {
      const running = session.fromPartition(holder.partition).serviceWorkers.getAllRunning();
      const workers = Object.values(running).map(w => w.scriptURL);
      lines.push(`  Running service workers: ${workers.join('; ') || '(none)'}`);
    } catch { lines.push('  Running service workers: (unavailable)'); }
    for (const [winId, w] of holder.windows) {
      const mark = winId === holder.activeWindowId ? ' (active)' : '';
      lines.push(`  - ${winId}${mark}: ${w.view.webContents.getTitle() || '(no title)'} · ${w.view.webContents.getURL()}`);
    }
    lines.push('');
  }
  lines.push('Recent extension API calls through the host shims (newest last):');
  for (const e of extensionApiLog.slice(-60)) {
    lines.push(`  ${new Date(e.at).toISOString()} ${e.holderId} ${e.call} ${e.ok ? 'ok' : `FAILED: ${e.error}`}`);
  }
  if (!extensionApiLog.length) lines.push('  (none — the extension never called a shim API)');
  lines.push('');
  lines.push('Recent extension service-worker console messages (newest last):');
  for (const e of serviceWorkerLog.slice(-60)) {
    lines.push(`  ${new Date(e.at).toISOString()} ${e.holderId} level=${e.level} ${e.message} ${e.sourceUrl}`);
  }
  if (!serviceWorkerLog.length) lines.push('  (none)');
  lines.push('');
  lines.push(`Auto-detected extension candidates (${candidates.length}):`);
  for (const c of candidates) {
    lines.push(`  - ${c.name} ${c.version} · ${c.browser}/${c.profile} · ${c.path}`);
  }
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  diagnosticPath = path.join(app.getPath('downloads'), `vbrowser-diagnostic-${stamp}.txt`);
  fs.writeFileSync(diagnosticPath, lines.join('\n') + '\n', 'utf8');
  sendState();
  return diagnosticPath;
}

// ---------- holders and windows ----------
function makeHolder({ id, name, partition, isSupervisor = false, saved }) {
  return {
    id, name, partition, isSupervisor,
    extensionStatus: 'Checking extension…', extensionError: false, extensionId: null,
    extensionsApi: null, extensionApiError: null,
    windows: new Map(), activeWindowId: null,
    nextWindowNumber: saved?.nextWindowNumber || 1,
    zoomFactor: Number.isFinite(saved?.zoomFactor)
      ? Math.min(3, Math.max(0.25, saved.zoomFactor)) : 1,
    detached: null, detachedBounds: saved?.detachedBounds || null,
    wantDetached: !!saved?.detached,
  };
}


// ---------- window loading / error page / zoom / find ----------
function errorPageUrl(failedUrl, description, code) {
  const html = '<!doctype html><html><head><meta charset="utf-8"><title>Page failed to load</title>' +
    '<style>body{font:15px system-ui,sans-serif;background:#17171f;color:#eee;display:flex;' +
    'align-items:center;justify-content:center;height:100vh;margin:0}' +
    '.box{max-width:560px;padding:32px}h1{font-size:22px;margin:0 0 12px}' +
    'p{color:#a1a1aa;line-height:1.5;word-break:break-all}' +
    'a{display:inline-block;margin-top:16px;background:#4a5cff;color:#fff;text-decoration:none;' +
    'padding:8px 18px;border-radius:8px}</style></head><body><div class="box">' +
    '<h1>This page could not be loaded</h1>' +
    `<p>${escapeHtml(failedUrl)}</p><p>${escapeHtml(description || 'Load failed')}` +
    `${code ? ` (${code})` : ''}</p>` +
    `<a href="${escapeHtml(failedUrl)}">Retry</a></div></body></html>`;
  return 'data:text/html;charset=utf-8,' + encodeURIComponent(html);
}
// Load a URL into a window, never leaving a silent about:blank behind:
// invalid URLs and load rejections land on the error page with a retry.
function loadWindowUrl(entry, url) {
  const wc = entry.view.webContents;
  entry.pendingUrl = url;
  return wc.loadURL(url).catch((error) => {
    if (/ERR_ABORTED|-3/.test(String(error?.message || error))) return;
    if (!entry.failedUrl) {
      entry.failedUrl = url;
      entry.lastUrl = url;
      wc.loadURL(errorPageUrl(url, error?.message, null)).catch(() => {});
    }
    sendState();
  });
}
function setHolderZoom(holder, factor) {
  holder.zoomFactor = Math.min(3, Math.max(0.25, factor || 1));
  for (const entry of holder.windows.values()) {
    try { entry.view.webContents.setZoomFactor(holder.zoomFactor); } catch { /* gone */ }
  }
  setNotice(`${holder.isSupervisor ? 'Supervisor' : holder.name} zoom ${Math.round(holder.zoomFactor * 100)}%`);
  saveConfig(); sendState();
}
function openFind() {
  findOpen = true;
  relayout(); sendState();
  toolbar?.webContents.focus();
  toolbar?.webContents.send('focus-find');
}
function closeFind() {
  findOpen = false;
  findResult = null;
  focusedWindowContents()?.stopFindInPage('clearSelection');
  relayout(); sendState();
  focusedWindowContents()?.focus();
}
function startFind(text, forward = true) {
  const wc = focusedWindowContents();
  if (!wc) return;
  if (!text) { wc.stopFindInPage('clearSelection'); findResult = null; sendState(); return; }
  wc.findInPage(text, { forward, findNext: true });
}
function reopenClosedWindow() {
  while (closedWindows.length) {
    const { holderId, url } = closedWindows.pop();
    const holder = holderById(holderId) || focusedHolder();
    if (!holder) continue;
    const winId = createWindow(holder, { url });
    activateWindow(holder, winId, { keepLayout: layout !== 'single' });
    holder.windows.get(winId)?.view.webContents.focus();
    return;
  }
}
// window.open / target=_blank / Ctrl+click / middle-click.
// Real URLs: open a new window in the same holder (background dispositions
// do not steal focus). Blank opens are the tricky pattern —
// window.open('about:blank') then opener sets location.href, often after
// an async step. Denying those used to strand the link on a permanent
// about:blank, and adopting the child webContents into a WebContentsView
// deadlocks Electron (verified headless). So blank opens are allowed into
// a hidden child window in the same session, a placeholder window appears
// in the holder immediately, and when the child navigates somewhere real
// the placeholder loads that URL and the child is destroyed.
function attachWindowOpen(wc, holder) {
  wc.setWindowOpenHandler(({ url, disposition }) => {
    if (/^(mailto|tel):/i.test(url || '')) {
      shell.openExternal(url).catch(() => {});
      return { action: 'deny' };
    }
    if (/^(javascript|vbscript):/i.test(url || '')) return { action: 'deny' };
    const normalized = normalizeTabUrl(url);
    if (normalized && normalized !== 'about:blank') {
      const prevFocused = focusedHolderId;
      const prevActive = holder.activeWindowId;
      const winId = createWindow(holder, { url: normalized });
      if (disposition === 'background-tab') {
        if (prevActive && holder.windows.has(prevActive)) holder.activeWindowId = prevActive;
        focusedHolderId = prevFocused;
        relayout(); saveConfig(); sendState();
      } else {
        activateWindow(holder, winId, { keepLayout: layout !== 'single' });
      }
      return { action: 'deny' };
    }
    pendingOpenDispositions.set(wc, disposition);
    return {
      action: 'allow',
      overrideBrowserWindowOptions: {
        show: false,
        webPreferences: {
          session: session.fromPartition(holder.partition),
          contextIsolation: true, nodeIntegration: false, sandbox: true,
        },
      },
    };
  });
  wc.on('did-create-window', (childWindow) => {
    const disposition = pendingOpenDispositions.get(wc);
    pendingOpenDispositions.delete(wc);
    const prevFocused = focusedHolderId;
    const prevActive = holder.activeWindowId;
    const winId = createWindow(holder, { url: 'about:blank', allowBlank: true });
    const placeholder = holder.windows.get(winId);
    if (disposition === 'background-tab') {
      if (prevActive && holder.windows.has(prevActive)) holder.activeWindowId = prevActive;
      focusedHolderId = prevFocused;
      relayout(); saveConfig(); sendState();
    } else {
      activateWindow(holder, winId, { keepLayout: layout !== 'single' });
    }
    let transferred = false;
    const poll = setInterval(() => {
      if (childWindow.isDestroyed() || !holder.windows.has(winId)) {
        clearInterval(poll);
        if (!childWindow.isDestroyed()) childWindow.destroy();
        return;
      }
      const childUrl = childWindow.webContents.getURL();
      if (childUrl && childUrl !== 'about:blank') {
        transferred = true;
        clearInterval(poll);
        placeholder.failedUrl = null;
        loadWindowUrl(placeholder, childUrl);
        childWindow.destroy();
      }
    }, 250);
    setTimeout(() => clearInterval(poll), 60000);
    childWindow.on('closed', () => {
      clearInterval(poll);
      // Opener closed its blank child without navigating: drop the
      // placeholder too, unless the user already navigated it elsewhere.
      if (!transferred && holder.windows.has(winId) &&
          placeholder.view.webContents.getURL() === 'about:blank' &&
          holder.windows.size > 1) {
        closeWindow(holder.id, winId, { keepClosedStack: false });
      }
    });
  });
}
const pendingOpenDispositions = new WeakMap(); // opener wc -> disposition

function createWindow(holder, saved) {
  const number = saved?.id ? Number(saved.id.replace('win-', '')) : holder.nextWindowNumber++;
  const winId = saved?.id || `win-${number}`;
  if (holder.windows.has(winId)) return winId;
  holder.nextWindowNumber = Math.max(holder.nextWindowNumber, number + 1);
  const view = new WebContentsView({ webPreferences: {
    session: session.fromPartition(holder.partition),
    contextIsolation: true, nodeIntegration: false, sandbox: true,
  }});
  // A restored about:blank (persisted by older versions) is not a page the
  // user chose; fall back to the start page instead of a blank window.
  const savedUrl = normalizeTabUrl(saved?.url);
  const entry = {
    view, failedUrl: null, pendingUrl: null, favIconUrl: '',
    lastUrl: saved?.allowBlank ? 'about:blank'
      : (savedUrl && savedUrl !== 'about:blank' ? savedUrl : null),
    crashCount: 0,
  };
  holder.windows.set(winId, entry);
  hostWindowFor(holder).contentView.addChildView(view);
  const wc = view.webContents;
  const notify = () => {
    sendState();
    // Keep the split pane header's title current without a full relayout.
    if (layout === 'split' && splitPanes) {
      const i = splitPanes.findIndex(p => p.holderId === holder.id && p.winId === winId);
      if (i >= 0) updateSplitHeader(i, holder, entry,
        focusedHolderId === holder.id && holder.activeWindowId === winId && splitFocusIndex === i);
    }
  };
  ['page-title-updated', 'did-navigate-in-page', 'did-finish-load',
   'did-start-loading', 'did-stop-loading']
    .forEach(ev => wc.on(ev, notify));
  wc.on('page-favicon-updated', (_e, favicons) => {
    entry.favIconUrl = favicons?.[0] || '';
    notify();
  });
  wc.on('did-start-navigation', (_e, url, _isInPlace, isMainFrame) => {
    if (!isMainFrame) return;
    entry.pendingUrl = url;
    // Navigating anywhere real (including the error page's Retry link)
    // clears the failure; the error page itself is a data: URL.
    if (url && !url.startsWith('data:')) entry.failedUrl = null;
  });
  wc.on('did-navigate', (_e, url) => {
    // Persist only real pages: about:blank and the data: error page must
    // never become the restored URL.
    if (/^(https?|file):/i.test(url || '')) { entry.lastUrl = url; saveConfig(); }
    entry.pendingUrl = null;
    sendState();
  });
  wc.on('did-fail-load', (_e, code, description, failedUrl, isMainFrame) => {
    if (!isMainFrame || code === -3) return; // subframe, or aborted by a newer navigation
    if (!failedUrl || failedUrl.startsWith('data:')) return;
    entry.failedUrl = failedUrl;
    entry.lastUrl = failedUrl;
    entry.pendingUrl = null;
    saveConfig(); sendState();
    wc.loadURL(errorPageUrl(failedUrl, description, code)).catch(() => {});
  });
  wc.on('render-process-gone', (_e, details) => {
    if (details.reason === 'clean-exit' || closingWebContents.has(wc)) return;
    if (!holder.windows.has(winId)) return;
    entry.crashCount += 1;
    setNotice(`Page crashed (${details.reason}) in ${holder.name}; reloading…`);
    if (entry.crashCount <= 3) {
      setTimeout(() => { if (holder.windows.has(winId)) wc.reload(); }, 600);
    }
  });
  wc.on('unresponsive', () => setNotice(`Page in ${holder.name} is not responding…`));
  wc.on('responsive', () => { if (notice?.text.includes('not responding')) setNotice(null); });
  wc.on('found-in-page', (_e, result) => {
    if (focusedHolderId === holder.id && holder.activeWindowId === winId) {
      findResult = { matches: result.matches, activeMatchOrdinal: result.activeMatchOrdinal };
      sendState();
    }
  });
  wc.on('will-navigate', (e, navUrl) => {
    if (/^(mailto|tel):/i.test(navUrl)) {
      e.preventDefault();
      shell.openExternal(navUrl).catch(() => {});
    } else if (/^(javascript|vbscript):/i.test(navUrl)) {
      e.preventDefault();
    }
  });
  wc.on('dom-ready', () => {
    try { wc.setZoomFactor(holder.zoomFactor || 1); } catch { /* gone */ }
  });
  // Clicking a pane focuses its holder, so the address bar and window row
  // follow. Mouse events only: page loads also emit focus events, and
  // those must not steal the focused holder.
  wc.on('before-mouse-event', (_e, mouse) => {
    if (!startupComplete || mouse.type !== 'mouseDown') return;
    const paneIndex = layout === 'split' && splitPanes
      ? splitPanes.findIndex(p => p.holderId === holder.id && p.winId === winId) : -1;
    if (paneIndex < 0 && holder.activeWindowId !== winId) return;
    if (focusedHolderId !== holder.id || holder.activeWindowId !== winId ||
        (paneIndex >= 0 && splitFocusIndex !== paneIndex)) {
      if (paneIndex >= 0) splitFocusIndex = paneIndex;
      activateWindow(holder, winId, { keepLayout: layout !== 'single' });
    }
  });
  wc.on('before-input-event', (e, input) => {
    if (handleShortcut(holder, winId, input)) e.preventDefault();
  });
  wc.on('context-menu', (_e, params) => showContextMenu(holder, winId, params));
  const navEvent = (event) => () => emitExtensionEvent(holder.id, 'webNavigation', event, [{
    tabId: wc.id, frameId: 0, parentFrameId: -1, url: wc.getURL(), timeStamp: Date.now(),
  }]);
  wc.on('did-start-navigation', navEvent('onBeforeNavigate'));
  wc.on('did-navigate', navEvent('onCommitted'));
  wc.on('dom-ready', navEvent('onDOMContentLoaded'));
  wc.on('did-finish-load', navEvent('onCompleted'));
  wc.once('destroyed', () => closingWebContents.delete(wc));
  attachWindowOpen(wc, holder);
  registerTab(holder, entry);
  if (!holder.activeWindowId) holder.activeWindowId = winId;
  try { wc.setZoomFactor(holder.zoomFactor || 1); } catch { /* not ready */ }
  relayout(); saveConfig(); sendState();
  loadWindowUrl(entry, entry.lastUrl || START_URL);
  return winId;
}

function cycleWindow(holder, delta) {
  const ids = [...holder.windows.keys()];
  if (!ids.length) return;
  const index = ids.indexOf(holder.activeWindowId);
  const next = ids[(index + delta + ids.length) % ids.length];
  activateWindow(holder, next, { keepLayout: layout !== 'single' });
  holder.windows.get(next)?.view.webContents.focus();
}

function handleShortcut(holder, winId, input) {
  if (input.type !== 'keyDown') return false;
  const mod = input.control || input.meta;
  const key = (input.key || '').toLowerCase();
  if (mod && key === 't') {
    const id = createWindow(holder);
    activateWindow(holder, id, { keepLayout: layout !== 'single' });
    holder.windows.get(id)?.view.webContents.focus();
    return true;
  }
  if (mod && key === 'w') { closeWindow(holder.id, holder.activeWindowId); return true; }
  if (mod && key === 'l') {
    toolbar?.webContents.focus();
    toolbar?.webContents.send('focus-address');
    return true;
  }
  if (mod && key === 'tab') { cycleWindow(holder, input.shift ? -1 : 1); return true; }
  if ((mod && key === 'r') || key === 'f5') {
    const wc = holder.windows.get(holder.activeWindowId)?.view.webContents;
    if (input.shift) wc?.reloadIgnoringCache(); else wc?.reload();
    return true;
  }
  if (mod && key === 'f') { openFind(); return true; }
  if (mod && input.shift && key === 'd') {
    if (holder.isSupervisor) setNotice('The supervisor stays in the main window');
    else if (holder.detached) redockHolder(holder);
    else detachHolder(holder);
    return true;
  }
  if (mod && input.shift && key === 's') {
    if (layout === 'split') exitSplit(); else enterSplit();
    return true;
  }
  if (key === 'escape' && findOpen) { closeFind(); return true; }
  if (mod && input.shift && key === 't') { reopenClosedWindow(); return true; }
  if (mod && (key === '=' || key === '+')) {
    setHolderZoom(holder, (holder.zoomFactor || 1) * 1.1); return true;
  }
  if (mod && key === '-') {
    setHolderZoom(holder, (holder.zoomFactor || 1) / 1.1); return true;
  }
  if (mod && key === '0') { setHolderZoom(holder, 1); return true; }
  if (input.alt && key === 'arrowleft') {
    holder.windows.get(holder.activeWindowId)?.view.webContents.navigationHistory?.goBack();
    return true;
  }
  if (input.alt && key === 'arrowright') {
    holder.windows.get(holder.activeWindowId)?.view.webContents.navigationHistory?.goForward();
    return true;
  }
  return false;
}

function showContextMenu(holder, winId, params) {
  const wc = holder.windows.get(winId)?.view.webContents;
  if (!wc) return;
  const template = [];
  if (params.linkURL) {
    template.push(
      { label: 'Open link in new window', click: () => {
        const id = createWindow(holder, { url: normalizeTabUrl(params.linkURL) });
        activateWindow(holder, id, { keepLayout: layout !== 'single' });
      } },
      { label: 'Open link in background window', click: () => {
        createWindow(holder, { url: normalizeTabUrl(params.linkURL) });
        relayout(); saveConfig(); sendState();
      } },
      { label: 'Copy link address', click: () => clipboard.writeText(params.linkURL) },
      { label: 'Save link as…', click: () => wc.downloadURL(params.linkURL) },
      { type: 'separator' },
    );
  }
  if (params.srcURL && params.mediaType === 'image') {
    template.push(
      { label: 'Open image in new window', click: () => {
        const id = createWindow(holder, { url: normalizeTabUrl(params.srcURL) });
        activateWindow(holder, id, { keepLayout: layout !== 'single' });
      } },
      { label: 'Copy image address', click: () => clipboard.writeText(params.srcURL) },
      { label: 'Save image as…', click: () => wc.downloadURL(params.srcURL) },
      { type: 'separator' },
    );
  }
  if (params.selectionText) {
    const query = params.selectionText.slice(0, 200);
    template.push(
      { label: 'Copy', role: 'copy' },
      { label: `Search for “${query.slice(0, 40)}”`, click: () => {
        const id = createWindow(holder,
          { url: `https://www.google.com/search?q=${encodeURIComponent(query)}` });
        activateWindow(holder, id, { keepLayout: layout !== 'single' });
      } },
      { type: 'separator' },
    );
  }
  if (params.isEditable) {
    template.push({ label: 'Cut', role: 'cut' }, { label: 'Copy', role: 'copy' },
      { label: 'Paste', role: 'paste' }, { label: 'Select all', role: 'selectAll' },
      { type: 'separator' });
  }
  const extItems = [...(contextMenuItems.get(holder.id)?.values() || [])]
    .filter(item => !item.contexts || item.contexts.includes('all') ||
      (params.selectionText && item.contexts.includes('selection')) ||
      (params.linkURL && item.contexts.includes('link')) ||
      item.contexts.includes('page'));
  for (const item of extItems) {
    template.push({ label: item.title || item.id, click: () => {
      emitExtensionEvent(holder.id, 'contextMenus', 'onClicked', [
        { menuItemId: item.id, selectionText: params.selectionText || undefined,
          linkUrl: params.linkURL || undefined, pageUrl: params.pageURL },
        { id: wc.id, url: wc.getURL(), title: wc.getTitle(), windowId: holderWindowId(holder),
          groupId: holderGroupId(holder), active: holder.activeWindowId === winId },
      ]);
    } });
  }
  if (extItems.length) template.push({ type: 'separator' });
  template.push(
    { label: 'Back', enabled: wc.navigationHistory?.canGoBack(), click: () => wc.navigationHistory?.goBack() },
    { label: 'Forward', enabled: wc.navigationHistory?.canGoForward(), click: () => wc.navigationHistory?.goForward() },
    { label: 'Reload', click: () => wc.reload() },
    { type: 'separator' },
    { label: 'Inspect element', click: () => wc.inspectElement(params.x, params.y) },
  );
  Menu.buildFromTemplate(template).popup({ window: win });
}

function activateWindow(holder, winId, { keepLayout = layout !== 'single' } = {}) {
  if (!holder || !holder.windows.has(winId)) return;
  if (layout === 'split' && splitPanes && startupComplete) {
    // Already in a pane: just focus that pane. Otherwise the activated
    // window replaces the focused pane, like picking a tab in Chrome's
    // split view; the other pane stays put.
    const paneIndex = splitPanes.findIndex(p => p.holderId === holder.id && p.winId === winId);
    if (paneIndex >= 0) splitFocusIndex = paneIndex;
    else splitPanes[splitFocusIndex] = { holderId: holder.id, winId };
  }
  const changed = holder.activeWindowId !== winId || focusedHolderId !== holder.id;
  const focusChanged = focusedHolderId !== holder.id;
  holder.activeWindowId = winId;
  focusedHolderId = holder.id;
  if (focusChanged && startupComplete) {
    const targets = new Set(['supervisor', holder.id]);
    for (const id of targets) {
      emitExtensionEvent(id, 'windows', 'onFocusChanged', [holderWindowId(holder)]);
    }
  }
  if (holder.isSupervisor) {
    supervisorVisible = true;
  } else {
    activeGuestId = holder.id;
    if (!keepLayout) layout = 'single';
  }
  relayout(); saveConfig(); sendState();
  if (holder.detached && startupComplete && changed) {
    holder.detached.window.focus();
  }
  if (changed) notifyTabActivated(holder, holder.windows.get(winId));
}

function closeWindow(holderId, winId, { keepClosedStack = true } = {}) {
  const holder = holderById(holderId);
  if (!holder || !holder.windows.has(winId)) return;
  if (holder.windows.size <= 1) return; // a holder always keeps one window
  const entry = holder.windows.get(winId);
  const closedUrl = entry.failedUrl || entry.lastUrl ||
    entry.view.webContents.getURL();
  if (keepClosedStack && /^(https?|file):/i.test(closedUrl || '')) {
    closedWindows.push({ holderId, url: closedUrl });
    if (closedWindows.length > 25) closedWindows.shift();
  }
  closingWebContents.add(entry.view.webContents);
  unregisterTab(entry);
  try { hostWindowFor(holder).contentView.removeChildView(entry.view); } catch { /* gone */ }
  entry.view.webContents.close();
  holder.windows.delete(winId);
  if (holder.activeWindowId === winId) {
    holder.activeWindowId = holder.windows.keys().next().value ?? null;
    if (holder.activeWindowId) {
      notifyTabActivated(holder, holder.windows.get(holder.activeWindowId));
    }
  }
  relayout(); saveConfig(); sendState();
  holder.windows.get(holder.activeWindowId)?.view.webContents.focus();
}

async function restoreWindows(holder, saved, fallbackUrl) {
  const savedWindows = Array.isArray(saved?.windows) && saved.windows.length
    ? saved.windows
    : [{ url: fallbackUrl || saved?.url || null }];
  for (const w of savedWindows) createWindow(holder, w);
  if (saved?.activeWindowId && holder.windows.has(saved.activeWindowId)) {
    holder.activeWindowId = saved.activeWindowId;
  }
}

async function createSupervisor(saved, legacyUrl) {
  supervisor = makeHolder({
    id: 'supervisor', name: 'Supervisor',
    partition: 'persist:supervisor', isSupervisor: true, saved,
  });
  setupExtensionApi(supervisor);
  relayout(); sendState();
  await loadExtensionIntoHolder(supervisor);
  await restoreWindows(supervisor, saved, legacyUrl);
  relayout(); saveConfig(); sendState();
}

async function createGuest(saved, activate = true, initialUrl = null) {
  const number = saved ? Number(saved.id.replace('guest-', '')) : nextGuestNumber++;
  const id = saved?.id || `guest-${number}`;
  if (guests.has(id)) return id;
  nextGuestNumber = Math.max(nextGuestNumber, number + 1);
  const guest = makeHolder({
    id, name: saved?.name || `VB ${number}`,
    partition: `persist:${id}`, saved,
  });
  guests.set(id, guest);
  if (activate || !activeGuestId) activeGuestId = id;
  setupExtensionApi(guest);
  relayout(); saveConfig(); sendState();
  await loadExtensionIntoHolder(guest);
  await restoreWindows(guest, saved, initialUrl);
  relayout(); saveConfig(); sendState();
  if (startupComplete) {
    emitExtensionEvent('supervisor', 'windows', 'onCreated',
      [windowObject(supervisor || guest, guest, false)]);
  }
  return id;
}

function closeGuest(id) {
  const guest = guests.get(id);
  if (!guest) return;
  guest.closing = true;
  if (extensionPopup?.holderId === id) closeExtensionPopup();
  for (const entry of guest.windows.values()) {
    closingWebContents.add(entry.view.webContents);
    unregisterTab(entry);
    try { hostWindowFor(guest).contentView.removeChildView(entry.view); } catch { /* gone */ }
    entry.view.webContents.close();
    }
  if (guest.detached && !guest.detached.window.isDestroyed()) {
    guest.detached.window.destroy();
  }
  guest.detached = null;
  guests.delete(id);
  emitExtensionEvent('supervisor', 'windows', 'onRemoved', [holderWindowId(guest)]);
  if (activeGuestId === id) activeGuestId = guests.keys().next().value ?? null;
  if (focusedHolderId === id) {
    // Focus the remaining work area; only fall back to the supervisor
    // when no VB remains (and make sure it is visible then).
    if (activeGuestId) focusedHolderId = activeGuestId;
    else { focusedHolderId = 'supervisor'; supervisorVisible = true; }
  }
  relayout(); saveConfig(); sendState();
  focusedHolder()?.windows.get(focusedHolder().activeWindowId)?.view.webContents.focus();
}

// ---------- layout / state ----------
// ---------- split view ----------
function paneEntry(pane) {
  const holder = pane && holderById(pane.holderId);
  const entry = holder?.windows.get(pane.winId);
  return holder && entry ? { holder, winId: pane.winId, entry } : null;
}
// A window other than `exclude` to fill a pane: same holder's next window
// first, then another VB's active window, then the supervisor's.
function splitCandidate(exclude) {
  const ordered = [];
  const focused = focusedHolder();
  if (focused && !focused.isSupervisor) ordered.push(focused);
  ordered.push(...[...guests.values()].filter(g => !g.detached));
  if (supervisor) ordered.push(supervisor);
  for (const holder of ordered) {
    const winIds = [holder.activeWindowId, ...holder.windows.keys()];
    for (const winId of winIds) {
      if (!winId || !holder.windows.has(winId)) continue;
      if (exclude && exclude.holderId === holder.id && exclude.winId === winId) continue;
      return { holderId: holder.id, winId };
    }
  }
  return null;
}
function enterSplit(targetPane = null) {
  const focused = focusedHolder();
  let left = focused && !focused.isSupervisor && focused.activeWindowId
    ? { holderId: focused.id, winId: focused.activeWindowId }
    : splitCandidate(null);
  if (!left) {
    setNotice('Split view needs at least one window');
    return false;
  }
  let right = targetPane && !(targetPane.holderId === left.holderId && targetPane.winId === left.winId)
    ? targetPane : splitCandidate(left);
  if (!right) {
    // Only one window exists: open a second one in the same holder.
    const holder = holderById(left.holderId);
    const winId = createWindow(holder);
    right = { holderId: holder.id, winId };
  }
  splitPanes = [left, right];
  splitFocusIndex = targetPane ? 1 : 0;
  layout = 'split';
  const focusPane = paneEntry(splitPanes[splitFocusIndex]);
  if (focusPane) activateWindow(focusPane.holder, focusPane.winId);
  relayout(); saveConfig();
  const label = (pane) => {
    const holder = holderById(pane.holderId);
    return holder ? (holder.isSupervisor ? 'Supervisor' : holder.name) : pane.holderId;
  };
  setNotice(`Split view: ${label(splitPanes[0])} | ${label(splitPanes[1])} ` +
    '(drag the divider; Alt+click a chip to change a pane; Ctrl+Shift+S to exit)');
  sendState();
  return true;
}
function exitSplit() {
  layout = 'single';
  relayout(); saveConfig();
  setNotice('Split view off');
  sendState();
}
// Keep panes pointing at live, distinct windows after closes. Runs from
// relayout, but only once startup restore finished (before that, holders
// may not exist yet and the saved panes must not be discarded).
function validateSplit() {
  if (layout !== 'split' || !startupComplete) return;
  if (!splitPanes) { layout = 'single'; return; }
  for (let i = 0; i < 2; i++) {
    const other = splitPanes[1 - i];
    const dup = other && splitPanes[i].holderId === other.holderId &&
      splitPanes[i].winId === other.winId;
    const paneHolder = holderById(splitPanes[i].holderId);
    if (!paneEntry(splitPanes[i]) || dup || paneHolder?.detached) {
      const fill = splitCandidate(other);
      if (!fill) { layout = 'single'; splitPanes = null; return; }
      splitPanes[i] = fill;
    }
  }
}
function escapeHtml(text) {
  return String(text).replace(/[&<>"']/g, c =>
    ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
function updateSplitHeader(index, holder, entry, focusedPane) {
  const header = splitHeaders[index];
  if (!header) return;
  const label = `${holder.isSupervisor ? 'Supervisor' : holder.name} · ${entry.view.webContents.getTitle() || 'Untitled'}`;
  const key = `${focusedPane}|${label}`;
  if (splitHeaderKeys[index] === key) return;
  splitHeaderKeys[index] = key;
  const dotColor = holder.isSupervisor ? '#2e9e5b' : '#3b82f6';
  const bg = focusedPane ? '#2c2c3d' : '#1d1d27';
  const fg = focusedPane ? '#eee' : '#a1a1aa';
  header.webContents.loadURL('data:text/html,' + encodeURIComponent(
    `<body onmousedown="window.host.focusSplitPane(${index})" style="margin:0;height:100vh;display:flex;align-items:center;gap:7px;padding:0 8px;` +
    `font:12px system-ui,sans-serif;background:${bg};color:${fg};border-bottom:2px solid ${focusedPane ? '#4a5cff' : '#33333f'};box-sizing:border-box;cursor:pointer;user-select:none">` +
    `<span style="width:8px;height:8px;border-radius:50%;background:${dotColor};flex:none"></span>` +
    `<span style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${escapeHtml(label)}</span>` +
    '<button title="Exit split view" onmousedown="event.stopPropagation()" onclick="event.stopPropagation();window.host.toggleSplit()" ' +
    'style="margin-left:auto;border:0;background:transparent;color:inherit;font-size:13px;cursor:pointer;padding:1px 5px;flex:none">\u00d7</button></body>'));
}

// ---------- detachable holder windows (OS-level windows) ----------
// A VB can live in its own BrowserWindow that the user moves/resizes/snaps
// independently (two Chrome windows side by side), with its own toolbar.
// The supervisor stays in the host window. Closing a detached window
// re-docks the VB instead of closing it.
function hostWindowFor(holder) {
  return holder?.detached?.window || win;
}
function layoutDetached(holder) {
  const detached = holder?.detached;
  if (!detached || detached.window.isDestroyed()) return;
  const { width, height } = detached.window.getContentBounds();
  const top = toolbarHeight();
  detached.toolbar.setBounds({ x: 0, y: 0, width, height: top });
  const panelHere = extensionPopup && extensionPopup.hostWindow === detached.window;
  const panelW = panelHere
    ? Math.min(Math.max(extensionPanelWidth, 300), Math.max(300, width - 420)) : 0;
  for (const [winId, entry] of holder.windows) {
    const active = winId === holder.activeWindowId;
    entry.view.setVisible(active);
    if (active) {
      entry.view.setBounds({ x: 0, y: top, width: width - panelW, height: height - top });
    }
  }
  if (panelHere) {
    const x = width - panelW;
    extensionPopup.header.setBounds({ x, y: top, width: panelW, height: 36 });
    extensionPopup.view.setBounds({ x, y: top + 36, width: panelW, height: height - top - 36 });
    extensionPopup.divider.setBounds({ x: x - 3, y: top, width: 6, height: height - top });
  }
  for (const v of [extensionPopup?.divider, detached.toolbar]) {
    if (v) { try { detached.window.contentView.addChildView(v); } catch { /* detached */ } }
  }
}
function detachHolder(holder) {
  if (!holder || holder.isSupervisor || holder.detached) return false;
  if (layout === 'split' && splitPanes?.some(pane => pane.holderId === holder.id)) exitSplit();
  if (extensionPopup?.holderId === holder.id) closeExtensionPopup();
  const bounds = holder.detachedBounds || {};
  const detachedWindow = new BrowserWindow({
    width: bounds.width || 1100, height: bounds.height || 800,
    x: bounds.x, y: bounds.y,
    title: `VBrowser — ${holder.name}`,
  });
  const detachedToolbar = new WebContentsView({ webPreferences: {
    preload: path.join(__dirname, 'preload.js'), contextIsolation: true, nodeIntegration: false,
  }});
  holder.detached = { window: detachedWindow, toolbar: detachedToolbar };
  detachedWindow.contentView.addChildView(detachedToolbar);
  detachedToolbar.webContents.loadFile(path.join(__dirname, 'toolbar.html'));
  detachedToolbar.webContents.on('did-finish-load', () => { layoutDetached(holder); sendState(); });
  for (const entry of holder.windows.values()) {
    try { win.contentView.removeChildView(entry.view); } catch { /* not there */ }
    detachedWindow.contentView.addChildView(entry.view);
  }
  detachedWindow.on('resize', () => {
    holder.detachedBounds = detachedWindow.getBounds();
    layoutDetached(holder); saveConfig();
  });
  detachedWindow.on('move', () => {
    holder.detachedBounds = detachedWindow.getBounds();
    saveConfig();
  });
  detachedWindow.on('focus', () => {
    focusedHolderId = holder.id;
    activeGuestId = holder.id;
    sendState();
  });
  detachedWindow.on('close', () => {
    if (!holder.closing) redockHolder(holder);
  });
  // Main area falls back to another docked VB.
  if (activeGuestId === holder.id) {
    const fallback = [...guests.values()].find(g => g.id !== holder.id && !g.detached);
    if (fallback) activeGuestId = fallback.id;
  }
  focusedHolderId = holder.id;
  activeGuestId = holder.id;
  layoutDetached(holder);
  relayout(); saveConfig();
  setNotice(`${holder.name} detached into its own window (close it or press Dock to re-dock)`);
  sendState();
  return true;
}
function redockHolder(holder) {
  const detached = holder?.detached;
  if (!detached) return false;
  holder.detached = null;
  holder.detachedBounds = detached.window.isDestroyed()
    ? holder.detachedBounds : detached.window.getBounds();
  if (extensionPopup?.hostWindow === detached.window) closeExtensionPopup();
  for (const entry of holder.windows.values()) {
    try { detached.window.contentView.removeChildView(entry.view); } catch { /* gone */ }
    win.contentView.addChildView(entry.view);
  }
  if (!detached.window.isDestroyed()) detached.window.destroy();
  activeGuestId = holder.id;
  focusedHolderId = holder.id;
  relayout(); saveConfig();
  setNotice(`${holder.name} docked back into the main window`);
  sendState();
  return true;
}
function senderHolder(event) {
  for (const holder of guests.values()) {
    if (holder.detached?.toolbar.webContents.id === event.sender.id) return holder;
  }
  return focusedHolder();
}
function isDetachedSender(event) {
  return [...guests.values()].some(
    h => h.detached?.toolbar.webContents.id === event.sender.id);
}

function relayout() {
  if (!win || !toolbar) return;
  validateSplit();
  for (const holder of guests.values()) if (holder.detached) layoutDetached(holder);
  const { width, height } = win.getContentBounds();
  const top = toolbarHeight();
  toolbar.setBounds({ x: 0, y: 0, width, height: top });
  const panelW = extensionPopup && extensionPopup.hostWindow === win
    ? Math.min(Math.max(extensionPanelWidth, 300), Math.max(300, width - 520)) : 0;
  const contentW = width - panelW;
  const maxSupW = Math.max(0, contentW - (layout === 'split' ? 560 : 360));
  const supW = supervisor && supervisorVisible
    ? Math.min(supervisorWidth, maxSupW) : 0;
  if (divider) {
    divider.setVisible(supW > 0);
    if (supW > 0) divider.setBounds({ x: supW - 3, y: top, width: 6, height: height - top });
  }
  if (supervisor) {
    for (const [winId, w] of supervisor.windows) {
      // A supervisor window shown in a split pane lives there, not in the
      // left panel (one view, one place).
      const inPane = layout === 'split' && splitPanes?.some(
        p => p.holderId === 'supervisor' && p.winId === winId);
      const active = supervisorVisible && winId === supervisor.activeWindowId && !inPane;
      w.view.setVisible(active);
      if (active) w.view.setBounds({ x: 0, y: top, width: supW, height: height - top });
    }
  }
  const area = { x: supW, y: top, width: contentW - supW, height: height - top };
  const list = [...guests.entries()].filter(([, g]) => !g.detached);
  const inSplitPane = (holderId, winId) => layout === 'split' && splitPanes?.some(
    p => p.holderId === holderId && p.winId === winId);
  for (const [id, g] of list) {
    for (const [winId, w] of g.windows) {
      if (winId !== g.activeWindowId && !inSplitPane(id, winId)) w.view.setVisible(false);
    }
  }
  if (layout === 'split' && splitPanes) {
    lastSplitAreaWidth = area.width;
    const minPane = Math.min(SPLIT_MIN_PANE, Math.floor(area.width / 2));
    const leftW = Math.min(area.width - minPane,
      Math.max(minPane, Math.round(area.width * splitRatio)));
    const paneRects = [
      { x: area.x, width: leftW },
      { x: area.x + leftW, width: area.width - leftW },
    ];
    // Hide every guest window that is not in a pane (supervisor handled above).
    for (const [id, g] of list) {
      for (const [winId, w] of g.windows) {
        if (!inSplitPane(id, winId)) w.view.setVisible(false);
      }
    }
    splitPanes.forEach((pane, i) => {
      const found = paneEntry(pane);
      const header = splitHeaders[i];
      if (!found) { header?.setVisible(false); return; }
      if (header) {
        header.setVisible(true);
        header.setBounds({ x: paneRects[i].x, y: area.y, width: paneRects[i].width, height: SPLIT_HEADER_HEIGHT });
        updateSplitHeader(i, found.holder, found.entry,
          focusedHolderId === pane.holderId && found.holder.activeWindowId === pane.winId && splitFocusIndex === i);
      }
      found.entry.view.setVisible(true);
      found.entry.view.setBounds({
        x: paneRects[i].x, y: area.y + SPLIT_HEADER_HEIGHT,
        width: paneRects[i].width, height: area.height - SPLIT_HEADER_HEIGHT,
      });
    });
    if (splitDivider) {
      splitDivider.setVisible(true);
      splitDivider.setBounds({ x: area.x + leftW - 3, y: area.y, width: 6, height: area.height });
    }
  } else {
    splitHeaders.forEach(h => h?.setVisible(false));
    splitDivider?.setVisible(false);
    if (layout === 'grid' && list.length > 1) {
      const cols = Math.ceil(Math.sqrt(list.length));
      const rows = Math.ceil(list.length / cols);
      const cellW = Math.floor(area.width / cols), cellH = Math.floor(area.height / rows);
      list.forEach(([, g], i) => {
        const entry = g.windows.get(g.activeWindowId);
        if (!entry) return;
        entry.view.setVisible(true);
        entry.view.setBounds({
          x: area.x + (i % cols) * cellW,
          y: area.y + Math.floor(i / cols) * cellH,
          width: cellW, height: cellH,
        });
      });
    } else {
      for (const [id, g] of list) {
        const entry = g.windows.get(g.activeWindowId);
        if (!entry) continue;
        const active = id === activeGuestId;
        entry.view.setVisible(active);
        if (active) entry.view.setBounds(area);
      }
    }
  }
  if (extensionPopup && extensionPopup.hostWindow === win) {
    const x = width - panelW;
    extensionPopup.header.setBounds({ x, y: top, width: panelW, height: 36 });
    extensionPopup.view.setBounds({ x, y: top + 36, width: panelW, height: height - top - 36 });
    extensionPopup.divider.setBounds({ x: x - 3, y: top, width: 6, height: height - top });
  }
  // Raise chrome (dividers, split headers, toolbar) above page views.
  for (const v of [divider, splitHeaders[0], splitHeaders[1], splitDivider,
                   extensionPopup?.hostWindow === win ? extensionPopup.divider : null,
                   toolbar]) {
    if (v) { try { win.contentView.addChildView(v); } catch { /* detached */ } }
  }
}

function navState(wc) {
  const history = wc.navigationHistory;
  return {
    canGoBack: history ? history.canGoBack() : wc.canGoBack(),
    canGoForward: history ? history.canGoForward() : wc.canGoForward(),
  };
}

function holderState(h) {
  return {
    id: h.id, name: h.name, partition: h.partition,
    extensionStatus: h.extensionStatus,
    extensionError: !!h.extensionError,
    extensionLoaded: !!h.extensionId,
    activeWindowId: h.activeWindowId,
    detached: !!h.detached,
    zoomFactor: h.zoomFactor || 1,
    windows: [...h.windows.entries()].map(([winId, w]) => {
      const url = w.failedUrl || w.view.webContents.getURL();
      let title = w.view.webContents.getTitle();
      if (!title || title === 'Page failed to load') {
        try { title = new URL(url).hostname || winId; } catch { title = winId; }
      }
      return {
        id: winId, title, url,
        favIconUrl: w.favIconUrl || '',
        loading: w.view.webContents.isLoading(),
        ...navState(w.view.webContents),
      };
    }),
  };
}

function sendState() {
  if (!toolbar || toolbar.webContents.isDestroyed()) return;
  const base = {
    layout, splitPanes, splitRatio, splitFocusIndex,
    activeGuestId, focusedHolderId, extensionPath, diagnosticPath,
    supervisorVisible, toolbarExpanded, supervisorWidth, findOpen, findResult,
    notice: notice && Date.now() - notice.at < 12000 ? notice.text : null,
    extensionPopupHolderId: extensionPopup?.holderId || null,
    supervisor: supervisor ? holderState(supervisor) : null,
    candidates: candidates.map(c => ({
      name: c.name, version: c.version, browser: c.browser, profile: c.profile, path: c.path,
    })),
    guests: [...guests.values()].map(holderState),
    detachedHolderId: null,
  };
  toolbar.webContents.send('state', base);
  for (const holder of guests.values()) {
    const detachedToolbar = holder.detached?.toolbar;
    if (!detachedToolbar || detachedToolbar.webContents.isDestroyed()) continue;
    detachedToolbar.webContents.send('state', {
      ...base,
      layout: 'single', splitPanes: null,
      supervisor: null,
      guests: [holderState(holder)],
      focusedHolderId: holder.id,
      activeGuestId: holder.id,
      detachedHolderId: holder.id,
    });
  }
}

function focusedWindowContents() {
  const holder = focusedHolder();
  return holder?.windows.get(holder.activeWindowId)?.view.webContents ?? null;
}
function normalizeUrl(input) {
  const text = input.trim();
  if (!text) return null;
  if (/^(https?|chrome-extension|file):\/\//i.test(text)) return text;
  if (/^(about:blank|about:srcdoc)$/i.test(text)) return text.toLowerCase();
  // localhost, IPs, and host:port are addresses, not searches.
  if (/^(localhost|\d{1,3}(\.\d{1,3}){3}|\[[0-9a-f:]+\])(:\d+)?(\/\S*)?$/i.test(text)) {
    return `http://${text}`;
  }
  if (/^[\w-]+(\.[\w-]+)+(:\d+)?([/?#]\S*)?$/.test(text)) return `https://${text}`;
  return `https://www.google.com/search?q=${encodeURIComponent(text)}`;
}

// ---------- app ----------
app.setName('VBrowser');
if (!app.requestSingleInstanceLock()) {
  app.quit();
}
app.on('second-instance', () => {
  if (win) { if (win.isMinimized()) win.restore(); win.focus(); }
});
function buildAppMenu() {
  const template = [
    {
      label: 'File',
      submenu: [
        { label: 'New Window', accelerator: 'CmdOrCtrl+T', click: () => {
          const holder = focusedHolder();
          if (!holder) return;
          const winId = createWindow(holder);
          activateWindow(holder, winId, { keepLayout: layout !== 'single' });
        } },
        { label: 'New VB', click: async () => {
          const id = await createGuest();
          const guest = guests.get(id);
          if (guest?.activeWindowId) activateWindow(guest, guest.activeWindowId);
        } },
        { label: 'Reopen Closed Window', accelerator: 'CmdOrCtrl+Shift+T',
          click: () => reopenClosedWindow() },
        { type: 'separator' },
        { role: 'quit' },
      ],
    },
    {
      label: 'Edit',
      submenu: [
        { role: 'undo' }, { role: 'redo' }, { type: 'separator' },
        { role: 'cut' }, { role: 'copy' }, { role: 'paste' },
        { role: 'selectAll' }, { type: 'separator' },
        { label: 'Find in Page', accelerator: 'CmdOrCtrl+F', click: () => openFind() },
      ],
    },
    {
      label: 'View',
      submenu: [
        { label: 'Split View', accelerator: 'CmdOrCtrl+Shift+S',
          type: 'checkbox', checked: layout === 'split',
          click: () => { if (layout === 'split') exitSplit(); else enterSplit(); buildAppMenu(); } },
        { label: 'Show All VBs (Grid)', click: () => {
          layout = layout === 'grid' ? 'single' : 'grid';
          relayout(); saveConfig(); sendState();
        } },
        { label: 'Detach / Dock Focused VB (own OS window)',
          accelerator: 'CmdOrCtrl+Shift+D', click: () => {
            const holder = focusedHolder();
            if (!holder || holder.isSupervisor) {
              setNotice('Focus a VB first — the supervisor stays in the main window');
            } else if (holder.detached) redockHolder(holder);
            else detachHolder(holder);
          } },
        { label: 'Toggle Supervisor Panel', click: () => {
          supervisorVisible = !supervisorVisible;
          relayout(); saveConfig(); sendState();
        } },
        { type: 'separator' },
        { label: 'Zoom In', accelerator: 'CmdOrCtrl+=', click: () => {
          const holder = focusedHolder();
          if (holder) setHolderZoom(holder, (holder.zoomFactor || 1) * 1.1);
        } },
        { label: 'Zoom Out', accelerator: 'CmdOrCtrl+-', click: () => {
          const holder = focusedHolder();
          if (holder) setHolderZoom(holder, (holder.zoomFactor || 1) / 1.1);
        } },
        { label: 'Actual Size', accelerator: 'CmdOrCtrl+0', click: () => {
          const holder = focusedHolder();
          if (holder) setHolderZoom(holder, 1);
        } },
        { type: 'separator' },
        { label: 'Reload', accelerator: 'CmdOrCtrl+R',
          click: () => focusedWindowContents()?.reload() },
        { label: 'Diagnostics…', click: () => {
          try { setNotice(`Diagnostics saved: ${writeDiagnosticReport()}`); }
          catch (e) { setNotice(`Diagnostics failed: ${e.message}`); }
        } },
      ],
    },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}
app.whenReady().then(() => {
  buildAppMenu();
  const config = loadConfig();
  const savedGuests = Array.isArray(config.guests) ? config.guests : [];
  scanInstalledExtensions();
  repairExtensionPath();
  extensionManifest = readManifest(extensionPath);
  win = new BrowserWindow({ width: 1600, height: 950, title: 'VBrowser' });
  toolbar = new WebContentsView({ webPreferences: {
    preload: path.join(__dirname, 'preload.js'), contextIsolation: true, nodeIntegration: false,
  }});
  win.contentView.addChildView(toolbar);
  toolbar.webContents.loadFile(path.join(__dirname, 'toolbar.html'));
  divider = new WebContentsView({ webPreferences: {
    preload: path.join(__dirname, 'preload.js'), contextIsolation: true, nodeIntegration: false,
  }});
  win.contentView.addChildView(divider);
  divider.webContents.loadURL('data:text/html,' + encodeURIComponent(
    '<body style="margin:0;height:100vh;cursor:col-resize;background:transparent">' +
    '<script>let drag=null;addEventListener("mousedown",e=>{drag=e.screenX});' +
    'addEventListener("mousemove",e=>{if(drag!==null){window.host.resizeSupervisor(e.screenX-drag);drag=e.screenX}});' +
    'addEventListener("mouseup",()=>drag=null)</script></body>'));
  splitHeaders = [0, 1].map(() => {
    const header = new WebContentsView({ webPreferences: {
      preload: path.join(__dirname, 'preload.js'), contextIsolation: true, nodeIntegration: false,
    }});
    header.setVisible(false);
    win.contentView.addChildView(header);
    return header;
  });
  splitDivider = new WebContentsView({ webPreferences: {
    preload: path.join(__dirname, 'preload.js'), contextIsolation: true, nodeIntegration: false,
  }});
  splitDivider.setVisible(false);
  win.contentView.addChildView(splitDivider);
  splitDivider.webContents.loadURL('data:text/html,' + encodeURIComponent(
    '<body style="margin:0;height:100vh;cursor:col-resize;background:transparent">' +
    '<script>let drag=null;addEventListener("mousedown",e=>{drag=e.screenX});' +
    'addEventListener("mousemove",e=>{if(drag!==null){window.host.resizeSplit(e.screenX-drag);drag=e.screenX}});' +
    'addEventListener("mouseup",()=>drag=null)</script></body>'));
  toolbar.webContents.on('did-finish-load', async () => {
    await createSupervisor(config.supervisor || null, config.supervisorUrl || null);
    if (savedGuests.length) {
      for (const s of savedGuests) await createGuest(s, false);
      if (config.activeGuestId && guests.has(config.activeGuestId)) {
        activeGuestId = config.activeGuestId;
      } else if (!activeGuestId) {
        activeGuestId = guests.keys().next().value ?? null;
      }
    } else { await createGuest(); await createGuest(); }
    if (!holderById(focusedHolderId)) focusedHolderId = 'supervisor';
    if (focusedHolderId !== 'supervisor' && guests.has(focusedHolderId)) {
      activeGuestId = focusedHolderId;
    }
    for (const guest of guests.values()) {
      if (guest.wantDetached) detachHolder(guest);
    }
    startupComplete = true;
    const focused = focusedHolder();
    if (focused?.activeWindowId) {
      activateWindow(focused, focused.activeWindowId);
      focused.windows.get(focused.activeWindowId)?.view.webContents.focus();
    }
    relayout(); saveConfig(); sendState();
    if (process.env.VBROWSER_SELFTEST) runSelfTest(process.env.VBROWSER_SELFTEST);
  });
  win.on('resize', relayout);
  win.on('focus', () => {
    if (holderById(focusedHolderId)?.detached) {
      const fallback = [...guests.values()].find(g => !g.detached);
      focusedHolderId = fallback ? fallback.id : 'supervisor';
      if (fallback) activeGuestId = fallback.id;
      sendState();
    }
  });
  ipcMain.on('resize-extension-panel', (_e, delta) => {
    extensionPanelWidth = Math.min(640, Math.max(300, extensionPanelWidth + delta));
    relayout(); saveConfig();
  });
  ipcMain.on('close-extension-panel', () => closeExtensionPopup());
  ipcMain.on('resize-supervisor', (_e, delta) => {
    supervisorWidth = Math.min(SUPERVISOR_WIDTH_MAX,
      Math.max(SUPERVISOR_WIDTH_MIN, supervisorWidth + delta));
    relayout(); saveConfig(); sendState();
  });
  ipcMain.on('rename-guest', (_e, id, name) => {
    const guest = guests.get(id);
    const clean = String(name || '').trim().slice(0, 60);
    if (guest && clean) { guest.name = clean; saveConfig(); sendState(); }
  });
  ipcMain.on('add-guest', async () => {
    const id = await createGuest();
    const guest = guests.get(id);
    if (guest?.activeWindowId) activateWindow(guest, guest.activeWindowId);
  });
  ipcMain.on('close-guest', (_e, id) => closeGuest(id));
  ipcMain.on('select-holder', (_e, id) => {
    const holder = holderById(id);
    if (holder?.activeWindowId) {
      activateWindow(holder, holder.activeWindowId, { keepLayout: layout !== 'single' });
      holder.windows.get(holder.activeWindowId)?.view.webContents.focus();
    }
  });
  ipcMain.on('toggle-detach', (e, holderId) => {
    const holder = holderId ? holderById(holderId) : senderHolder(e);
    if (!holder || holder.isSupervisor) {
      setNotice('The supervisor stays in the main window; focus a VB to detach it');
      return;
    }
    if (holder.detached) redockHolder(holder);
    else detachHolder(holder);
  });
  ipcMain.on('add-window', (e) => {
    const holder = senderHolder(e);
    if (!holder) return;
    const winId = createWindow(holder);
    activateWindow(holder, winId, { keepLayout: layout !== 'single' });
    holder.windows.get(winId)?.view.webContents.focus();
  });
  ipcMain.on('close-window', (e, winId) => closeWindow(senderHolder(e).id, winId));
  ipcMain.on('select-window', (e, winId) => {
    const holder = senderHolder(e);
    if (holder) {
      activateWindow(holder, winId, { keepLayout: layout !== 'single' });
      holder.windows.get(winId)?.view.webContents.focus();
    }
  });
  ipcMain.on('toggle-supervisor', () => {
    supervisorVisible = !supervisorVisible;
    if (!supervisorVisible) {
      if (focusedHolderId === 'supervisor' && activeGuestId) focusedHolderId = activeGuestId;
    }
    relayout(); saveConfig(); sendState();
  });
  ipcMain.on('toggle-layout', (e) => {
    if (isDetachedSender(e)) return;
    layout = layout === 'single' ? 'grid' : 'single';
    relayout(); saveConfig(); sendState();
  });
  ipcMain.on('toggle-split', (e) => {
    if (isDetachedSender(e)) return;
    if (layout === 'split') exitSplit();
    else enterSplit();
  });
  ipcMain.on('send-to-split-pane', (_e, holderId, winId) => {
    const holder = holderById(holderId);
    if (!holder?.windows.has(winId)) return;
    const target = { holderId, winId };
    if (layout !== 'split' || !splitPanes) { enterSplit(target); return; }
    const otherIndex = 1 - splitFocusIndex;
    if (splitPanes[otherIndex].holderId === holderId && splitPanes[otherIndex].winId === winId) {
      splitFocusIndex = otherIndex;
    } else if (splitPanes[splitFocusIndex].holderId === holderId &&
        splitPanes[splitFocusIndex].winId === winId) {
      return; // already the focused pane
    } else {
      splitPanes[otherIndex] = target;
      splitFocusIndex = otherIndex;
    }
    activateWindow(holder, winId);
    holder.windows.get(winId)?.view.webContents.focus();
    relayout(); saveConfig(); sendState();
  });
  ipcMain.on('focus-split-pane', (_e, index) => {
    if (layout !== 'split' || !splitPanes?.[index]) return;
    splitFocusIndex = index;
    const found = paneEntry(splitPanes[index]);
    if (found) {
      activateWindow(found.holder, found.winId);
      found.entry.view.webContents.focus();
    }
    relayout(); saveConfig(); sendState();
  });
  ipcMain.on('resize-split', (_e, delta) => {
    if (!lastSplitAreaWidth) return;
    splitRatio = Math.min(0.85, Math.max(0.15, splitRatio + delta / lastSplitAreaWidth));
    relayout(); saveConfig();
  });
  ipcMain.on('set-toolbar-expanded', (_e, expanded) => {
    toolbarExpanded = !!expanded;
    relayout(); saveConfig(); sendState();
  });
  ipcMain.on('navigate', (e, input) => {
    const url = normalizeUrl(input);
    const holder = senderHolder(e);
    const entry = holder?.windows.get(holder.activeWindowId);
    if (url && entry) { entry.failedUrl = null; loadWindowUrl(entry, url); }
  });
  ipcMain.on('nav-action', (e, action) => {
    const holder = senderHolder(e);
    const wc = holder?.windows.get(holder.activeWindowId)?.view.webContents;
    if (!wc) return;
    const history = wc.navigationHistory;
    if (action === 'back') history?.goBack();
    if (action === 'forward') history?.goForward();
    if (action === 'reload') wc.reload();
    if (action === 'stop') wc.stop();
  });
  ipcMain.on('find', (_e, text, forward) => startFind(text, forward !== false));
  ipcMain.on('find-close', () => closeFind());
  ipcMain.on('shortcut', (e, action) => {
    const holder = senderHolder(e);
    if (!holder) return;
    if (action === 'find') openFind();
    if (action === 'split') { if (layout === 'split') exitSplit(); else enterSplit(); }
    if (action === 'detach') {
      if (holder.isSupervisor) setNotice('The supervisor stays in the main window');
      else if (holder.detached) redockHolder(holder);
      else detachHolder(holder);
    }
    if (action === 'reopen') reopenClosedWindow();
    if (action === 'zoom-in') setHolderZoom(holder, (holder.zoomFactor || 1) * 1.1);
    if (action === 'zoom-out') setHolderZoom(holder, (holder.zoomFactor || 1) / 1.1);
    if (action === 'zoom-reset') setHolderZoom(holder, 1);
    if (action === 'new-window') {
      const winId = createWindow(holder);
      activateWindow(holder, winId, { keepLayout: layout !== 'single' });
    }
    if (action === 'close-window') closeWindow(holder.id, holder.activeWindowId);
  });
  ipcMain.on('choose-extension', async () => {
    const result = await dialog.showOpenDialog(win, {
      title: 'Choose an unpacked extension folder (the folder containing manifest.json)',
      properties: ['openDirectory'],
    });
    if (result.canceled || !result.filePaths[0]) return;
    const resolved = resolveExtensionDir(result.filePaths[0]);
    if (!resolved) {
      setNotice(`No manifest.json found in ${result.filePaths[0]} or its subfolders`);
      toolbarExpanded = true; relayout(); saveConfig(); sendState();
      return;
    }
    extensionPath = resolved;
    await applyExtensionEverywhere(true);
  });
  ipcMain.on('load-detected-extension', async (_e, extPath) => {
    // Only paths the scan itself produced are accepted from the renderer.
    if (!candidates.some(c => c.path === extPath)) return;
    const resolved = resolveExtensionDir(extPath);
    if (!resolved) {
      scanInstalledExtensions();
      if (repairExtensionPath()) { await applyExtensionEverywhere(true); return; }
      setNotice('That extension folder is gone; rescanned installed browsers');
      sendState();
      return;
    }
    extensionPath = resolved;
    await applyExtensionEverywhere(true);
  });
  ipcMain.on('rescan-extensions', () => {
    scanInstalledExtensions();
    if (repairExtensionPath()) { applyExtensionEverywhere(true); return; }
    setNotice(`Found ${candidates.length} extension(s) in installed browsers`);
    sendState();
  });
  ipcMain.on('toggle-extension-popup', (e) => {
    const holder = senderHolder(e);
    if (holder) toggleExtensionPopup(holder);
  });
  ipcMain.on('write-diagnostic', () => {
    try {
      const file = writeDiagnosticReport();
      setNotice(`Diagnostics saved: ${file}`);
    } catch (e) {
      setNotice(`Diagnostics failed: ${e.message}`);
    }
  });
});

// Headless self-test, only with VBROWSER_SELFTEST=1|2 in the environment
// (never in normal use): exercises the holder-window model, link opening,
// error page, find, zoom, and split view against a local HTTP server,
// writes vbrowser-selftest.json into userData, and quits. Phase 2 checks
// that phase 1's windows/URLs were restored from config.
async function runSelfTest(phase) {
  const http = require('http');
  const results = [];
  const check = (name, ok, detail = '') => { results.push({ name, ok: !!ok, detail: String(detail) }); console.log(`[vb-selftest] ${ok ? 'PASS' : 'FAIL'} ${name}`); };
  const wait = (ms) => new Promise(r => setTimeout(r, ms));
  const waitFor = async (fn, timeout = 8000) => {
    const start = Date.now();
    while (Date.now() - start < timeout) {
      const value = fn();
      if (value) return value;
      await wait(150);
    }
    return null;
  };
  setTimeout(() => { console.log('[vb-selftest] WATCHDOG timeout'); app.exit(2); }, 75000);
  try {
    if (phase === '2') {
      const urls = allHolders().flatMap(h =>
        [...h.windows.values()].map(w => w.failedUrl || w.lastUrl || w.view.webContents.getURL()));
      check('restore: windows restored from config', urls.length >= 3, urls.join(','));
      check('restore: no about:blank restored', !urls.includes('about:blank'), urls.join(','));
      check('restore: split layout restored or single', ['split', 'single', 'grid'].includes(layout), layout);
    } else {
      const server = http.createServer((req, res) => {
        res.setHeader('content-type', 'text/html');
        if (req.url === '/opener') {
          res.end('<title>Opener</title><body>opener page needle needle</body>');
        } else {
          res.end(`<title>Page ${req.url}</title><body>hello needle needle needle ${req.url}</body>`);
        }
      });
      await new Promise(r => server.listen(0, '127.0.0.1', r));
      const base = `http://127.0.0.1:${server.address().port}`;
      const api = (holderId, apiName, method, args) =>
        handleExtensionApi({ holderId, extensionId: 'selftest', api: apiName, method, args });
      await wait(500);

      // Holder-window model.
      const supWindows = await api('supervisor', 'windows', 'getAll', [{ populate: true }]);
      check('windows.getAll: supervisor sees 3 windows', supWindows.length === 3,
        supWindows.map(w => w.id).join(','));
      check('windows.getAll: distinct windowIds',
        new Set(supWindows.map(w => w.id)).size === 3);
      check('windows.getAll: populate tabs carry holder windowId',
        supWindows.every(w => w.tabs.every(t => t.windowId === w.id)));
      const guestIds = [...guests.keys()];
      const vb1Windows = await api(guestIds[0], 'windows', 'getAll', [{}]);
      check('windows.getAll: VB sees only its own window', vb1Windows.length === 1,
        vb1Windows.map(w => w.id).join(','));
      const vb2WindowId = holderWindowId(guests.get(guestIds[1]));
      const created = await api('supervisor', 'tabs', 'create',
        [{ windowId: vb2WindowId, url: `${base}/targeted` }]);
      check('tabs.create windowId targets VB2', created.windowId === vb2WindowId,
        `created in ${created.windowId}, want ${vb2WindowId}`);
      const targeted = await waitFor(() => {
        const entry = [...guests.get(guestIds[1]).windows.values()]
          .find(w => w.view.webContents.getURL() === `${base}/targeted`);
        return entry && entry.view.webContents.getTitle() === 'Page /targeted' ? entry : null;
      });
      check('tabs.create targeted URL actually loads', !!targeted);
      let scopeError = null;
      try {
        await api(guestIds[0], 'tabs', 'create', [{ windowId: vb2WindowId, url: `${base}/nope` }]);
      } catch (e) { scopeError = e; }
      check('tabs.create: VB cannot target another VB', !!scopeError, scopeError?.message);
      activateWindow(supervisor, supervisor.activeWindowId);
      const unspecified = await api('supervisor', 'tabs', 'create', [{ url: '127.0.0.1:' + server.address().port + '/bare' }]);
      check('tabs.create unspecified goes to focused holder (supervisor)',
        unspecified.windowId === holderWindowId(supervisor), unspecified.windowId);
      const bareLoaded = await waitFor(() => {
        const entry = [...supervisor.windows.values()]
          .find(w => w.view.webContents.getURL() === `${base}/bare`);
        return entry || null;
      });
      check('tabs.create bare host:port URL normalized and loads (not about:blank)', !!bareLoaded);
      const current = await api('supervisor', 'tabs', 'query',
        [{ active: true, currentWindow: true }]);
      check('tabs.query currentWindow = focused holder active tab',
        current.length === 1 && current[0].windowId === holderWindowId(supervisor),
        JSON.stringify(current.map(t => [t.windowId, t.url])));
      const allActive = await api('supervisor', 'tabs', 'query', [{ active: true }]);
      check('tabs.query active: one per holder window', allActive.length === 3,
        allActive.map(t => t.windowId).join(','));
      const lastFocused = await api('supervisor', 'windows', 'getLastFocused', [{}]);
      check('windows.getLastFocused = supervisor', lastFocused.id === holderWindowId(supervisor));

      // window.open('about:blank') then set location (the stranded-link bug).
      const openerWinId = createWindow(guests.get(guestIds[0]), { url: `${base}/opener` });
      activateWindow(guests.get(guestIds[0]), openerWinId);
      const openerEntry = guests.get(guestIds[0]).windows.get(openerWinId);
      await waitFor(() => openerEntry.view.webContents.getTitle() === 'Opener');
      const beforeCount = guests.get(guestIds[0]).windows.size;
      const exec = (code) => Promise.race([
        openerEntry.view.webContents.executeJavaScript(code),
        wait(5000).then(() => 'timeout'),
      ]);
      console.log('[vb-selftest] opening blank child…');
      await exec(`window.__child = window.open('about:blank'); !!window.__child`);
      await wait(700);
      console.log('[vb-selftest] setting child location…');
      await exec(`window.__child.location.href = '${base}/from-blank'; true`);
      const fromBlank = await waitFor(() => {
        const entry = [...guests.get(guestIds[0]).windows.values()]
          .find(w => w.view.webContents.getURL() === `${base}/from-blank`);
        return entry && entry.view.webContents.getTitle() === 'Page /from-blank' ? entry : null;
      });
      check('window.open about:blank then location loads real page in same VB',
        !!fromBlank && guests.get(guestIds[0]).windows.size === beforeCount + 1,
        [...guests.get(guestIds[0]).windows.values()]
          .map(w => w.view.webContents.getURL()).join(','));

      // Error page on a dead host.
      const deadWinId = createWindow(guests.get(guestIds[0]), { url: 'http://127.0.0.1:9/dead' });
      const deadEntry = guests.get(guestIds[0]).windows.get(deadWinId);
      const errorShown = await waitFor(() =>
        deadEntry.failedUrl === 'http://127.0.0.1:9/dead' &&
        deadEntry.view.webContents.getTitle() === 'Page failed to load');
      check('did-fail-load shows error page with failedUrl kept', !!errorShown,
        `${deadEntry.failedUrl} / ${deadEntry.view.webContents.getTitle()}`);

      // Find + zoom.
      activateWindow(guests.get(guestIds[0]), openerWinId);
      openFind();
      startFind('needle', true);
      const found = await waitFor(() => findResult && findResult.matches >= 2);
      check('find-in-page reports matches', !!found, JSON.stringify(findResult));
      closeFind();
      setHolderZoom(guests.get(guestIds[0]), 1.25);
      check('zoom applies to holder windows',
        Math.abs(openerEntry.view.webContents.getZoomFactor() - 1.25) < 0.01,
        openerEntry.view.webContents.getZoomFactor());
      setHolderZoom(guests.get(guestIds[0]), 1);

      // Split view still works.
      check('split: enter', enterSplit() && layout === 'split');
      await wait(300);
      const paneVisible = splitPanes.every(pane => {
        const foundPane = paneEntry(pane);
        return foundPane && foundPane.entry.view.getBounds().width > 100;
      });
      check('split: both panes laid out', paneVisible);
      exitSplit();
      check('split: exit', layout === 'single');

      // Closed-window reopen stack.
      const reopenWinId = createWindow(guests.get(guestIds[0]), { url: `${base}/reopen` });
      await waitFor(() =>
        guests.get(guestIds[0]).windows.get(reopenWinId)?.view.webContents.getURL() === `${base}/reopen`);
      closeWindow(guestIds[0], reopenWinId);
      reopenClosedWindow();
      const reopened = await waitFor(() =>
        [...guests.get(guestIds[0]).windows.values()]
          .some(w => (w.lastUrl || w.view.webContents.getURL()) === `${base}/reopen`));
      check('Ctrl+Shift+T reopen stack restores closed window', !!reopened);

      // Detachable OS windows.
      const vb2 = guests.get(guestIds[1]);
      const windowsBefore = BrowserWindow.getAllWindows().length;
      check('detach: VB2 into own OS window', detachHolder(vb2) &&
        BrowserWindow.getAllWindows().length === windowsBefore + 1);
      await wait(400);
      const detachedEntry = vb2.windows.get(vb2.activeWindowId);
      check('detach: active window laid out in detached window',
        detachedEntry.view.getBounds().width > 200,
        JSON.stringify(detachedEntry.view.getBounds()));
      check('detach: supervisor cannot detach', detachHolder(supervisor) === false);
      check('redock: back into main window', redockHolder(vb2) &&
        BrowserWindow.getAllWindows().length === windowsBefore);
      server.close();
    }
  } catch (error) {
    check('selftest completed without exception', false, error.stack || error.message);
  }
  const passed = results.filter(r => r.ok).length;
  const report = { phase, passed, total: results.length, results };
  try {
    fs.writeFileSync(path.join(app.getPath('userData'), 'vbrowser-selftest.json'),
      JSON.stringify(report, null, 2));
  } catch { /* report also goes to stdout */ }
  console.log(`[vb-selftest] phase=${phase} ${passed}/${results.length} passed`);
  for (const r of results) console.log(`[vb-selftest] ${r.ok ? 'PASS' : 'FAIL'} ${r.name} ${r.detail}`);
  saveConfig();
  app.quit();
}

app.on('window-all-closed', () => app.quit());
