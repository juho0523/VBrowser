// VBrowser Electron prototype v0.4: host shell + supervisor panel + guest
// browsers (VBs). A VB is a group: it owns one persistent session partition
// and can hold several windows (tab-like WebContentsViews) that share that
// session. The supervisor panel on the left has its own partition
// (persist:supervisor) and is always available to coordinate the whole
// flow. The chosen extension is loaded into the supervisor session and into
// every VB session separately, so each side runs its own copy.
// v0.3 features kept: auto-detection of extensions installed in
// Chrome/Edge/Brave, per-session loading, opening the extension UI page
// (Electron has no extension toolbar button), diagnostic report.
const { app, BrowserWindow, WebContentsView, ipcMain, session, dialog } = require('electron');
const fs = require('fs');
const os = require('os');
const path = require('path');

const TOOLBAR_HEIGHT = 196;
const SUPERVISOR_WIDTH = 380;
const START_URL = 'https://muse.ai';
let win = null, toolbar = null, activeGuestId = null, layout = 'single';
let nextGuestNumber = 1, extensionPath = null, extensionManifest = null;
let candidates = [];        // extensions found in installed browsers
let diagnosticPath = null;  // last report written, shown in the status line
const guests = new Map();   // id -> VB group (see createGuest)
let supervisor = null;      // { view, partition, extensionStatus, extensionId, lastUrl }
let supervisorVisible = true;

