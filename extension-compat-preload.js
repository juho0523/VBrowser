// Compatibility preload for Chrome extension APIs that Electron and
// electron-chrome-extensions do not provide (sidePanel, tabGroups,
// debugger, tabs.group/ungroup, and fallbacks for contextMenus/alarms/
// webNavigation/notifications when the API layer did not inject).
//
// The host registers a generated copy of this file per holder session,
// with __VBROWSER_HOLDER_ID__ replaced by that holder's id, as both a
// frame and a service-worker preload. It only touches extension contexts
// (chrome-extension:// pages and extension service workers), never web
// pages. Calls are forwarded to the host over IPC; the host enforces the
// permission model (a VB reaches only its own windows, the supervisor
// reaches every window).
(function () {
  const holderId = '__VBROWSER_HOLDER_ID__';
  let ipcRenderer = null;
  let contextBridge = null;
  try {
    ({ ipcRenderer, contextBridge } = require('electron'));
  } catch { return; }
  if (!ipcRenderer || !contextBridge) return;

  const isServiceWorker = typeof process !== 'undefined' && process.type === 'service-worker';
  const isExtensionPage = typeof location !== 'undefined' &&
    location.href.startsWith('chrome-extension://');
  if (!isServiceWorker && !isExtensionPage) return;

  const listeners = new Map(); // "api.event" -> Set<callback>
  function dispatch(api, event, args) {
    const set = listeners.get(api + '.' + event);
    if (!set) return;
    for (const cb of [...set]) {
      try { cb(...args); } catch { /* extension listener error */ }
    }
  }
  ipcRenderer.on('vbrowser-extension-event', (_e, payload) => {
    if (!payload || payload.holderId !== holderId) return;
    dispatch(payload.api, payload.event, payload.args || []);
  });
  // The host registers its handlers at startup, but a restored service
  // worker can still race it; subscribe a few times (idempotent host-side)
  // and retry invokes that fail with "No handler registered".
  const subscribe = () => {
    try { ipcRenderer.send('vbrowser-extension-subscribe', { holderId }); } catch { /* ignore */ }
  };
  subscribe();
  // The service-worker preload realm has no timers (setTimeout is
  // undefined there; referencing it killed this preload on Windows and
  // the shims never installed). Only schedule retries where timers exist.
  const hasTimer = typeof setTimeout === 'function';
  if (hasTimer) {
    for (const delay of [500, 1500, 3000]) setTimeout(subscribe, delay);
  }

  async function invokeWithRetry(payload) {
    let lastError = null;
    for (const delay of [0, 250, 750, 1500, 3000]) {
      if (delay && hasTimer) await new Promise((resolve) => setTimeout(resolve, delay));
      try {
        return await ipcRenderer.invoke('vbrowser-extension-api', payload);
      } catch (error) {
        lastError = error;
        if (!/No handler registered/.test(String(error && error.message || error))) throw error;
      }
    }
    throw lastError;
  }

  const bridge = {
    holderId,
    invoke: (extensionId, api, method, args) =>
      invokeWithRetry({ holderId, extensionId, api, method, args }),
    addListener: (api, event, cb) => {
      const key = api + '.' + event;
      if (!listeners.has(key)) listeners.set(key, new Set());
      listeners.get(key).add(cb);
    },
    removeListener: (api, event, cb) => {
      listeners.get(api + '.' + event)?.delete(cb);
    },
    hasListener: (api, event, cb) => !!listeners.get(api + '.' + event)?.has(cb),
  };
  try {
    contextBridge.exposeInMainWorld('__vbrowserExtensionBridge', bridge);
  } catch { /* already exposed */ }

  function mainWorldScript() {
    const bridge = globalThis.__vbrowserExtensionBridge;
    if (!bridge || typeof chrome === 'undefined') return;
    const extId = () => {
      try { return chrome.runtime.id; } catch { return null; }
    };
    // Chrome APIs accept an optional callback and also return a promise.
    function call(api, method, args) {
      const argv = [...args];
      const callback = typeof argv[argv.length - 1] === 'function' ? argv.pop() : null;
      const promise = bridge.invoke(extId(), api, method, argv);
      if (callback) {
        promise.then(
          (result) => { try { chrome.runtime.lastError = undefined; } catch {} callback(result); },
          (error) => {
            try { chrome.runtime.lastError = { message: String(error && error.message || error) }; } catch {}
            callback(undefined);
          },
        );
        return undefined;
      }
      return promise;
    }
    function event(api, name) {
      return {
        addListener: (cb) => bridge.addListener(api, name, cb),
        removeListener: (cb) => bridge.removeListener(api, name, cb),
        hasListener: (cb) => bridge.hasListener(api, name, cb),
        hasListeners: () => bridge.hasListener(api, name, null) || false,
      };
    }
    function define(name, value) {
      if (chrome[name]) return false;
      try {
        Object.defineProperty(chrome, name, { value, enumerable: true, configurable: true });
        return true;
      } catch {
        try { chrome[name] = value; return !!chrome[name]; } catch { return false; }
      }
    }

    define('sidePanel', {
      setPanelBehavior: (...a) => call('sidePanel', 'setPanelBehavior', a),
      getPanelBehavior: (...a) => call('sidePanel', 'getPanelBehavior', a),
      setOptions: (...a) => call('sidePanel', 'setOptions', a),
      getOptions: (...a) => call('sidePanel', 'getOptions', a),
      open: (...a) => call('sidePanel', 'open', a),
      close: (...a) => call('sidePanel', 'close', a),
      onOpened: event('sidePanel', 'onOpened'),
      onClosed: event('sidePanel', 'onClosed'),
    });

    define('tabGroups', {
      TAB_GROUP_ID_NONE: -1,
      query: (...a) => call('tabGroups', 'query', a),
      get: (...a) => call('tabGroups', 'get', a),
      update: (...a) => call('tabGroups', 'update', a),
      move: (...a) => call('tabGroups', 'move', a),
      onCreated: event('tabGroups', 'onCreated'),
      onUpdated: event('tabGroups', 'onUpdated'),
      onRemoved: event('tabGroups', 'onRemoved'),
      onMoved: event('tabGroups', 'onMoved'),
    });

    define('debugger', {
      attach: (...a) => call('debugger', 'attach', a),
      detach: (...a) => call('debugger', 'detach', a),
      sendCommand: (...a) => call('debugger', 'sendCommand', a),
      getTargets: (...a) => call('debugger', 'getTargets', a),
      onEvent: event('debugger', 'onEvent'),
      onDetach: event('debugger', 'onDetach'),
    });

    // tabs.group / ungroup are missing from both Electron and the API layer.
    if (chrome.tabs && !chrome.tabs.group) {
      try {
        chrome.tabs.group = (...a) => call('tabs', 'group', a);
        chrome.tabs.ungroup = (...a) => call('tabs', 'ungroup', a);
      } catch { /* frozen tabs object; grouping stays unavailable */ }
    }

    // Fallbacks used only when the API layer did not inject these.
    define('contextMenus', {
      create: (...a) => call('contextMenus', 'create', a),
      update: (...a) => call('contextMenus', 'update', a),
      remove: (...a) => call('contextMenus', 'remove', a),
      removeAll: (...a) => call('contextMenus', 'removeAll', a),
      onClicked: event('contextMenus', 'onClicked'),
    });
    define('alarms', {
      create: (...a) => call('alarms', 'create', a),
      get: (...a) => call('alarms', 'get', a),
      getAll: (...a) => call('alarms', 'getAll', a),
      clear: (...a) => call('alarms', 'clear', a),
      clearAll: (...a) => call('alarms', 'clearAll', a),
      onAlarm: event('alarms', 'onAlarm'),
    });
    define('webNavigation', {
      getFrame: (...a) => call('webNavigation', 'getFrame', a),
      getAllFrames: (...a) => call('webNavigation', 'getAllFrames', a),
      onBeforeNavigate: event('webNavigation', 'onBeforeNavigate'),
      onCommitted: event('webNavigation', 'onCommitted'),
      onDOMContentLoaded: event('webNavigation', 'onDOMContentLoaded'),
      onCompleted: event('webNavigation', 'onCompleted'),
      onErrorOccurred: event('webNavigation', 'onErrorOccurred'),
      onCreatedNavigationTarget: event('webNavigation', 'onCreatedNavigationTarget'),
      onReferenceFragmentUpdated: event('webNavigation', 'onReferenceFragmentUpdated'),
      onTabReplaced: event('webNavigation', 'onTabReplaced'),
      onHistoryStateUpdated: event('webNavigation', 'onHistoryStateUpdated'),
    });
    define('notifications', {
      create: (...a) => call('notifications', 'create', a),
      update: (...a) => call('notifications', 'update', a),
      clear: (...a) => call('notifications', 'clear', a),
      getAll: (...a) => call('notifications', 'getAll', a),
      getPermissionLevel: (...a) => call('notifications', 'getPermissionLevel', a),
      onClicked: event('notifications', 'onClicked'),
      onClosed: event('notifications', 'onClosed'),
      onButtonClicked: event('notifications', 'onButtonClicked'),
    });
  }

  try {
    if (typeof process !== 'undefined' && !process.contextIsolated) {
      mainWorldScript();
    } else if (contextBridge.executeInMainWorld) {
      contextBridge.executeInMainWorld({ func: mainWorldScript });
    }
  } catch { /* shim is best-effort; native APIs still work */ }
})();
