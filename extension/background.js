// Background worker: WebSocket to the local server, forwards observe/cursor
// to the active tab's content script, handles navigate/tabs via chrome.tabs.
importScripts('config.js');

let ws = null;
let reconnectMs = 1000;

async function activeTab() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  return tab;
}

async function handle(method, params) {
  if (method === 'current') {
    const tab = await activeTab();
    if (!tab) throw new Error('no active tab');
    return { tabId: tab.id, url: tab.url || '', title: tab.title || '' };
  }
  if (method === 'observe' || method === 'cursor' || method === 'verify') {
    const tab = await activeTab();
    if (!tab) throw new Error('no active tab');
    try {
      const result = await chrome.tabs.sendMessage(tab.id, { method, params });
      // Bind observation to its tab so refs can be generation/tab checked.
      return (method === 'observe' || method === 'verify') && result ? { ...result, tabId: tab.id } : result;
    } catch (err) {
      // Content script not injected yet (about:blank start page, page
      // still loading, or extension reloaded): inject and retry once.
      if (!/Receiving end does not exist/.test(String(err.message || err))) throw err;
      try {
        await chrome.scripting.executeScript({ target: { tabId: tab.id }, files: ['content.js'] });
        const result = await chrome.tabs.sendMessage(tab.id, { method, params });
        return (method === 'observe' || method === 'verify') && result ? { ...result, tabId: tab.id } : result;
      } catch {
        // Unscriptable page (about:blank start page, chrome://, Web
        // Store): report an empty observation so the planner navigates.
        if (method === 'cursor') return { ok: true };
        if (method === 'verify') return { ok: false, reason: 'unscriptable', tabId: tab.id, url: tab.url || '' };
        return {
          url: tab.url || 'about:blank', title: tab.title || '',
          viewport: { width: 0, height: 0 }, elements: [],
          tabId: tab.id,
          signals: { elementCount: 0, canvasCount: 0, canvasCoverage: 0,
            iframeCount: 0, iframeCoverage: 0, iframeObserved: false,
            videoCount: 0, visibleTextLength: 0, hasPasswordField: false,
            sensitiveFieldCount: 0, truncated: false },
        };
      }
    }
  }
  if (method === 'navigate') {
    const tab = await activeTab();
    await chrome.tabs.update(tab.id, { url: params.url });
    return { url: params.url };
  }
  if (method === 'tab_new') {
    const tab = await chrome.tabs.create({ url: params.url || 'about:blank', active: true });
    return { id: tab.id, url: tab.url };
  }
  if (method === 'tab_switch' || method === 'tab_close') {
    const tabs = await chrome.tabs.query({ currentWindow: true });
    const tab = params.tabId !== undefined
      ? tabs.find((t) => t.id === params.tabId)
      : tabs[params.index];
    if (!tab) throw new Error('tab not found');
    if (method === 'tab_switch') {
      await chrome.tabs.update(tab.id, { active: true });
      return { id: tab.id, url: tab.url, active: true };
    }
    await chrome.tabs.remove(tab.id);
    return { closed: tab.id };
  }
  if (method === 'tabs') {
    const tabs = await chrome.tabs.query({});
    return tabs.map((t) => ({ id: t.id, url: t.url, title: t.title, active: t.active }));
  }
  throw new Error('unknown method ' + method);
}

let reconnectTimer = null;

// Single-flight: never open a second socket while one is CONNECTING or
// OPEN, no matter how often the keepalive alarm fires. Close handlers
// are identity-checked so a stale socket cannot schedule a reconnect
// that races its replacement.
function connect() {
  if (ws && (ws.readyState === WebSocket.CONNECTING || ws.readyState === WebSocket.OPEN)) {
    return ws;
  }
  if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null; }
  const socket = new WebSocket(EXT_WS_URL + '?token=' + encodeURIComponent(EXT_TOKEN));
  ws = socket;
  socket.onopen = () => { if (ws === socket) reconnectMs = 1000; };
  socket.onmessage = async (event) => {
    let msg;
    try { msg = JSON.parse(event.data); } catch { return; }
    if (!msg.method) return;
    try {
      const result = await handle(msg.method, msg.params || {});
      if (msg.id !== undefined && ws === socket && socket.readyState === WebSocket.OPEN) {
        socket.send(JSON.stringify({ id: msg.id, result }));
      }
    } catch (err) {
      if (msg.id !== undefined && ws === socket && socket.readyState === WebSocket.OPEN) {
        socket.send(JSON.stringify({ id: msg.id, error: String(err.message || err) }));
      }
    }
  };
  socket.onclose = () => {
    if (ws !== socket) return; // stale socket; replacement owns reconnect
    ws = null;
    reconnectTimer = setTimeout(connect, reconnectMs);
    reconnectMs = Math.min(15000, reconnectMs * 2);
  };
  socket.onerror = () => { try { socket.close(); } catch { /* noop */ } };
  return socket;
}

// MV3 service workers are killed when idle; an alarm wakes us to reconnect.
chrome.alarms.create('keepalive', { periodInMinutes: 0.5 });
chrome.alarms.onAlarm.addListener(() => {
  if (!ws || ws.readyState === WebSocket.CLOSED || ws.readyState === WebSocket.CLOSING) connect();
});

// Proactive invalidation (H5): any top-level navigation or tab switch
// the driver did not initiate (page JS redirect, noVNC human, SPA route
// via history) tells the server to drop refs/screenshot state.
function notifyPageChanged(tabId, url) {
  if (ws && ws.readyState === WebSocket.OPEN) {
    try { ws.send(JSON.stringify({ event: 'page_changed', tabId, url: url || '' })); } catch { /* noop */ }
  }
}
if (chrome.tabs.onUpdated) {
  chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
    if (changeInfo.url || changeInfo.status === 'loading') notifyPageChanged(tabId, changeInfo.url || tab?.url);
  });
}
if (chrome.tabs.onActivated) {
  chrome.tabs.onActivated.addListener(({ tabId }) => notifyPageChanged(tabId, ''));
}
if (chrome.webNavigation?.onHistoryStateUpdated) {
  chrome.webNavigation.onHistoryStateUpdated.addListener((d) => {
    if (d.frameId === 0) notifyPageChanged(d.tabId, d.url);
  });
}

connect();
