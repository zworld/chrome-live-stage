// Chrome Live Stage MV3 Bridge — Zero-restart multi-profile, multi-tab parallel & lock-screen Native Messaging bridge for Orca (v0.4.1).
const DEFAULT_PORT = 19222;
const NATIVE_HOST_NAME = 'com.orca.chrome_live_stage';
const WS_KEEPALIVE_MS = 20_000;
const RECONNECT_BACKOFF_MS = [1000, 2000, 5000, 15000, 30000];
const NATIVE_RETRY_BACKOFF_MS = [5000, 10000, 20000, 30000];
const SESSION_KEY = 'orcaBridgeSessionV2';

let ws = null;
let nativePort = null;
let nativeWsReady = false;
let activeTransport = null; // 'native' | 'websocket' | null
let bridgePort = DEFAULT_PORT;
const attachedTabIds = new Set();
let lastAttachedTabId = null;
const expectedDetachTabs = new Set();
let connected = false;
let lastStatus = '正在连接 Orca…';
let extClientId = '';
let customProfileLabel = '';
let cachedProfile = { email: '', gaiaId: '' };
let focusedWindowId = null;
let lastFocusedAt = 0;
let lastActiveAt = 0;
let reconnectAttempt = 0;
let reconnectTimer = null;
let nativeRetryAttempt = 0;
let nativeRetryTimer = null;
let wsPingTimer = null;
const orcaGroupByKey = new Map();
const tabGroupKeyByTab = new Map();
const orcaOwnedGroupIds = new Set();
const groupedByOrcaTabs = new Set();
const tabDebuggerQueues = new Map();

function enqueueTabDebugger(tabIdNum, fn) {
  const key = typeof tabIdNum === 'number' && Number.isFinite(tabIdNum) ? tabIdNum : -1;
  const prev = tabDebuggerQueues.get(key) || Promise.resolve();
  const next = prev.then(fn, fn);
  const cleanup = next.then(
    () => {
      if (tabDebuggerQueues.get(key) === cleanup) tabDebuggerQueues.delete(key);
    },
    () => {
      if (tabDebuggerQueues.get(key) === cleanup) tabDebuggerQueues.delete(key);
    }
  );
  tabDebuggerQueues.set(key, cleanup);
  return next;
}

