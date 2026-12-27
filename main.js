// VBrowser Electron prototype v0.5: host shell + supervisor + guest
// browsers (VBs). A "holder" is a group with one persistent session
// partition and several windows (tab-like WebContentsViews) sharing that
// session. The supervisor is a special holder: always present on the left,
// with its own partition (persist:supervisor) and its own windows, just
// like a VB. The chosen extension is loaded into every holder's session
// separately, so each side runs its own copy.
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
let extensionPanelWidth = 400;
const closingWebContents = new Set();
let suppressSelectCallback = false;
let startupComplete = false; // focus/select events during restore must not steal focus

const toolbarHeight = () => (toolbarExpanded ? TOOLBAR_HEIGHT_EXPANDED : TOOLBAR_HEIGHT);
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
    windows: [...h.windows.entries()].map(([winId, w]) => ({ id: winId, url: w.lastUrl || null })),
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
function groupObject(holder) {
  const meta = holderGroupMeta.get(holder.id) || {};
  return {
    id: holderGroupId(holder),
    title: holder.name,
    color: meta.color || (holder.isSupervisor ? 'green' : 'blue'),
    collapsed: !!meta.collapsed,
    windowId: win ? win.id : 0,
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
    windowId: win ? win.id : 0,
    index: index ?? 0,
    groupId: tabGroupOverrides.has(wc.id) ? tabGroupOverrides.get(wc.id) : holderGroupId(holder),
    active: focusedHolderId === holder.id && holder.activeWindowId === winId,
    highlighted: focusedHolderId === holder.id && holder.activeWindowId === winId,
    pinned: false,
    audible: (() => { try { return wc.isCurrentlyAudible(); } catch { return false; } })(),
    mutedInfo: { muted: (() => { try { return wc.isAudioMuted(); } catch { return false; } })() },
    discarded: false,
    autoDiscardable: true,
    frozen: false,
    incognito: false,
    status: (() => { try { return wc.isLoading() ? 'loading' : 'complete'; } catch { return 'complete'; } })(),
    title: wc.getTitle() || '',
    url: wc.getURL() || '',
    pendingUrl: '',
    favIconUrl: entry.favIconUrl || '',
    width: bounds.width || 0,
    height: bounds.height || 0,
    sessionId: holder.id,
  };
}
function visibleTabsFor(holder) {
  const tabs = [];
  for (const h of visibleHoldersFor(holder)) {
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
function windowObject(holder, populate) {
  const b = win ? win.getBounds() : { x: 0, y: 0, width: 0, height: 0 };
  const obj = {
    id: win ? win.id : 0,
    focused: true,
    top: b.y, left: b.x, width: b.width, height: b.height,
    type: 'normal', state: 'normal', incognito: false, alwaysOnTop: false,
  };
  if (populate) obj.tabs = visibleTabsFor(holder);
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
    if (method === 'open') { openExtensionPopup(holder, state.path); return null; }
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
    if (method === 'move') return group; // one host window; groups do not move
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
      const group = { id: groupId, title: '', color: 'grey', collapsed: false, windowId: win ? win.id : 0, ownerHolderId: holderId };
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
        // One host window holds every tab, so current/last-focused window
        // matches all visible tabs and its negation matches none.
        (q.currentWindow === undefined || q.currentWindow === true) &&
        (q.lastFocusedWindow === undefined || q.lastFocusedWindow === true) &&
        (q.windowId === undefined || q.windowId === -2 || q.windowId === t.windowId));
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
    if (method === 'getAllInWindow') return visibleTabsFor(holder);
    if (method === 'create') {
      const details = a[0] || {};
      const target = holder.isSupervisor ? (guests.get(activeGuestId) || holder) : holder;
      const prevFocused = focusedHolderId;
      const prevActive = target.activeWindowId;
      const winId = createWindow(target, { url: details.url || null });
      if (details.active === false) {
        if (prevActive && target.windows.has(prevActive)) target.activeWindowId = prevActive;
        focusedHolderId = prevFocused;
        relayout(); saveConfig(); sendState();
      } else {
        activateWindow(target, winId);
      }
      return tabObject(target, winId, target.windows.get(winId));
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
        if (l.holder.windows.size <= 1) l.entry.view.webContents.loadURL(START_URL);
        else closeWindow(l.holder.id, l.winId);
      }
      return null;
    }
    if (!loc) throw new Error(`No tab with id: ${tabId}`);
    const wc = loc.entry.view.webContents;
    if (method === 'update') {
      if (props.url) await wc.loadURL(props.url);
      if (typeof props.muted === 'boolean') wc.setAudioMuted(props.muted);
      if (props.active) activateWindow(loc.holder, loc.winId);
      return tabObject(loc.holder, loc.winId, loc.entry);
    }
    if (method === 'reload') { wc.reload(); return null; }
    if (method === 'goBack') { if (wc.navigationHistory?.canGoBack()) wc.navigationHistory.goBack(); return null; }
    if (method === 'goForward') { if (wc.navigationHistory?.canGoForward()) wc.navigationHistory.goForward(); return null; }
    if (method === 'duplicate') {
      const winId = createWindow(loc.holder, { url: wc.getURL() || null });
      activateWindow(loc.holder, winId);
      return tabObject(loc.holder, winId, loc.holder.windows.get(winId));
    }
  }
  if (api === 'windows') {
    const populate = !!(a[0] && typeof a[0] === 'object' && a[0].populate) ||
      !!(a[1] && typeof a[1] === 'object' && a[1].populate);
    if (method === 'getCurrent' || method === 'getLastFocused' || method === 'get') {
      return windowObject(holder, populate);
    }
    if (method === 'getAll') return [windowObject(holder, populate)];
    if (method === 'create') {
      const details = a[0] || {};
      const url = Array.isArray(details.url) ? details.url[0] : details.url;
      if (holder.isSupervisor) {
        const id = await createGuest(null, true, url || null);
        const guest = guests.get(id);
        if (guest?.activeWindowId) activateWindow(guest, guest.activeWindowId);
      } else {
        const winId = createWindow(holder, { url: url || null });
        activateWindow(holder, winId);
      }
      return windowObject(holder, true);
    }
    if (method === 'update') {
      if (propsFocused(a)) { const f = focusedHolder(); if (f?.activeWindowId) activateWindow(f, f.activeWindowId); }
      return windowObject(holder, populate);
    }
    if (method === 'remove') return null; // one host window only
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
      // chrome.tabs.create: a VB extension opens a window in its own VB.
      // The supervisor extension opens a window in the active VB (the work
      // area), like a new tab in the browser it supervises.
      createTab: async (details) => {
        const target = holder.isSupervisor
          ? (guests.get(activeGuestId) || holder)
          : holder;
        const prevFocused = focusedHolderId;
        const prevActive = target.activeWindowId;
        const winId = createWindow(target, { url: details.url || null });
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
          tab.loadURL(START_URL);
          queueMicrotask(() => registerTab(loc.holder, loc.entry));
          return;
        }
        closeWindow(loc.holder.id, loc.winId);
      },
      // chrome.windows.create: supervisor -> a new VB; VB -> a new window.
      createWindow: async (details) => {
        const url = Array.isArray(details.url) ? details.url[0] : details.url;
        if (holder.isSupervisor) {
          const id = await createGuest(null, true, url || null);
          const guest = guests.get(id);
          if (guest?.activeWindowId) activateWindow(guest, guest.activeWindowId);
        } else {
          const winId = createWindow(holder, { url: url || null });
          activateWindow(holder, winId);
        }
        return win;
      },
      // One host window only; chrome.windows.remove is a no-op here.
      removeWindow: async () => {},
      assignTabDetails: (details, tab) => {
        const loc = findWindowByWebContents(tab);
        if (loc) {
          details.groupId = tabGroupOverrides.has(tab.id)
            ? tabGroupOverrides.get(tab.id)
            : holderGroupId(loc.holder);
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
  for (const v of [extensionPopup.view, extensionPopup.header, extensionPopup.divider]) {
    if (!v) continue;
    win.contentView.removeChildView(v);
    v.webContents.close();
  }
  extensionPopup = null;
  relayout();
  emitExtensionEvent(holderId, 'sidePanel', 'onClosed', [{ windowId: win ? win.id : 0 }]);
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
  extensionPopup = { view, header, divider: panelDivider, holderId: holder.id };
  win.contentView.addChildView(view);
  win.contentView.addChildView(header);
  win.contentView.addChildView(panelDivider);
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
  view.webContents.setWindowOpenHandler(({ url: openUrl }) => {
    const winId = createWindow(holder, { url: openUrl });
    activateWindow(holder, winId);
    return { action: 'deny' };
  });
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
      const winId = createWindow(holder, { url: navUrl });
      activateWindow(holder, winId);
    }
  });
  view.webContents.loadURL(url);
  relayout(); sendState();
  view.webContents.focus();
  emitExtensionEvent(holder.id, 'sidePanel', 'onOpened', [{ windowId: win ? win.id : 0 }]);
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
  };
}

