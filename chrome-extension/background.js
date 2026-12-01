// Chrome Live Stage MV3 Bridge — Zero-restart main Chrome connection for Orca.
const DEFAULT_PORT = 19222;
let ws = null;
let bridgePort = DEFAULT_PORT;
let attachedTabId = null;
let connected = false;
let lastStatus = '正在连接 Orca…';

chrome.storage.local.get(['bridgePort'], (res) => {
  if (typeof res.bridgePort === 'number') bridgePort = res.bridgePort;
  connect();
});

chrome.alarms.create('orca-bridge-keepalive', { periodInMinutes: 0.4 });
chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === 'orca-bridge-keepalive' && (!ws || ws.readyState !== WebSocket.OPEN)) {
    connect();
  }
});

function setBadge(ok) {
  chrome.action.setBadgeText({ text: ok ? 'ON' : '' });
  chrome.action.setBadgeBackgroundColor({ color: ok ? '#10b981' : '#6b7280' });
}

function sendMsg(msg) {
  if (ws && ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify(msg));
  }
}

function connect() {
  if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) return;
  try {
    ws = new WebSocket(`ws://127.0.0.1:${bridgePort}/ext`);
  } catch (err) {
    lastStatus = String(err);
    return;
  }

  ws.onopen = async () => {
    connected = true;
    lastStatus = `已连接 Orca (:${bridgePort})`;
    setBadge(true);
    const tabs = await listNormalTabs();
    sendMsg({
      type: 'hello',
      browserVersion: `Chrome (主浏览器扩展 · ${navigator.userAgent.match(/Chrome\/[\d.]+/)?.[0] || 'MV3'})`,
      tabs
    });
  };

  ws.onmessage = async (ev) => {
    let msg;
    try {
      msg = JSON.parse(String(ev.data));
    } catch {
      return;
    }
    await handleRequest(msg);
  };

  ws.onclose = () => {
    connected = false;
    ws = null;
    lastStatus = '未连接到 Orca（请确认 Orca 已启用 Chrome Live Stage）';
    setBadge(false);
    setTimeout(connect, 2500);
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
      ...(t.favIconUrl ? { faviconUrl: t.favIconUrl } : {})
    }));
}

async function attachTab(tabIdNum) {
  if (attachedTabId !== null && attachedTabId !== tabIdNum) {
    await chrome.debugger.detach({ tabId: attachedTabId }).catch(() => {});
    attachedTabId = null;
  }
  if (attachedTabId !== tabIdNum) {
    await chrome.debugger.attach({ tabId: tabIdNum }, '1.3');
    attachedTabId = tabIdNum;
  }
}

chrome.debugger.onEvent.addListener((source, method, params) => {
  if (source.tabId !== attachedTabId) return;
  sendMsg({
    type: 'cdp_event',
    tabId: String(source.tabId),
    method,
    params: params || {}
  });
});