function makeClientId() {
  return `ext_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
}

let sessionRestored = false;
let sessionRestorePromise = null;

function persistSessionState() {
  if (!chrome.storage?.session) return;
  const doWrite = () => {
    try {
      chrome.storage.session
        .set({
          [SESSION_KEY]: {
            focusedWindowId,
            lastFocusedAt,
            lastActiveAt,
            lastAttachedTabId,
            attachedTabIds: [...attachedTabIds],
            groupedByOrcaTabs: [...groupedByOrcaTabs],
            orcaGroupByKey: [...orcaGroupByKey.entries()],
            tabGroupKeyByTab: [...tabGroupKeyByTab.entries()],
            orcaOwnedGroupIds: [...orcaOwnedGroupIds]
          }
        })
        .catch?.(() => {});
      chrome.storage.local
        .set({ orcaOwnedGroupIds: [...orcaOwnedGroupIds].slice(-40) })
        .catch?.(() => {});
    } catch {
      // ignore
    }
  };
  if (sessionRestored) {
    doWrite();
  } else if (sessionRestorePromise) {
    sessionRestorePromise.then(doWrite, doWrite);
  }
}

function restoreSessionState() {
  if (sessionRestorePromise) return sessionRestorePromise;
  sessionRestorePromise = (async () => {
    try {
      const [sessRes, locRes] = await Promise.all([
        chrome.storage?.session ? chrome.storage.session.get([SESSION_KEY]).catch(() => ({})) : Promise.resolve({}),
        chrome.storage?.local ? chrome.storage.local.get(['orcaOwnedGroupIds']).catch(() => ({})) : Promise.resolve({})
      ]);
      if (Array.isArray(locRes?.orcaOwnedGroupIds)) {
        for (const gid of locRes.orcaOwnedGroupIds) {
          if (typeof gid === 'number') orcaOwnedGroupIds.add(gid);
        }
      }
      const s = sessRes?.[SESSION_KEY];
      if (s && typeof s === 'object') {
        if (focusedWindowId === null && typeof s.focusedWindowId === 'number') focusedWindowId = s.focusedWindowId;
        if (typeof s.lastFocusedAt === 'number' && s.lastFocusedAt > lastFocusedAt) lastFocusedAt = s.lastFocusedAt;
        if (typeof s.lastActiveAt === 'number' && s.lastActiveAt > lastActiveAt) lastActiveAt = s.lastActiveAt;
        if (lastAttachedTabId === null && typeof s.lastAttachedTabId === 'number') lastAttachedTabId = s.lastAttachedTabId;
        if (Array.isArray(s.attachedTabIds)) {
          for (const id of s.attachedTabIds) {
            if (typeof id === 'number') attachedTabIds.add(id);
          }
        }
        if (Array.isArray(s.groupedByOrcaTabs)) {
          for (const id of s.groupedByOrcaTabs) {
            if (typeof id === 'number') groupedByOrcaTabs.add(id);
          }
        }
        if (Array.isArray(s.orcaGroupByKey)) {
          for (const pair of s.orcaGroupByKey) {
            if (Array.isArray(pair) && typeof pair[0] === 'string' && typeof pair[1] === 'number' && !orcaGroupByKey.has(pair[0])) {
              orcaGroupByKey.set(pair[0], pair[1]);
              orcaOwnedGroupIds.add(pair[1]);
            }
          }
        }
        if (Array.isArray(s.tabGroupKeyByTab)) {
          for (const pair of s.tabGroupKeyByTab) {
            if (Array.isArray(pair) && typeof pair[0] === 'number' && typeof pair[1] === 'string' && !tabGroupKeyByTab.has(pair[0])) {
              tabGroupKeyByTab.set(pair[0], pair[1]);
            }
          }
        }
        if (Array.isArray(s.orcaOwnedGroupIds)) {
          for (const gid of s.orcaOwnedGroupIds) {
            if (typeof gid === 'number') orcaOwnedGroupIds.add(gid);
          }
        }
      }
    } catch {
      // ignore
    } finally {
      sessionRestored = true;
    }
  })();
  return sessionRestorePromise;
}

async function ensureClientId() {
  if (extClientId) return extClientId;
  try {
    const res = await chrome.storage.local.get(['extClientId']);
    if (typeof res.extClientId === 'string' && res.extClientId) {
      extClientId = res.extClientId;
      return extClientId;
    }
    extClientId = makeClientId();
    await chrome.storage.local.set({ extClientId });
    return extClientId;
  } catch {
    extClientId = extClientId || makeClientId();
    return extClientId;
  }
}

async function getProfileIdentity() {
  if (!chrome.identity || typeof chrome.identity.getProfileUserInfo !== 'function') {
    return { ...cachedProfile, customLabel: customProfileLabel };
  }
  try {
    const info = await new Promise((resolve) => {
      let settled = false;
      const done = (v) => {
        if (settled) return;
        settled = true;
        resolve(v || {});
      };
      try {
        const maybePromise = chrome.identity.getProfileUserInfo({ accountStatus: 'ANY' }, done);
        if (maybePromise && typeof maybePromise.then === 'function') {
          maybePromise.then(done, () => done({}));
        }
      } catch {
        try {
          const maybePromise = chrome.identity.getProfileUserInfo(done);
          if (maybePromise && typeof maybePromise.then === 'function') {
            maybePromise.then(done, () => done({}));
          }
        } catch {
          done({});
        }
      }
      setTimeout(() => done({}), 1200);
    });
    const email = typeof info?.email === 'string' ? info.email.trim() : '';
    const gaiaId = typeof info?.id === 'string' ? info.id.trim() : '';
    if (email || gaiaId) {
      cachedProfile = { email, gaiaId };
    }
  } catch {
    // ignore identity read errors
  }
  return { ...cachedProfile, customLabel: customProfileLabel };
}

async function getWindowFocusSnapshot() {
  try {
    const wins = await chrome.windows.getAll({ populate: false });
    const windowIds = wins
      .map((w) => w.id)
      .filter((id) => typeof id === 'number' && Number.isFinite(id));
    const focusedWin = wins.find((w) => w.focused && typeof w.id === 'number');
    const hasFocusedWindow = Boolean(focusedWin);
    if (hasFocusedWindow) {
      focusedWindowId = focusedWin.id;
      if (!lastFocusedAt) lastFocusedAt = Date.now();
      persistSessionState();
    } else if (focusedWindowId !== null && !windowIds.includes(focusedWindowId)) {
      focusedWindowId = null;
      persistSessionState();
    }
    return {
      windowIds,
      focusedWindowId: hasFocusedWindow ? focusedWin.id : null,
      hasFocusedWindow,
      lastFocusedAt,
      lastActiveAt
    };
  } catch {
    return {
      windowIds: [],
      focusedWindowId: null,
      hasFocusedWindow: false,
      lastFocusedAt,
      lastActiveAt
    };
  }
}

async function pushFocusState() {
  if (!connected) return;
  const [clientId, windows] = await Promise.all([ensureClientId(), getWindowFocusSnapshot()]);
  sendMsg({
    type: 'focus_changed',
    clientId,
    windows
  });
}

function stopWsPing() {
  if (wsPingTimer) {
    clearInterval(wsPingTimer);
    wsPingTimer = null;
  }
}

function startWsPing() {
  stopWsPing();
  // Active WebSocket frames every 20s reset Chrome MV3 Service Worker's 30s idle timer.
  wsPingTimer = setInterval(() => {
    if (ws && ws.readyState === WebSocket.OPEN) {
      sendMsg({ type: 'ping', ts: Date.now() });
    } else {
      stopWsPing();
    }
  }, WS_KEEPALIVE_MS);
}

function scheduleReconnect() {
  if (nativePort) return;
  if (reconnectTimer) return;
  const idx = Math.min(reconnectAttempt, RECONNECT_BACKOFF_MS.length - 1);
  const base = RECONNECT_BACKOFF_MS[idx];
  const jitter = Math.round(base * (0.15 * Math.random()));
  reconnectAttempt += 1;
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    if (!nativePort) connectWsFallback();
  }, base + jitter);
}

function scheduleNativeRetry() {
  if (nativePort || nativeRetryTimer) return;
  const idx = Math.min(nativeRetryAttempt, NATIVE_RETRY_BACKOFF_MS.length - 1);
  const delay = NATIVE_RETRY_BACKOFF_MS[idx];
  nativeRetryAttempt += 1;
  nativeRetryTimer = setTimeout(() => {
    nativeRetryTimer = null;
    connectNativeHost();
  }, delay);
}

function closeFallbackWs() {
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
  stopWsPing();
  if (ws) {
    const old = ws;
    ws = null;
    try {
      old.onclose = null;
      old.onerror = null;
      old.onmessage = null;
      old.close();
    } catch {
      // ignore
    }
  }
}

function ensureConnected(immediate = false) {
  if (immediate && reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
    reconnectAttempt = 0;
  }
  if (immediate && nativeRetryTimer) {
    clearTimeout(nativeRetryTimer);
    nativeRetryTimer = null;
    nativeRetryAttempt = 0;
  }
  if (nativePort) {
    if (!nativeWsReady) {
      try {
        nativePort.postMessage({ type: 'host_config', port: bridgePort, extId: chrome.runtime?.id || '' });
      } catch {
        // onDisconnect will handle fallback
      }
    }
    return;
  }
  connectNativeHost();
}

(async () => {
  await restoreSessionState();
  chrome.storage.local.get(['bridgePort', 'extClientId', 'customProfileLabel'], (res) => {
    if (typeof res.bridgePort === 'number') bridgePort = res.bridgePort;
    if (typeof res.customProfileLabel === 'string') customProfileLabel = res.customProfileLabel.trim();
    if (typeof res.extClientId === 'string' && res.extClientId) {
      extClientId = res.extClientId;
    } else {
      extClientId = makeClientId();
      chrome.storage.local.set({ extClientId }).catch?.(() => {});
    }
    connectNativeHost();
  });
})();

chrome.runtime.onStartup?.addListener(() => {
  ensureConnected(true);
});

// Chrome MV3 enforces >= 0.5 min (30s) alarm period; keeps Native Host / fallback WS resilient.
chrome.alarms.create('orca-bridge-keepalive', { periodInMinutes: 0.5 });
chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === 'orca-bridge-keepalive') {
    if (!nativePort) {
      connectNativeHost();
    } else if (!nativeWsReady) {
      try {
        nativePort.postMessage({ type: 'host_config', port: bridgePort, extId: chrome.runtime?.id || '' });
      } catch {
        // ignore
      }
    }
  }
});

function setBadge(ok) {
  chrome.action.setBadgeText({ text: ok ? 'ON' : '' });
  chrome.action.setBadgeBackgroundColor({ color: ok ? '#10b981' : '#6b7280' });
}

function sendMsg(msg) {
  if (nativePort && nativeWsReady) {
    try {
      nativePort.postMessage(msg);
      return;
    } catch {
      // fall through
    }
  }
  if (ws && ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify(msg));
  }
}

async function sendHello(transport) {
  const [clientId, profile, windows, tabs] = await Promise.all([
    ensureClientId(),
    getProfileIdentity(),
    getWindowFocusSnapshot(),
    listNormalTabs()
  ]);
  const tag = profile.customLabel || profile.email;
  const modeLabel = transport === 'native' ? '常驻守护' : 'WS';
  lastStatus = tag
    ? `已连接 Orca (:${bridgePort} · ${modeLabel} · ${tag})`
    : `已连接 Orca (:${bridgePort} · ${modeLabel})`;
  setBadge(true);
  sendMsg({
    type: 'hello',
    transport,
    clientId,
    profile,
    windows,
    browserVersion: `Chrome (主浏览器扩展 · ${navigator.userAgent.match(/Chrome\/[\d.]+/)?.[0] || 'MV3'})`,
    extVersion: chrome.runtime.getManifest?.()?.version || '0.4.2',
    capabilities: {
      scripting: Boolean(chrome.scripting && chrome.scripting.executeScript),
      tabGroups: Boolean(chrome.tabs.group && chrome.tabGroups),
      multiProfile: true,
      multiTab: true,
      nativeHost: transport === 'native',
      identity: Boolean(chrome.identity && chrome.identity.getProfileUserInfo),
      syncTabUi: true
    },
    tabs
  });
}

function connectNativeHost() {
  if (nativePort) return;
  if (!chrome.runtime || typeof chrome.runtime.connectNative !== 'function') {
    connectWsFallback();
    return;
  }
  let port;
  try {
    port = chrome.runtime.connectNative(NATIVE_HOST_NAME);
  } catch {
    connectWsFallback();
    scheduleNativeRetry();
    return;
  }

  nativePort = port;
  nativeWsReady = false;

  port.onMessage.addListener(async (msg) => {
    if (!msg || typeof msg !== 'object') return;
    if (msg.type === 'host_ws_open') {
      closeFallbackWs();
      nativeWsReady = true;
      connected = true;
      activeTransport = 'native';
      nativeRetryAttempt = 0;
      if (nativeRetryTimer) {
        clearTimeout(nativeRetryTimer);
        nativeRetryTimer = null;
      }
      await sendHello('native');
      return;
    }
    if (msg.type === 'host_ws_closed') {
      nativeWsReady = false;
      connected = false;
      setBadge(false);
      lastStatus = 'Native 常驻守护等待 Orca 重连…';
      return;
    }
    if (msg.type === 'pong') return;
    await handleRequest(msg);
  });

  port.onDisconnect.addListener(() => {
    const errMsg = chrome.runtime?.lastError?.message || '';
    if (nativePort === port) {
      nativePort = null;
      nativeWsReady = false;
      if (activeTransport === 'native') {
        connected = false;
        activeTransport = null;
        setBadge(false);
      }
      if (errMsg) {
        lastStatus = `Native 守护未就绪，已自动回退 WS (${errMsg.slice(0, 48)})`;
      }
      connectWsFallback();
      scheduleNativeRetry();
    }
  });

  try {
    port.postMessage({ type: 'host_config', port: bridgePort, extId: chrome.runtime?.id || '' });
  } catch {
    // onDisconnect handles fallback
  }
}

function connectWsFallback() {
  if (nativePort && nativeWsReady) return;
  if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) return;
  try {
    ws = new WebSocket(`ws://127.0.0.1:${bridgePort}/ext`);
  } catch (err) {
    lastStatus = String(err);
    scheduleReconnect();
    return;
  }

  ws.onopen = async () => {
    if (nativePort && nativeWsReady) {
      closeFallbackWs();
      return;
    }
    connected = true;
    activeTransport = 'websocket';
    reconnectAttempt = 0;
    if (reconnectTimer) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
    startWsPing();
    await sendHello('websocket');
  };

  ws.onmessage = async (ev) => {
    let msg;
    try {
      msg = JSON.parse(String(ev.data));
    } catch {
      return;
    }
    if (msg.type === 'pong') return;
    await handleRequest(msg);
  };

  ws.onclose = () => {
    if (activeTransport === 'websocket') {
      connected = false;
      activeTransport = null;
      setBadge(false);
      lastStatus = '未连接到 Orca（请确认 Orca 已启用 Chrome Live Stage）';
    }
    ws = null;
    stopWsPing();
    if (!nativePort) scheduleReconnect();
  };

  ws.onerror = () => {
    // onclose will handle reconnect
  };
}

