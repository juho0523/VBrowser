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
const { app, BrowserWindow, WebContentsView, ipcMain, session, dialog } = require('electron');
const fs = require('fs');
const os = require('os');
const path = require('path');

let ElectronChromeExtensions = null;
try {
  ({ ElectronChromeExtensions } = require('electron-chrome-extensions'));
} catch { /* extension API layer unavailable; app still runs without it */ }

const TOOLBAR_HEIGHT = 108;          // compact: 3 rows
const TOOLBAR_HEIGHT_EXPANDED = 144; // + extension picker row
const SUPERVISOR_WIDTH = 380;
const START_URL = 'https://muse.ai';
let win = null, toolbar = null, activeGuestId = null, layout = 'single';
let focusedHolderId = 'supervisor';
let toolbarExpanded = false;
let nextGuestNumber = 1, extensionPath = null, extensionManifest = null;
let candidates = [];        // extensions found in installed browsers
let diagnosticPath = null;  // last report written, shown in the status line
const guests = new Map();   // id -> VB holder
let supervisor = null;      // holder with id 'supervisor'
let supervisorVisible = true;
let extensionPopup = null;  // { view, holderId }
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
    fs.writeFileSync(configPath(), JSON.stringify({
      extensionPath, nextGuestNumber, supervisorVisible, toolbarExpanded,
      activeGuestId, focusedHolderId,
      supervisor: supervisor ? serializeHolder(supervisor) : null,
      guests: [...guests.values()].map(serializeHolder),
    }, null, 2));
  } catch { /* config is best-effort */ }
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
      if (profile.name !== 'Default' && !/^Profile /.test(profile.name)) continue;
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
        });
      }
    }
  }
  // Muse first, then alphabetical: the experiment target should be one click.
  found.sort((a, b) =>
    (/muse/i.test(b.name) - /muse/i.test(a.name)) || a.name.localeCompare(b.name));
  candidates = found;
  return found;
}