chrome.debugger.onDetach.addListener((source, reason) => {
  if (source.tabId === attachedTabId) {
    attachedTabId = null;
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

chrome.tabs.onRemoved.addListener(async (tabId) => {
  if (tabId === attachedTabId) {
    attachedTabId = null;
    sendMsg({ type: 'detached', tabId: String(tabId), reason: 'tab_closed' });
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
  scheduleTabsPush();
});

chrome.tabs.onActivated.addListener(() => {
  scheduleTabsPush();
});

async function handleRequest(msg) {
  const { reqId, action } = msg;
  const reply = (ok, result, error) => sendMsg({ type: 'reply', reqId, ok, ...(ok ? { result } : { error }) });
  try {
    if (action === 'listTabs') {
      return reply(true, { tabs: await listNormalTabs() });
    }
    if (action === 'createTab') {
      const tab = await chrome.tabs.create({ url: msg.url || 'about:blank', active: true });
      return reply(true, {
        tab: {
          id: String(tab.id),
          title: tab.title || msg.url || 'New Tab',
          url: tab.url || msg.url || 'about:blank',
          type: 'page'
        }
      });
    }
    if (action === 'closeTab') {
      const num = Number(msg.tabId);
      if (attachedTabId === num) {
        await chrome.debugger.detach({ tabId: num }).catch(() => {});
        attachedTabId = null;
      }
      await chrome.tabs.remove(num);
      return reply(true, { ok: true });
    }
    if (action === 'attachTab') {
      const num = Number(msg.tabId);
      await attachTab(num);
      await chrome.tabs.update(num, { active: true }).catch(() => {});
      return reply(true, { ok: true, tabId: String(num) });
    }
    if (action === 'focusTab') {
      const num = Number(msg.tabId || attachedTabId);
      if (!Number.isFinite(num)) throw new Error('无效的 tabId');
      const tab = await chrome.tabs.update(num, { active: true });
      if (tab && typeof tab.windowId === 'number') {
        await chrome.windows.update(tab.windowId, { focused: true }).catch(() => {});
      }
      return reply(true, { ok: true, tabId: String(num) });
    }
    if (action === 'setTabGroup') {
      const mode = String(msg.mode || 'active');
      const rawIds = Array.isArray(msg.tabIds) ? msg.tabIds : msg.tabId ? [msg.tabId] : [];
      const tabIds = rawIds.map((x) => Number(x)).filter((n) => Number.isFinite(n));
      if (!chrome.tabs.group || !chrome.tabGroups) {
        return reply(true, { ok: false, unsupported: true });
      }
      if (mode === 'clear') {
        if (tabIds.length > 0) {
          await chrome.tabs.ungroup(tabIds).catch(() => {});
        }
        return reply(true, { ok: true, mode: 'clear' });
      }
      if (tabIds.length > 0) {
        // Group tabs by window so chrome.tabs.group never throws across windows
        const byWin = new Map();
        for (const id of tabIds) {
          const t = await chrome.tabs.get(id).catch(() => null);
          if (!t || typeof t.windowId !== 'number') continue;
          if (!byWin.has(t.windowId)) byWin.set(t.windowId, []);
          byWin.get(t.windowId).push(id);
        }
        for (const [, winTabIds] of byWin) {
          const groupId = await chrome.tabs.group({ tabIds: winTabIds }).catch(() => null);
          if (typeof groupId === 'number') {
            await chrome.tabGroups
              .update(groupId, {
                title: mode === 'handoff' ? '✋ Orca 待协助' : '✦ Orca AI',
                color: mode === 'handoff' ? 'orange' : 'blue'
              })
              .catch(() => {});
          }
        }
      }
      return reply(true, { ok: true, mode });
    }
    if (action === 'detachTab') {
      if (attachedTabId !== null) {
        await chrome.debugger.detach({ tabId: attachedTabId }).catch(() => {});
        attachedTabId = null;
      }
      return reply(true, { ok: true });
    }
    if (action === 'cdp') {
      const num = msg.tabId ? Number(msg.tabId) : attachedTabId;
      if (typeof num !== 'number' || Number.isNaN(num)) {
        throw new Error('尚未附加主 Chrome 标签页');
      }
      if (attachedTabId !== num) {
        await attachTab(num);
      }
      const res = await chrome.debugger.sendCommand({ tabId: num }, msg.method, msg.params || {});
      return reply(true, res ?? {});
    }
    return reply(false, null, `Unknown action: ${action}`);
  } catch (err) {
    return reply(false, null, err instanceof Error ? err.message : String(err));
  }
}

chrome.runtime.onMessage.addListener((req, _sender, sendResponse) => {
  if (req.type === 'popup_status') {
    sendResponse({ connected, bridgePort, attachedTabId, lastStatus });
    return true;
  }
  if (req.type === 'popup_reconnect') {
    if (typeof req.port === 'number' && req.port > 0) {
      bridgePort = req.port;
      chrome.storage.local.set({ bridgePort });
    }
    if (ws) ws.close();
    connect();
    sendResponse({ ok: true });
    return true;
  }
  if (req.type === 'popup_attach_current') {
    chrome.tabs.query({ active: true, currentWindow: true }).then(async ([tab]) => {
      if (tab && typeof tab.id === 'number') {
        await attachTab(tab.id);
        sendMsg({ type: 'focus_tab', tabId: String(tab.id) });
      }
      sendResponse({ ok: true });
    });
    return true;
  }
});