async function listNormalTabs() {
  const all = await chrome.tabs.query({});
  return all
    .map((t) => ({ ...t, _effectiveUrl: t.url || t.pendingUrl || '' }))
    .filter((t) => typeof t.id === 'number' && t._effectiveUrl && !t._effectiveUrl.startsWith('chrome://') && !t._effectiveUrl.startsWith('devtools://'))
    .map((t) => ({
      id: String(t.id),
      title: t.title || t._effectiveUrl || 'Untitled',
      url: t._effectiveUrl || 'about:blank',
      type: 'page',
      ...(typeof t.windowId === 'number' ? { windowId: t.windowId } : {}),
      active: Boolean(t.active),
      ...(t.favIconUrl ? { faviconUrl: t.favIconUrl } : {})
    }));
}

async function attachTab(tabIdNum) {
  if (attachedTabIds.has(tabIdNum)) {
    lastAttachedTabId = tabIdNum;
    return;
  }
  try {
    await chrome.debugger.attach({ tabId: tabIdNum }, '1.3');
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (msg.includes('Another debugger is already attached')) {
      expectedDetachTabs.add(tabIdNum);
      try {
        await chrome.debugger.detach({ tabId: tabIdNum }).catch(() => {});
      } finally {
        expectedDetachTabs.delete(tabIdNum);
      }
      await chrome.debugger.attach({ tabId: tabIdNum }, '1.3');
    } else {
      throw err;
    }
  }
  attachedTabIds.add(tabIdNum);
  lastAttachedTabId = tabIdNum;
  persistSessionState();
}