// ---------- extension API layer (chrome.tabs etc.) ----------
function setupExtensionApi(holder) {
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
        const winId = createWindow(target, { url: details.url || null });
        if (details.active === false) {
          // Keep focus where it was; the new window exists in the background.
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
          const id = await createGuest();
          const guest = guests.get(id);
          if (url && guest) {
            const winId = createWindow(guest, { url });
            activateWindow(guest, winId);
          }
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
          details.groupId = loc.holder.isSupervisor
            ? 0
            : (Number(loc.holder.id.replace('guest-', '')) || -1);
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
  if (!extensionPath) { holder.extensionStatus = 'No extension selected'; holder.extensionId = null; sendState(); return; }
  try {
    const ses = session.fromPartition(holder.partition);
    const api = ses.extensions || ses;
    // Re-loading the same extension throws; drop the previous copy first.
    const existing = (api.getAllExtensions ? api.getAllExtensions() : [])
      .find(e => e.path === extensionPath);
    if (existing && api.removeExtension) api.removeExtension(existing.id);
    const loader = api.loadExtension && api.loadExtension.bind(api);
    if (!loader) throw new Error('Extension loading API unavailable');
    const ext = await loader(extensionPath, { allowFileAccess: true });
    holder.extensionId = ext.id;
    holder.extensionStatus = `Extension loaded: ${ext.name} (${ext.version})`;
  } catch (e) {
    holder.extensionId = null;
    holder.extensionStatus = `Extension failed: ${e.message}`;
  }
  sendState();
}

async function applyExtensionEverywhere(reloadPages) {
  extensionManifest = readManifest(extensionPath);
  saveConfig();
  for (const holder of allHolders()) {
    holder.extensionStatus = 'Loading extension…';
    await loadExtensionIntoHolder(holder);
    if (reloadPages) {
      for (const w of holder.windows.values()) w.view.webContents.reload();
    }
  }
  sendState();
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
  return `chrome-extension://${holder.extensionId}/${uiPath}`;
}

// Chrome-style extension popup: an overlay anchored to the focused pane,
// instead of replacing the page underneath.
function closeExtensionPopup() {
  if (!extensionPopup) return;
  win.contentView.removeChildView(extensionPopup.view);
  extensionPopup.view.webContents.close();
  extensionPopup = null;
  sendState();
}

function toggleExtensionPopup(holder) {
  if (extensionPopup && extensionPopup.holderId === holder.id) {
    closeExtensionPopup();
    return;
  }
  closeExtensionPopup();
  const url = extensionUiUrl(holder);
  if (!url) return;
  const view = new WebContentsView({ webPreferences: {
    session: session.fromPartition(holder.partition),
    contextIsolation: true, nodeIntegration: false, sandbox: true,
  }});
  extensionPopup = { view, holderId: holder.id };
  win.contentView.addChildView(view);
  view.webContents.on('before-input-event', (_e, input) => {
    if (input.type === 'keyDown' && input.key === 'Escape') closeExtensionPopup();
  });
  view.webContents.setWindowOpenHandler(({ url: openUrl }) => {
    const winId = createWindow(holder, { url: openUrl });
    activateWindow(holder, winId);
    closeExtensionPopup();
    return { action: 'deny' };
  });
  view.webContents.loadURL(url);
  relayout(); sendState();
  view.webContents.focus();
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
    for (const [winId, w] of holder.windows) {
      const mark = winId === holder.activeWindowId ? ' (active)' : '';
      lines.push(`  - ${winId}${mark}: ${w.view.webContents.getTitle() || '(no title)'} · ${w.view.webContents.getURL()}`);
    }
    lines.push('');
  }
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
    extensionStatus: 'Checking extension…', extensionId: null,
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
  const notify = () => sendState();
  ['page-title-updated', 'did-navigate-in-page', 'did-finish-load']
    .forEach(ev => wc.on(ev, notify));
  wc.on('did-navigate', (_e, url) => {
    if (url && !url.startsWith('chrome-extension://')) { entry.lastUrl = url; saveConfig(); }
    sendState();
  });
  // Clicking a pane focuses its holder, so the address bar and window row
  // follow. Mouse events only: page loads also emit focus events, and
  // those must not steal the focused holder.
  wc.on('before-mouse-event', (_e, mouse) => {
    if (!startupComplete || mouse.type !== 'mouseDown') return;
    if (holder.activeWindowId !== winId) return;
    if (focusedHolderId !== holder.id) {
      activateWindow(holder, winId, { keepLayout: layout === 'grid' });
    }
  });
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

function activateWindow(holder, winId, { keepLayout = false } = {}) {
  if (!holder || !holder.windows.has(winId)) return;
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

async function createGuest(saved, activate = true) {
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
  await restoreWindows(guest, saved, null);
  relayout(); saveConfig(); sendState();
  return id;
}

function closeGuest(id) {
  const guest = guests.get(id);
  if (!guest) return;
  for (const entry of guest.windows.values()) {
    closingWebContents.add(entry.view.webContents);
    unregisterTab(entry);
    win.contentView.removeChildView(entry.view);
    entry.view.webContents.close();
  }
  guests.delete(id);
  if (activeGuestId === id) activeGuestId = guests.keys().next().value ?? null;
  if (focusedHolderId === id) focusedHolderId = 'supervisor';
  relayout(); saveConfig(); sendState();
}

// ---------- layout / state ----------
function relayout() {
  if (!win || !toolbar) return;
  const { width, height } = win.getContentBounds();
  const top = toolbarHeight();
  toolbar.setBounds({ x: 0, y: 0, width, height: top });
  const supW = supervisor && supervisorVisible ? SUPERVISOR_WIDTH : 0;
  if (supervisor) {
    for (const [winId, w] of supervisor.windows) {
      const active = supervisorVisible && winId === supervisor.activeWindowId;
      w.view.setVisible(active);
      if (active) w.view.setBounds({ x: 0, y: top, width: supW, height: height - top });
    }
  }
  const area = { x: supW, y: top, width: width - supW, height: height - top };
  const list = [...guests.entries()];
  for (const [, g] of list) {
    for (const [winId, w] of g.windows) {
      if (winId !== g.activeWindowId) w.view.setVisible(false);
    }
  }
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
  if (extensionPopup) {
    const holder = holderById(extensionPopup.holderId);
    const popupW = Math.min(420, width - 16);
    const popupH = Math.min(640, height - top - 16);
    const x = holder?.isSupervisor ? 8 : Math.max(8, width - popupW - 8);
    extensionPopup.view.setBounds({ x, y: top + 8, width: popupW, height: popupH });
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
    layout, activeGuestId, focusedHolderId, extensionPath, diagnosticPath,
    supervisorVisible, toolbarExpanded,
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
  if (/^(https?|chrome-extension):\/\//i.test(text)) return text;
  if (/^[\w-]+(\.[\w-]+)+(\/\S*)?$/.test(text)) return `https://${text}`;
  return `https://www.google.com/search?q=${encodeURIComponent(text)}`;
}

// ---------- app ----------
app.whenReady().then(() => {
  const config = loadConfig();
  const savedGuests = Array.isArray(config.guests) ? config.guests : [];
  extensionManifest = readManifest(extensionPath);
  scanInstalledExtensions();
  win = new BrowserWindow({ width: 1600, height: 950, title: 'VBrowser' });
  toolbar = new WebContentsView({ webPreferences: {
    preload: path.join(__dirname, 'preload.js'), contextIsolation: true, nodeIntegration: false,
  }});
  win.contentView.addChildView(toolbar);
  toolbar.webContents.loadFile(path.join(__dirname, 'toolbar.html'));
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
  ipcMain.on('add-guest', async () => {
    const id = await createGuest();
    const guest = guests.get(id);
    if (guest?.activeWindowId) activateWindow(guest, guest.activeWindowId);
  });
  ipcMain.on('close-guest', (_e, id) => closeGuest(id));
  ipcMain.on('select-holder', (_e, id) => {
    const holder = holderById(id);
    if (holder?.activeWindowId) activateWindow(holder, holder.activeWindowId);
  });
  ipcMain.on('add-window', () => {
    const holder = focusedHolder();
    if (!holder) return;
    const winId = createWindow(holder);
    activateWindow(holder, winId);
  });
  ipcMain.on('close-window', (_e, winId) => closeWindow(focusedHolderId, winId));
  ipcMain.on('select-window', (_e, winId) => {
    const holder = focusedHolder();
    if (holder) activateWindow(holder, winId);
  });
  ipcMain.on('toggle-supervisor', () => {
    supervisorVisible = !supervisorVisible;
    if (!supervisorVisible && focusedHolderId === 'supervisor' && activeGuestId) {
      focusedHolderId = activeGuestId;
    }
    relayout(); saveConfig(); sendState();
  });
  ipcMain.on('toggle-layout', () => { layout = layout === 'single' ? 'grid' : 'single'; relayout(); sendState(); });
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
    extensionPath = result.filePaths[0];
    await applyExtensionEverywhere(true);
  });
  ipcMain.on('load-detected-extension', async (_e, extPath) => {
    // Only paths the scan itself produced are accepted from the renderer.
    if (!candidates.some(c => c.path === extPath)) return;
    extensionPath = extPath;
    await applyExtensionEverywhere(true);
  });
  ipcMain.on('rescan-extensions', () => { scanInstalledExtensions(); sendState(); });
  ipcMain.on('toggle-extension-popup', () => {
    const holder = focusedHolder();
    if (holder) toggleExtensionPopup(holder);
  });
  ipcMain.on('write-diagnostic', () => { try { writeDiagnosticReport(); } catch { /* status stays */ } });
});
app.on('window-all-closed', () => app.quit());