function createWindow(holder, saved) {
  const number = saved?.id ? Number(saved.id.replace('win-', '')) : holder.nextWindowNumber++;
  const winId = saved?.id || `win-${number}`;
  if (holder.windows.has(winId)) return winId;
  holder.nextWindowNumber = Math.max(holder.nextWindowNumber, number + 1);
  const view = new WebContentsView({ webPreferences: {
    session: session.fromPartition(holder.partition),
    contextIsolation: true, nodeIntegration: false, sandbox: true,
  }});
  const entry = { view, lastUrl: saved?.url || null };
  holder.windows.set(winId, entry);
  win.contentView.addChildView(view);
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
  ['page-title-updated', 'did-navigate-in-page', 'did-finish-load']
    .forEach(ev => wc.on(ev, notify));
  wc.on('page-favicon-updated', (_e, favicons) => { entry.favIconUrl = favicons?.[0] || ''; });
  wc.on('did-navigate', (_e, url) => {
    if (url && !url.startsWith('chrome-extension://')) { entry.lastUrl = url; saveConfig(); }
    sendState();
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
  // window.open / target=_blank opens a new window inside the same holder,
  // sharing its session instead of escaping to another session. This applies
  // to the supervisor too: it is a browser, not a single page.
  wc.setWindowOpenHandler(({ url }) => {
    const newId = createWindow(holder, { url });
    activateWindow(holder, newId);
    return { action: 'deny' };
  });
  registerTab(holder, entry);
  if (!holder.activeWindowId) holder.activeWindowId = winId;
  relayout(); saveConfig(); sendState();
  wc.loadURL(entry.lastUrl || START_URL);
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
    holder.windows.get(holder.activeWindowId)?.view.webContents.reload();
    return true;
  }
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
        const id = createWindow(holder, { url: params.linkURL });
        activateWindow(holder, id, { keepLayout: layout !== 'single' });
      } },
      { label: 'Copy link address', click: () => clipboard.writeText(params.linkURL) },
      { type: 'separator' },
    );
  }
  if (params.selectionText) {
    template.push({ label: 'Copy', role: 'copy' }, { type: 'separator' });
  }
  if (params.isEditable) {
    template.push({ label: 'Cut', role: 'cut' }, { label: 'Copy', role: 'copy' },
      { label: 'Paste', role: 'paste' }, { type: 'separator' });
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
        { id: wc.id, url: wc.getURL(), title: wc.getTitle(), windowId: win ? win.id : 0,
          groupId: holderGroupId(holder), active: true },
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
  holder.activeWindowId = winId;
  focusedHolderId = holder.id;
  if (holder.isSupervisor) {
    supervisorVisible = true;
  } else {
    activeGuestId = holder.id;
    if (!keepLayout) layout = 'single';
  }
  relayout(); saveConfig(); sendState();
  if (changed) notifyTabActivated(holder, holder.windows.get(winId));
}