async function detachTabOne(tabIdNum) {
  if (!Number.isFinite(tabIdNum)) return;
  if (!attachedTabIds.has(tabIdNum)) return;
  expectedDetachTabs.add(tabIdNum);
  try {
    await chrome.debugger.detach({ tabId: tabIdNum }).catch(() => {});
  } finally {
    attachedTabIds.delete(tabIdNum);
    expectedDetachTabs.delete(tabIdNum);
    if (lastAttachedTabId === tabIdNum) {
      const remaining = [...attachedTabIds];
      lastAttachedTabId = remaining.length > 0 ? remaining[remaining.length - 1] : null;
    }
    persistSessionState();
  }
}

async function detachAllTabs() {
  const targets = [...attachedTabIds];
  await Promise.allSettled(targets.map((id) => enqueueTabDebugger(id, () => detachTabOne(id))));
  attachedTabIds.clear();
  lastAttachedTabId = null;
  persistSessionState();
}

const ALLOWED_GROUP_COLORS = new Set(['grey', 'blue', 'red', 'yellow', 'green', 'pink', 'purple', 'cyan', 'orange']);

function isOwnedOrcaGroup(groupId, title) {
  if (typeof groupId === 'number' && orcaOwnedGroupIds.has(groupId)) return true;
  const t = String(title || '').trim();
  return t === '✦ Orca AI' || t === '✋ Orca 待协助';
}