const configPath = () => path.join(app.getPath('userData'), 'vbrowser-config.json');
function loadConfig() {
  try {
    const c = JSON.parse(fs.readFileSync(configPath(), 'utf8'));
    extensionPath = c.extensionPath || null;
    nextGuestNumber = c.nextGuestNumber || 1;
    if (typeof c.supervisorVisible === 'boolean') supervisorVisible = c.supervisorVisible;
    return c;
  } catch { return {}; }
}
function saveConfig() {
  try {
    fs.mkdirSync(path.dirname(configPath()), { recursive: true });
    fs.writeFileSync(configPath(), JSON.stringify({
      extensionPath, nextGuestNumber, supervisorVisible, activeGuestId,
      supervisorUrl: supervisor?.lastUrl || null,
      guests: [...guests.entries()].map(([id, g]) => ({
        id, name: g.name,
        activeWindowId: g.activeWindowId,
        nextWindowNumber: g.nextWindowNumber,
        windows: [...g.windows.entries()].map(([winId, w]) => ({ id: winId, url: w.lastUrl || null })),
      })),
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
    (/claude/i.test(b.name) - /claude/i.test(a.name)) || a.name.localeCompare(b.name));
  candidates = found;
  return found;
}

// ---------- extension loading ----------
// A "holder" is anything with its own session partition that should run its
// own copy of the extension: the supervisor panel or one VB group.
function readManifest(dir) {
  return dir ? readJson(path.join(dir, 'manifest.json')) : null;
}

async function loadExtensionIntoHolder(holder) {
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
  const holders = [...(supervisor ? [supervisor] : []), ...guests.values()];
  for (const holder of holders) {
    holder.extensionStatus = 'Loading extension…';
    await loadExtensionIntoHolder(holder);
    if (!reloadPages) continue;
    if (holder === supervisor) supervisor.view.webContents.reload();
    else for (const w of holder.windows.values()) w.view.webContents.reload();
  }
  sendState();
}

// Electron has no extension toolbar, so open the extension's own page
// (popup / side panel / options) directly. In a VB it opens as a new
// window of that VB; in the supervisor it loads inside the panel.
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

function openExtensionUiInActiveGuest() {
  const guest = guests.get(activeGuestId);
  if (!guest) return;
  const url = extensionUiUrl(guest);
  if (url) createWindow(guest, { url });
}

function openExtensionUiInSupervisor() {
  if (!supervisor) return;
  const url = extensionUiUrl(supervisor);
  if (!url) return;
  supervisorVisible = true;
  supervisor.view.webContents.loadURL(url);
  relayout(); saveConfig(); sendState();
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
  if (supervisor) {
    lines.push(`[Supervisor panel] partition=${supervisor.partition} visible=${supervisorVisible}`);
    lines.push(`  Status: ${supervisor.extensionStatus}`);
    lines.push(`  Current URL: ${supervisor.view.webContents.getURL()}`);
    lines.push(`  Extensions loaded in session: ${loadedExtensionsOf(supervisor).map(e => `${e.name} ${e.version} (${e.id})`).join('; ') || '(none)'}`);
    lines.push('');
  }
  for (const [id, g] of guests) {
    lines.push(`[${g.name}] id=${id} partition=${g.partition} windows=${g.windows.size}`);
    lines.push(`  Status: ${g.extensionStatus}`);
    lines.push(`  Extensions loaded in session: ${loadedExtensionsOf(g).map(e => `${e.name} ${e.version} (${e.id})`).join('; ') || '(none)'}`);
    for (const [winId, w] of g.windows) {
      const mark = winId === g.activeWindowId ? ' (active)' : '';
      lines.push(`  - ${winId}${mark}: ${w.view.webContents.getTitle() || '(no title)'} · ${w.view.webContents.getURL()}`);
    }
  }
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

// ---------- supervisor panel ----------
async function createSupervisor(savedUrl) {
  const partition = 'persist:supervisor';
  const view = new WebContentsView({ webPreferences: {
    session: session.fromPartition(partition),
    contextIsolation: true, nodeIntegration: false, sandbox: true,
  }});
  supervisor = {
    view, partition,
    extensionStatus: 'Checking extension…', extensionId: null,
    lastUrl: savedUrl || null,
  };
  win.contentView.addChildView(view);
  const notify = () => sendState();
  ['page-title-updated', 'did-navigate-in-page', 'did-finish-load']
    .forEach(ev => view.webContents.on(ev, notify));
  view.webContents.on('did-navigate', (_e, url) => {
    if (url && !url.startsWith('chrome-extension://')) { supervisor.lastUrl = url; saveConfig(); }
    sendState();
  });
  // Links from the supervisor stay in the supervisor panel.
  view.webContents.setWindowOpenHandler(({ url }) => { view.webContents.loadURL(url); return { action: 'deny' }; });
  relayout(); sendState();
  await loadExtensionIntoHolder(supervisor);
  view.webContents.loadURL(supervisor.lastUrl || START_URL);
}

// ---------- VB groups and their windows ----------
// guest = { name, partition, extensionStatus, extensionId,
//           windows: Map<winId, { view, lastUrl }>, activeWindowId,
//           nextWindowNumber }
function createWindow(guest, saved) {
  const number = saved?.id ? Number(saved.id.replace('win-', '')) : guest.nextWindowNumber++;
  const winId = saved?.id || `win-${number}`;
  if (guest.windows.has(winId)) return winId;
  guest.nextWindowNumber = Math.max(guest.nextWindowNumber, number + 1);
  const view = new WebContentsView({ webPreferences: {
    session: session.fromPartition(guest.partition),
    contextIsolation: true, nodeIntegration: false, sandbox: true,
  }});
  const entry = { view, lastUrl: saved?.url || null };
  guest.windows.set(winId, entry);
  win.contentView.addChildView(view);
  const notify = () => sendState();
  ['page-title-updated', 'did-navigate-in-page', 'did-finish-load']
    .forEach(ev => view.webContents.on(ev, notify));
  view.webContents.on('did-navigate', (_e, url) => {
    if (url && !url.startsWith('chrome-extension://')) { entry.lastUrl = url; saveConfig(); }
    sendState();
  });
  // window.open / target=_blank opens a new window inside the same VB,
  // sharing the VB session instead of escaping to another session.
  view.webContents.setWindowOpenHandler(({ url }) => {
    createWindow(guest, { url });
    return { action: 'deny' };
  });
  guest.activeWindowId = winId;
  relayout(); saveConfig(); sendState();
  view.webContents.loadURL(entry.lastUrl || START_URL);
  return winId;
}

function closeWindow(guestId, winId) {
  const guest = guests.get(guestId);
  if (!guest || !guest.windows.has(winId)) return;
  if (guest.windows.size <= 1) return; // a VB always keeps at least one window
  const entry = guest.windows.get(winId);
  win.contentView.removeChildView(entry.view);
  entry.view.webContents.close();
  guest.windows.delete(winId);
  if (guest.activeWindowId === winId) {
    guest.activeWindowId = guest.windows.keys().next().value ?? null;
  }
  relayout(); saveConfig(); sendState();
}

async function createGuest(saved, activate = true) {
  const number = saved ? Number(saved.id.replace('guest-', '')) : nextGuestNumber++;
  const id = saved?.id || `guest-${number}`;
  if (guests.has(id)) return id;
  nextGuestNumber = Math.max(nextGuestNumber, number + 1);
  const guest = {
    name: saved?.name || `VB ${number}`,
    partition: `persist:${id}`,
    extensionStatus: 'Checking extension…', extensionId: null,
    windows: new Map(), activeWindowId: null,
    nextWindowNumber: saved?.nextWindowNumber || 1,
  };
  guests.set(id, guest);
  if (activate || !activeGuestId) activeGuestId = id;
  relayout(); saveConfig(); sendState();
  await loadExtensionIntoHolder(guest);
  // v0.4 config has windows[]; v0.3 config has a single guests[].url.
  const savedWindows = Array.isArray(saved?.windows) && saved.windows.length
    ? saved.windows
    : [{ url: saved?.url || null }];
  for (const w of savedWindows) createWindow(guest, w);
  if (saved?.activeWindowId && guest.windows.has(saved.activeWindowId)) {
    guest.activeWindowId = saved.activeWindowId;
  }
  relayout(); saveConfig(); sendState();
  return id;
}

function closeGuest(id) {
  const guest = guests.get(id);
  if (!guest) return;
  for (const entry of guest.windows.values()) {
    win.contentView.removeChildView(entry.view);
    entry.view.webContents.close();
  }
  guests.delete(id);
  if (activeGuestId === id) activeGuestId = guests.keys().next().value ?? null;
  relayout(); saveConfig(); sendState();
}

// ---------- layout / state ----------
function relayout() {
  if (!win || !toolbar) return;
  const { width, height } = win.getContentBounds();
  toolbar.setBounds({ x: 0, y: 0, width, height: TOOLBAR_HEIGHT });
  const supW = supervisor && supervisorVisible ? SUPERVISOR_WIDTH : 0;
  if (supervisor) {
    supervisor.view.setVisible(supervisorVisible);
    if (supervisorVisible) {
      supervisor.view.setBounds({ x: 0, y: TOOLBAR_HEIGHT, width: supW, height: height - TOOLBAR_HEIGHT });
    }
  }
  const area = { x: supW, y: TOOLBAR_HEIGHT, width: width - supW, height: height - TOOLBAR_HEIGHT };
  const list = [...guests.entries()];
  // Only each VB's active window is ever shown; other windows stay hidden.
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
}

function navState(wc) {
  const history = wc.navigationHistory;
  return {
    canGoBack: history ? history.canGoBack() : wc.canGoBack(),
    canGoForward: history ? history.canGoForward() : wc.canGoForward(),
  };
}

function sendState() {
  if (!toolbar) return;
  toolbar.webContents.send('state', {
    layout, activeGuestId, extensionPath, diagnosticPath, supervisorVisible,
    supervisor: supervisor ? {
      partition: supervisor.partition,
      extensionStatus: supervisor.extensionStatus,
      title: supervisor.view.webContents.getTitle() || 'Supervisor',
      url: supervisor.view.webContents.getURL(),
    } : null,
    candidates: candidates.map(c => ({
      name: c.name, version: c.version, browser: c.browser, profile: c.profile, path: c.path,
    })),
    guests: [...guests.entries()].map(([id, g]) => ({
      id, name: g.name, partition: g.partition, extensionStatus: g.extensionStatus,
      activeWindowId: g.activeWindowId,
      windows: [...g.windows.entries()].map(([winId, w]) => ({
        id: winId,
        title: w.view.webContents.getTitle() || winId,
        url: w.view.webContents.getURL(),
        ...navState(w.view.webContents),
      })),
    })),
  });
}

function activeWindowContents() {
  const guest = guests.get(activeGuestId);
  return guest?.windows.get(guest.activeWindowId)?.view.webContents ?? null;
}
function normalizeUrl(input) {
  const text = input.trim();
  if (!text) return null;
  if (/^(https?|chrome-extension):\/\//i.test(text)) return text;
  if (/^[\w-]+(\.[\w-]+)+(\/\S*)?$/.test(text)) return `https://${text}`;
  return `https://www.google.com/search?q=${encodeURIComponent(text)}`;
}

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
    await createSupervisor(config.supervisorUrl || null);
    if (savedGuests.length) {
      for (const s of savedGuests) await createGuest(s, false);
      if (config.activeGuestId && guests.has(config.activeGuestId)) {
        activeGuestId = config.activeGuestId;
      } else if (!activeGuestId) {
        activeGuestId = guests.keys().next().value ?? null;
      }
    } else { await createGuest(); await createGuest(); }
    relayout(); saveConfig(); sendState();
  });
  win.on('resize', relayout);
  ipcMain.on('add-guest', () => createGuest());
  ipcMain.on('close-guest', (_e, id) => closeGuest(id));
  ipcMain.on('select-guest', (_e, id) => {
    if (!guests.has(id)) return;
    activeGuestId = id; layout = 'single'; relayout(); saveConfig(); sendState();
  });
  ipcMain.on('add-window', () => {
    const guest = guests.get(activeGuestId);
    if (guest) createWindow(guest);
  });
  ipcMain.on('close-window', (_e, winId) => closeWindow(activeGuestId, winId));
  ipcMain.on('select-window', (_e, winId) => {
    const guest = guests.get(activeGuestId);
    if (!guest || !guest.windows.has(winId)) return;
    guest.activeWindowId = winId; layout = 'single';
    relayout(); saveConfig(); sendState();
  });
  ipcMain.on('toggle-supervisor', () => {
    supervisorVisible = !supervisorVisible;
    relayout(); saveConfig(); sendState();
  });
  ipcMain.on('toggle-layout', () => { layout = layout === 'single' ? 'grid' : 'single'; relayout(); sendState(); });
  ipcMain.on('navigate', (_e, input) => { const url = normalizeUrl(input); if (url) activeWindowContents()?.loadURL(url); });
  ipcMain.on('nav-action', (_e, action) => {
    const wc = activeWindowContents(); if (!wc) return;
    const history = wc.navigationHistory;
    if (action === 'back') (history ? history.goBack() : wc.canGoBack() && wc.goBack());
    if (action === 'forward') (history ? history.goForward() : wc.canGoForward() && wc.goForward());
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
  ipcMain.on('open-extension-ui', () => openExtensionUiInActiveGuest());
  ipcMain.on('open-supervisor-extension-ui', () => openExtensionUiInSupervisor());
  ipcMain.on('write-diagnostic', () => { try { writeDiagnosticReport(); } catch { /* status stays */ } });
});
app.on('window-all-closed', () => app.quit());
