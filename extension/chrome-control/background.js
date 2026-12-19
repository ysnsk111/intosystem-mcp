// SPDX-License-Identifier: GPL-3.0-only
const BRIDGE_URL = 'ws://127.0.0.1:31338/';
let bridgeToken = '';
let socket;
let reconnectTimer;
let heartbeat;
let connecting = false;

async function setBridgeState(state, detail = '') {
  const status = { state, detail: String(detail).slice(0, 160), updatedAt: new Date().toISOString() };
  try { await chrome.storage.local.set({ bridgeStatus: status }); } catch {}
}
async function loadToken() {
  const saved = await chrome.storage.local.get('bridgeToken');
  bridgeToken = typeof saved.bridgeToken === 'string' ? saved.bridgeToken.trim() : '';
  return !!bridgeToken;
}
function scheduleReconnect(delay = 2500) {
  clearTimeout(reconnectTimer);
  reconnectTimer = setTimeout(connect, delay);
}
async function connect() {
  clearTimeout(reconnectTimer);
  if (connecting || socket?.readyState === WebSocket.OPEN || socket?.readyState === WebSocket.CONNECTING) return;
  connecting = true;
  try {
    if (!bridgeToken && !(await loadToken())) {
      await setBridgeState('missing-token', 'Save the local Bridge Token in extension options.');
      scheduleReconnect(5000);
      return;
    }
    const url = new URL(BRIDGE_URL);
    url.searchParams.set('token', bridgeToken);
    await setBridgeState('connecting', 'Connecting to the local MCP service.');
    const current = new WebSocket(url.toString());
    socket = current;
    current.onopen = async () => {
      connecting = false;
      current.send(JSON.stringify({ type: 'hello', version: 1 }));
      await setBridgeState('connected', 'Connected to the local MCP service.');
      clearInterval(heartbeat);
      heartbeat = setInterval(() => {
        if (current.readyState === WebSocket.OPEN) current.send(JSON.stringify({ type: 'pong' }));
      }, 20000);
    };
    current.onclose = async event => {
      connecting = false;
      clearInterval(heartbeat);
      if (socket === current) socket = undefined;
      const detail = event.code === 1008
        ? 'Authentication rejected. Check that the saved token matches the local service token.'
        : `Connection closed (code ${event.code}). Retrying automatically.`;
      await setBridgeState(event.code === 1008 ? 'unauthorized' : 'disconnected', detail);
      scheduleReconnect(2500);
    };
    current.onerror = async () => {
      connecting = false;
      await setBridgeState('error', 'WebSocket connection failed. Check that the local MCP service is running on 127.0.0.1:31338.');
      try { current.close(); } catch {}
    };
    current.onmessage = async event => {
      let msg;
      try { msg = JSON.parse(event.data); } catch { return; }
      try {
        const result = await dispatch(msg.action, msg.args || {});
        if (current.readyState === WebSocket.OPEN) current.send(JSON.stringify({ id: msg.id, result }));
      } catch (error) {
        if (current.readyState === WebSocket.OPEN) current.send(JSON.stringify({ id: msg.id, error: String(error?.message || error) }));
      }
    };
  } catch (error) {
    connecting = false;
    await setBridgeState('error', String(error?.message || error));
    scheduleReconnect(3000);
  } finally {
    connecting = false;
  }
}