function pruneUnusedOrcaGroups() {
  const activeKeys = new Set(tabGroupKeyByTab.values());
  for (const key of [...orcaGroupByKey.keys()]) {
    if (!activeKeys.has(key)) {
      orcaGroupByKey.delete(key);
    }
  }
}

async function applyTabGroupInternal(tabIds, mode, groupMeta) {
  if (!chrome.tabs.group || !chrome.tabGroups) {
    return { ok: false, unsupported: true };
  }
  await restoreSessionState();
  if (mode === 'clear') {
    const toUngroup = [];
    for (const id of tabIds) {
      tabGroupKeyByTab.delete(id);
      if (groupedByOrcaTabs.has(id)) {
        groupedByOrcaTabs.delete(id);
        toUngroup.push(id);
        continue;
      }
      // Recover after SW restart: ONLY ungroup tabs belonging to exact Orca-owned groupIds (never touch Codex/user groups!).
      const t = await chrome.tabs.get(id).catch(() => null);
      if (t && typeof t.groupId === 'number' && t.groupId !== -1) {
        const g = await chrome.tabGroups.get(t.groupId).catch(() => null);
        if (isOwnedOrcaGroup(t.groupId, g?.title)) {
          toUngroup.push(id);
        }
      }
    }
    if (toUngroup.length > 0) {
      await chrome.tabs.ungroup(toUngroup).catch(() => {});
    }
    pruneUnusedOrcaGroups();
    if (groupedByOrcaTabs.size === 0) {
      orcaGroupByKey.clear();
      tabGroupKeyByTab.clear();
    }
    persistSessionState();
    return { ok: true, mode: 'clear' };
  }
  if (tabIds.length > 0) {
    const desiredTitle =
      (groupMeta && typeof groupMeta.title === 'string' && groupMeta.title.trim()) ||
      (mode === 'handoff' ? '✋ 待协助' : '✨ 浏览任务');
    const desiredColor =
      mode === 'handoff'
        ? 'orange'
        : groupMeta && typeof groupMeta.color === 'string' && ALLOWED_GROUP_COLORS.has(groupMeta.color)
          ? groupMeta.color
          : 'purple';
    const rawGroupKey =
      groupMeta && typeof groupMeta.groupKey === 'string' && groupMeta.groupKey.trim()
        ? groupMeta.groupKey.trim()
        : '__default__';

    const byWin = new Map();
    for (const id of tabIds) {
      const t = await chrome.tabs.get(id).catch(() => null);
      if (!t || typeof t.windowId !== 'number') continue;
      const winKey = `${t.windowId}::${rawGroupKey}`;
      const existingGroupForKey = orcaGroupByKey.get(winKey);
      // Respect user's & Codex's Tab Groups: only group ungrouped tabs or tabs already in an Orca-owned group!
      if (typeof t.groupId === 'number' && t.groupId !== -1 && t.groupId !== existingGroupForKey) {
        const g = await chrome.tabGroups.get(t.groupId).catch(() => null);
        if (!isOwnedOrcaGroup(t.groupId, g?.title)) {
          continue;
        }
      }
      if (!byWin.has(t.windowId)) byWin.set(t.windowId, []);
      byWin.get(t.windowId).push({ id, groupId: typeof t.groupId === 'number' ? t.groupId : -1 });
    }
    let stateDirty = false;
    for (const [winId, winTabs] of byWin) {
      const winTabIds = winTabs.map((x) => x.id);
      const winKey = `${winId}::${rawGroupKey}`;
      let groupId = orcaGroupByKey.get(winKey);
      let existingGroupObj = null;
      if (typeof groupId === 'number') {
        existingGroupObj = await chrome.tabGroups.get(groupId).catch(() => null);
        if (!existingGroupObj) {
          orcaGroupByKey.delete(winKey);
          orcaOwnedGroupIds.delete(groupId);
          groupId = undefined;
          stateDirty = true;
        }
      }
      // Recover matching group for this specific task after SW restart without stealing another parallel task's group!
      if (typeof groupId !== 'number' && chrome.tabGroups.query) {
        const winGroups = await chrome.tabGroups.query({ windowId: winId }).catch(() => []);
        const usedByOtherKey = new Set();
        for (const [k, gid] of orcaGroupByKey.entries()) {
          if (k !== winKey) usedByOtherKey.add(gid);
        }
        const reusable = winGroups.find(
          (g) => isOwnedOrcaGroup(g.id, g.title) && !usedByOtherKey.has(g.id) && (g.title === desiredTitle || rawGroupKey === '__default__')
        );
        if (reusable && typeof reusable.id === 'number') {
          groupId = reusable.id;
          existingGroupObj = reusable;
        }
      }
      // Flicker-free idempotency: ONLY call chrome.tabs.group for tabs NOT already inside groupId!
      let resolvedGroupId = typeof groupId === 'number' ? groupId : null;
      if (typeof groupId === 'number') {
        const needAdd = winTabs.filter((x) => x.groupId !== groupId).map((x) => x.id);
        if (needAdd.length > 0) {
          resolvedGroupId = await chrome.tabs.group({ groupId, tabIds: needAdd }).catch(() => null);
          stateDirty = true;
        }
      } else {
        resolvedGroupId = await chrome.tabs.group({ tabIds: winTabIds }).catch(() => null);
        stateDirty = true;
      }
      if (typeof resolvedGroupId === 'number') {
        if (orcaGroupByKey.get(winKey) !== resolvedGroupId) {
          orcaGroupByKey.set(winKey, resolvedGroupId);
          stateDirty = true;
        }
        if (!orcaOwnedGroupIds.has(resolvedGroupId)) {
          orcaOwnedGroupIds.add(resolvedGroupId);
          stateDirty = true;
        }
        for (const id of winTabIds) {
          if (!groupedByOrcaTabs.has(id)) {
            groupedByOrcaTabs.add(id);
            stateDirty = true;
          }
          if (tabGroupKeyByTab.get(id) !== winKey) {
            tabGroupKeyByTab.set(id, winKey);
            stateDirty = true;
          }
        }
        // Flicker-free idempotency: ONLY call chrome.tabGroups.update when title or color actually changed!
        const alreadyMatches =
          existingGroupObj &&
          existingGroupObj.id === resolvedGroupId &&
          existingGroupObj.title === desiredTitle &&
          existingGroupObj.color === desiredColor;
        if (!alreadyMatches) {
          await chrome.tabGroups
            .update(resolvedGroupId, {
              title: desiredTitle,
              color: desiredColor
            })
            .catch(() => {});
        }
      }
    }
    pruneUnusedOrcaGroups();
    if (stateDirty) persistSessionState();
  }
  return { ok: true, mode };
}