function closeWindow(holderId, winId) {
  const holder = holderById(holderId);
  if (!holder || !holder.windows.has(winId)) return;
  if (holder.windows.size <= 1) return; // a holder always keeps one window
  const entry = holder.windows.get(winId);
  closingWebContents.add(entry.view.webContents);
  unregisterTab(entry);
  win.contentView.removeChildView(entry.view);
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
  return id;
}

function closeGuest(id) {
  const guest = guests.get(id);
  if (!guest) return;
  if (extensionPopup?.holderId === id) closeExtensionPopup();
  for (const entry of guest.windows.values()) {
    closingWebContents.add(entry.view.webContents);
    unregisterTab(entry);
    win.contentView.removeChildView(entry.view);
    entry.view.webContents.close();
  }
  guests.delete(id);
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
  ordered.push(...guests.values());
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
  if (!left) return false;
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
  relayout(); saveConfig(); sendState();
  return true;
}
function exitSplit() {
  layout = 'single';
  relayout(); saveConfig(); sendState();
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
    if (!paneEntry(splitPanes[i]) || dup) {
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

function relayout() {
  if (!win || !toolbar) return;
  validateSplit();
  const { width, height } = win.getContentBounds();
  const top = toolbarHeight();
  toolbar.setBounds({ x: 0, y: 0, width, height: top });
  const panelW = extensionPopup
    ? Math.min(Math.max(extensionPanelWidth, 300), Math.max(300, width - 520)) : 0;
  const contentW = width - panelW;
  const maxSupW = Math.max(SUPERVISOR_WIDTH_MIN, contentW - 360);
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
  const list = [...guests.entries()];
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
  if (extensionPopup) {
    const x = width - panelW;
    extensionPopup.header.setBounds({ x, y: top, width: panelW, height: 36 });
    extensionPopup.view.setBounds({ x, y: top + 36, width: panelW, height: height - top - 36 });
    extensionPopup.divider.setBounds({ x: x - 3, y: top, width: 6, height: height - top });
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
    windows: [...h.windows.entries()].map(([winId, w]) => ({
      id: winId,
      title: w.view.webContents.getTitle() || winId,
      url: w.view.webContents.getURL(),
      ...navState(w.view.webContents),
    })),
  };
}

function sendState() {
  if (!toolbar || toolbar.webContents.isDestroyed()) return;
  toolbar.webContents.send('state', {
    layout, splitPanes, splitRatio, splitFocusIndex,
    activeGuestId, focusedHolderId, extensionPath, diagnosticPath,
    supervisorVisible, toolbarExpanded, supervisorWidth,
    notice: notice && Date.now() - notice.at < 12000 ? notice.text : null,
    extensionPopupHolderId: extensionPopup?.holderId || null,
    supervisor: supervisor ? holderState(supervisor) : null,
    candidates: candidates.map(c => ({
      name: c.name, version: c.version, browser: c.browser, profile: c.profile, path: c.path,
    })),
    guests: [...guests.values()].map(holderState),
  });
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
app.whenReady().then(() => {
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
    startupComplete = true;
    const focused = focusedHolder();
    if (focused?.activeWindowId) {
      activateWindow(focused, focused.activeWindowId);
      focused.windows.get(focused.activeWindowId)?.view.webContents.focus();
    }
    relayout(); saveConfig(); sendState();
  });
  win.on('resize', relayout);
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
  ipcMain.on('add-window', () => {
    const holder = focusedHolder();
    if (!holder) return;
    const winId = createWindow(holder);
    activateWindow(holder, winId, { keepLayout: layout !== 'single' });
    holder.windows.get(winId)?.view.webContents.focus();
  });
  ipcMain.on('close-window', (_e, winId) => closeWindow(focusedHolderId, winId));
  ipcMain.on('select-window', (_e, winId) => {
    const holder = focusedHolder();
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
  ipcMain.on('toggle-layout', () => {
    layout = layout === 'single' ? 'grid' : 'single';
    relayout(); saveConfig(); sendState();
  });
  ipcMain.on('toggle-split', () => {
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
  ipcMain.on('navigate', (_e, input) => {
    const url = normalizeUrl(input);
    if (url) focusedWindowContents()?.loadURL(url);
  });
  ipcMain.on('nav-action', (_e, action) => {
    const wc = focusedWindowContents(); if (!wc) return;
    const history = wc.navigationHistory;
    if (action === 'back') history?.goBack();
    if (action === 'forward') history?.goForward();
    if (action === 'reload') wc.reload();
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
  ipcMain.on('toggle-extension-popup', () => {
    const holder = focusedHolder();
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
app.on('window-all-closed', () => app.quit());