async function activeTab() {
  const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  if (!tab?.id) throw new Error('No active Chrome tab');
  return tab;
}
async function inPage(func, args = []) {
  const tab = await activeTab();
  const results = await chrome.scripting.executeScript({ target: { tabId: tab.id }, func, args });
  return results?.[0]?.result;
}
async function dispatch(action, args) {
  switch (action) {
    case 'navigate': {
      const tab = await activeTab();
      await chrome.tabs.update(tab.id, { url: args.url });
      return { tabId: tab.id, url: args.url };
    }
    case 'snapshot':
      return await inPage(() => ({ title: document.title, url: location.href, text: document.body?.innerText?.slice(0, 50000) || '', headings: [...document.querySelectorAll('h1,h2,h3')].slice(0, 100).map(e => e.innerText) }));
    case 'get_text':
      return await inPage(selector => [...document.querySelectorAll(selector)].map(e => e.innerText ?? e.textContent ?? ''), [args.selector]);
    case 'get_html':
      return await inPage(selector => selector ? [...document.querySelectorAll(selector)].map(e => e.innerHTML) : document.documentElement.outerHTML, [args.selector || '']);
    case 'click':
      return await inPage(selector => { const e = document.querySelector(selector); if (!e) throw new Error('Selector not found: ' + selector); e.click(); return { clicked: selector }; }, [args.selector]);
    case 'type':
      return await inPage(({ selector, text, overwrite }) => { const e = document.querySelector(selector); if (!e) throw new Error('Selector not found: ' + selector); e.focus(); if (overwrite) e.value = ''; if ('value' in e) { const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(e), 'value')?.set; setter ? setter.call(e, String(e.value || '') + text) : e.value = String(e.value || '') + text; } else e.textContent += text; e.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: text })); e.dispatchEvent(new Event('change', { bubbles: true })); return { typed: true }; }, [args]);
    case 'fill_form':
      return await inPage(fields => { for (const [selector, value] of Object.entries(fields)) { const e = document.querySelector(selector); if (!e) throw new Error('Selector not found: ' + selector); e.focus(); if ('value' in e) { const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(e), 'value')?.set; setter ? setter.call(e, value) : e.value = value; } else e.textContent = value; e.dispatchEvent(new Event('input', { bubbles: true })); e.dispatchEvent(new Event('change', { bubbles: true })); } return { filled: Object.keys(fields).length }; }, [args.fields]);
    case 'select_option':
      return await inPage(({ selector, value }) => { const e = document.querySelector(selector); if (!(e instanceof HTMLSelectElement)) throw new Error('Select element not found'); e.value = value; e.dispatchEvent(new Event('input', { bubbles: true })); e.dispatchEvent(new Event('change', { bubbles: true })); return { selected: value }; }, [args]);
    case 'press_key':
      return await inPage(key => { const e = document.activeElement || document.body; for (const type of ['keydown', 'keypress', 'keyup']) e.dispatchEvent(new KeyboardEvent(type, { key, bubbles: true, cancelable: true })); return { key }; }, [args.key]);
    case 'scroll':
      return await inPage(({ selector, x, y }) => { const e = selector ? document.querySelector(selector) : window; if (!e) throw new Error('Scroll target not found'); e.scrollBy(x, y); return { x, y }; }, [args]);
    case 'tab_list':
      return (await chrome.tabs.query({})).map((t, index) => ({ index, id: t.id, active: !!t.active, title: t.title || '', url: t.url || '' }));
    case 'tab_new':
      return await chrome.tabs.create({ url: args.url || 'about:blank', active: true });
    case 'tab_close': {
      const tabs = await chrome.tabs.query({}); const tab = tabs[args.index]; if (!tab?.id) throw new Error('Tab index not found'); await chrome.tabs.remove(tab.id); return { closed: args.index };
    }
    case 'screenshot': {
      const tab = await activeTab();
      const metrics = await inPage(() => ({ title: document.title, url: location.href, viewportWidth: innerWidth, viewportHeight: innerHeight, devicePixelRatio, scrollX, scrollY }));
      const dataUrl = await chrome.tabs.captureVisibleTab(tab.windowId, { format: 'png' });
      return { tabId: tab.id, windowId: tab.windowId, dataUrl, ...metrics, coordinateSpace: 'viewport-css-pixels', normalizedRange: '0..10000' };
    }
    case 'click_at':
      return await inPage(({ x, y }) => {
        const px = Math.round((x / 10000) * Math.max(0, innerWidth - 1));
        const py = Math.round((y / 10000) * Math.max(0, innerHeight - 1));
        const target = document.elementFromPoint(px, py);
        if (!target) throw new Error('No element at normalized viewport coordinate');
        const clickable = target.closest('button,a,input,textarea,select,[role="button"],[onclick]') || target;
        clickable.click();
        return { clicked: true, tag: clickable.tagName, text: (clickable.innerText || clickable.getAttribute('aria-label') || '').slice(0,160), cssPoint: { x: px, y: py }, viewport: { width: innerWidth, height: innerHeight }, normalized: { x, y } };
      }, [args]);
    case 'noop': return { connected: true, browserRemainsOpen: true };
    default: throw new Error('Unsupported action: ' + action);
  }
}

chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'local' && changes.bridgeToken) {
    bridgeToken = typeof changes.bridgeToken.newValue === 'string' ? changes.bridgeToken.newValue.trim() : '';
    try { socket?.close(4000, 'token updated'); } catch {}
    socket = undefined;
    connecting = false;
    connect();
  }
});
chrome.runtime.onStartup.addListener(() => { loadToken().then(connect); });
chrome.runtime.onInstalled.addListener(() => { loadToken().then(connect); });
loadToken().then(connect);