async function applyTabMarkerInternal(tabIds, mode) {
  if (!chrome.scripting || !chrome.scripting.executeScript) {
    return { ok: false, unsupported: true };
  }
  await Promise.allSettled(
    tabIds.map((tabId) =>
      chrome.scripting.executeScript({
        target: { tabId },
        args: [mode],
        func: (MODE) => {
          const PREFIX_RE = /^(?:✦\s*\[Orca\]\s*|✋\s*\[Orca\]\s*)+/;
          const FRAME_ID = '__orca_ai_stage_frame__';
          const w = window;
          const strip = (s) => String(s || '').replace(PREFIX_RE, '');
          // Always disconnect any legacy title MutationObserver and clean legacy title prefix (Tab Group pill identifies the task without title flicker!)
          if (w.__orcaTitleObs) {
            try { w.__orcaTitleObs.disconnect(); } catch {}
            w.__orcaTitleObs = null;
          }
          const cleanTitle = strip(document.title);
          if (document.title !== cleanTitle) document.title = cleanTitle;

          if (MODE === 'clear') {
            const el = document.getElementById(FRAME_ID);
            if (el) el.remove();
            w.__orcaMarkerMode = null;
            return;
          }
          // Idempotent fast-path: zero DOM churn when border is already painted in the requested mode!
          let frame = document.getElementById(FRAME_ID);
          if (w.__orcaMarkerMode === MODE && frame) {
            return;
          }
          w.__orcaMarkerMode = MODE;
          if (!frame && document.documentElement) {
            frame = document.createElement('div');
            frame.id = FRAME_ID;
            frame.style.position = 'fixed';
            frame.style.inset = '0';
            frame.style.pointerEvents = 'none';
            frame.style.zIndex = '2147483647';
            frame.style.transition = 'box-shadow 0.25s ease';
            document.documentElement.appendChild(frame);
          }
          if (frame) {
            frame.style.boxShadow =
              MODE === 'handoff'
                ? 'inset 0 0 0 3px rgba(245, 158, 11, 0.92), inset 0 0 22px rgba(245, 158, 11, 0.32)'
                : 'inset 0 0 0 3px rgba(59, 130, 246, 0.88), inset 0 0 22px rgba(56, 189, 248, 0.28)';
          }
        }
      })
    )
  );
  return { ok: true, mode, count: tabIds.length };
}

chrome.debugger.onEvent.addListener((source, method, params) => {
  if (typeof source.tabId !== 'number' || !attachedTabIds.has(source.tabId)) return;
  sendMsg({
    type: 'cdp_event',
    tabId: String(source.tabId),
    method,
    params: params || {}
  });
});

chrome.debugger.onDetach.addListener((source, reason) => {
  if (typeof source.tabId !== 'number') return;
  if (expectedDetachTabs.has(source.tabId)) return;
  if (attachedTabIds.delete(source.tabId)) {
    if (lastAttachedTabId === source.tabId) {
      const remaining = [...attachedTabIds];
      lastAttachedTabId = remaining.length > 0 ? remaining[remaining.length - 1] : null;
    }
    persistSessionState();
    sendMsg({ type: 'detached', tabId: String(source.tabId), reason });
  }
});

let tabsPushTimer = null;
function scheduleTabsPush() {
  if (!connected) return;
  if (tabsPushTimer) return;
  tabsPushTimer = setTimeout(async () => {
    tabsPushTimer = null;
    if (!connected) return;
    sendMsg({ type: 'tabs_changed', tabs: await listNormalTabs() });
  }, 220);
}

chrome.windows?.onFocusChanged?.addListener((windowId) => {
  ensureConnected(true);
  if (typeof windowId === 'number' && windowId !== chrome.windows.WINDOW_ID_NONE) {
    focusedWindowId = windowId;
    lastFocusedAt = Date.now();
    lastActiveAt = lastFocusedAt;
  } else {
    focusedWindowId = null;
  }
  persistSessionState();
  void pushFocusState();
});

chrome.windows?.onCreated?.addListener((win) => {
  ensureConnected(true);
  if (win && win.focused && typeof win.id === 'number') {
    focusedWindowId = win.id;
    lastFocusedAt = Date.now();
    lastActiveAt = lastFocusedAt;
    persistSessionState();
  }
  void pushFocusState();
});

chrome.windows?.onRemoved?.addListener((windowId) => {
  if (focusedWindowId === windowId) {
    focusedWindowId = null;
    persistSessionState();
  }
  void pushFocusState();
});

chrome.tabs.onRemoved.addListener(async (tabId) => {
  if (attachedTabIds.delete(tabId)) {
    if (lastAttachedTabId === tabId) {
      const remaining = [...attachedTabIds];
      lastAttachedTabId = remaining.length > 0 ? remaining[remaining.length - 1] : null;
    }
    persistSessionState();
    sendMsg({ type: 'detached', tabId: String(tabId), reason: 'tab_closed' });
  }
  const removedGroup = groupedByOrcaTabs.delete(tabId);
  const removedKey = tabGroupKeyByTab.delete(tabId);
  if (removedGroup || removedKey) {
    pruneUnusedOrcaGroups();
    persistSessionState();
  }
  scheduleTabsPush();
});

chrome.tabs.onUpdated.addListener((_tabId, changeInfo) => {
  if (!connected) return;
  if (changeInfo.status === 'complete' || changeInfo.title || changeInfo.url) {
    scheduleTabsPush();
  }
});

chrome.tabs.onCreated.addListener(() => {
  ensureConnected();
  scheduleTabsPush();
});

chrome.tabs.onActivated.addListener((activeInfo) => {
  ensureConnected();
  lastActiveAt = Date.now();
  if (activeInfo && typeof activeInfo.windowId === 'number') {
    chrome.windows
      .get(activeInfo.windowId)
      .then((win) => {
        if (win && win.focused) {
          focusedWindowId = win.id;
          lastFocusedAt = Date.now();
        }
        persistSessionState();
        void pushFocusState();
      })
      .catch(() => {
        persistSessionState();
        void pushFocusState();
      });
  }
  scheduleTabsPush();
});

async function handleRequest(msg) {
  const { reqId, action } = msg;
  const reply = (ok, result, error) => sendMsg({ type: 'reply', reqId, ok, ...(ok ? { result } : { error }) });
  try {
    if (action === 'getFocusState') {
      const [clientId, profile, windows, tabs] = await Promise.all([
        ensureClientId(),
        getProfileIdentity(),
        getWindowFocusSnapshot(),
        listNormalTabs()
      ]);
      return reply(true, { clientId, profile, windows, tabs });
    }
    if (action === 'listTabs') {
      return reply(true, { tabs: await listNormalTabs() });
    }
    if (action === 'createTab') {
      let targetWindowId;
      try {
        const lastWin = await chrome.windows.getLastFocused({ windowTypes: ['normal'] });
        if (lastWin && typeof lastWin.id === 'number') targetWindowId = lastWin.id;
      } catch {
        // fallback
      }
      const createOpts = { url: msg.url || 'about:blank', active: msg.active !== false };
      if (typeof targetWindowId === 'number') createOpts.windowId = targetWindowId;
      const tab = await chrome.tabs.create(createOpts);
      return reply(true, {
        tab: {
          id: String(tab.id),
          title: tab.title || msg.url || 'New Tab',
          url: tab.url || msg.url || 'about:blank',
          type: 'page',
          ...(typeof tab.windowId === 'number' ? { windowId: tab.windowId } : {}),
          active: Boolean(tab.active)
        }
      });
    }
    if (action === 'closeTab') {
      const num = Number(msg.tabId);
      await enqueueTabDebugger(num, async () => {
        await detachTabOne(num);
        await chrome.tabs.remove(num);
      });
      return reply(true, { ok: true });
    }
    if (action === 'attachTab') {
      const num = Number(msg.tabId);
      await enqueueTabDebugger(num, async () => {
        await attachTab(num);
        if (msg.activate === true) {
          await chrome.tabs.update(num, { active: true }).catch(() => {});
        }
      });
      return reply(true, { ok: true, tabId: String(num), attachedCount: attachedTabIds.size });
    }
    if (action === 'focusTab') {
      const num = Number(msg.tabId || lastAttachedTabId);
      if (!Number.isFinite(num)) throw new Error('无效的 tabId');
      const tab = await chrome.tabs.update(num, { active: true });
      if (tab && typeof tab.windowId === 'number') {
        await chrome.windows.update(tab.windowId, { focused: true }).catch(() => {});
      }
      return reply(true, { ok: true, tabId: String(num) });
    }
    if (action === 'syncTabUi') {
      const mode = String(msg.mode || 'active');
      const rawIds = Array.isArray(msg.tabIds) ? msg.tabIds : msg.tabId ? [msg.tabId] : [];
      const tabIds = rawIds.map((x) => Number(x)).filter((n) => Number.isFinite(n));
      const groupMeta = { title: msg.groupTitle, color: msg.groupColor, groupKey: msg.groupKey };
      const [markerRes, groupRes] = await Promise.all([
        applyTabMarkerInternal(tabIds, mode),
        applyTabGroupInternal(tabIds, mode, groupMeta)
      ]);
      return reply(true, { ok: Boolean(markerRes.ok), marker: markerRes, group: groupRes });
    }
    if (action === 'setTabGroup') {
      const mode = String(msg.mode || 'active');
      const rawIds = Array.isArray(msg.tabIds) ? msg.tabIds : msg.tabId ? [msg.tabId] : [];
      const tabIds = rawIds.map((x) => Number(x)).filter((n) => Number.isFinite(n));
      return reply(
        true,
        await applyTabGroupInternal(tabIds, mode, {
          title: msg.groupTitle,
          color: msg.groupColor,
          groupKey: msg.groupKey
        })
      );
    }
    if (action === 'setTabMarker') {
      const mode = String(msg.mode || 'active');
      const rawIds = Array.isArray(msg.tabIds) ? msg.tabIds : msg.tabId ? [msg.tabId] : [];
      const tabIds = rawIds.map((x) => Number(x)).filter((n) => Number.isFinite(n));
      return reply(true, await applyTabMarkerInternal(tabIds, mode));
    }
    if (action === 'detachTab') {
      if (msg.tabId !== undefined && msg.tabId !== null && String(msg.tabId).trim() !== '') {
        const num = Number(msg.tabId);
        if (Number.isFinite(num)) {
          await enqueueTabDebugger(num, () => detachTabOne(num));
        }
      } else {
        await detachAllTabs();
      }
      return reply(true, { ok: true, attachedCount: attachedTabIds.size });
    }
    if (action === 'cdp') {
      const num = msg.tabId ? Number(msg.tabId) : lastAttachedTabId;
      if (typeof num !== 'number' || Number.isNaN(num)) {
        throw new Error('尚未附加主 Chrome 标签页');
      }
      const res = await enqueueTabDebugger(num, async () => {
        if (!attachedTabIds.has(num)) {
          await attachTab(num);
        }
        try {
          return await chrome.debugger.sendCommand({ tabId: num }, msg.method, msg.params || {});
        } catch (err) {
          const errMsg = err instanceof Error ? err.message : String(err);
          if (errMsg.includes('Debugger is not attached') || errMsg.includes('not attached')) {
            attachedTabIds.delete(num);
            await attachTab(num);
            return await chrome.debugger.sendCommand({ tabId: num }, msg.method, msg.params || {});
          }
          throw err;
        }
      });
      return reply(true, res ?? {});
    }
    return reply(false, null, `Unknown action: ${action}`);
  } catch (err) {
    return reply(false, null, err instanceof Error ? err.message : String(err));
  }
}

chrome.runtime.onMessage.addListener((req, _sender, sendResponse) => {
  if (req.type === 'popup_status') {
    ensureConnected(true);
    sendResponse({
      connected,
      transport: activeTransport,
      bridgePort,
      attachedTabId: lastAttachedTabId,
      attachedTabIds: [...attachedTabIds],
      lastStatus,
      extVersion: chrome.runtime.getManifest?.()?.version || '0.4.2',
      profileEmail: cachedProfile.email || '',
      customProfileLabel
    });
    return true;
  }
  if (req.type === 'popup_set_profile_label') {
    customProfileLabel = typeof req.label === 'string' ? req.label.trim().slice(0, 32) : '';
    chrome.storage.local.set({ customProfileLabel }).catch?.(() => {});
    if (connected) {
      sendMsg({ type: 'profile_label_changed', label: customProfileLabel });
    }
    sendResponse({ ok: true, customProfileLabel });
    return true;
  }
  if (req.type === 'popup_reconnect') {
    if (typeof req.port === 'number' && req.port > 0) {
      bridgePort = req.port;
      chrome.storage.local.set({ bridgePort });
    }
    reconnectAttempt = 0;
    nativeRetryAttempt = 0;
    if (nativePort) {
      try {
        nativePort.postMessage({ type: 'host_reconnect', port: bridgePort, extId: chrome.runtime?.id || '' });
      } catch {
        nativePort = null;
        connectNativeHost();
      }
    } else {
      closeFallbackWs();
      connectNativeHost();
    }
    sendResponse({ ok: true });
    return true;
  }
  if (req.type === 'popup_attach_current') {
    chrome.tabs.query({ active: true, currentWindow: true }).then(async ([tab]) => {
      if (tab && typeof tab.id === 'number') {
        await enqueueTabDebugger(tab.id, () => attachTab(tab.id));
        sendMsg({ type: 'focus_tab', tabId: String(tab.id) });
      }
      sendResponse({ ok: true });
    });
    return true;
  }
});
