// SPDX-License-Identifier: GPL-3.0-only
import { z } from 'zod';
import { registerTool } from './registry.js';
import { checkEmergencyStop } from '../security.js';
import { WebSocketServer, WebSocket } from 'ws';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';

const BRIDGE_HOST = '127.0.0.1';
const BRIDGE_PORT = 31338;
const TOKEN_PATH = path.join(os.homedir(), '.config', 'my-mcp', 'chrome-bridge.token');
let bridge: WebSocketServer | null = null;
let peer: WebSocket | null = null;
const pending = new Map<string, { resolve: (v: any) => void; reject: (e: Error) => void; timer: NodeJS.Timeout }>();

function startBridge(): void {
  if (bridge) return;
  fs.mkdirSync(path.dirname(TOKEN_PATH), { recursive: true, mode: 0o700 });
  let token: string;
  try { token = fs.readFileSync(TOKEN_PATH, 'utf8').trim(); }
  catch { token = crypto.randomBytes(32).toString('hex'); fs.writeFileSync(TOKEN_PATH, token, { mode: 0o600 }); }
  fs.chmodSync(TOKEN_PATH, 0o600);
  fs.chmodSync(path.dirname(TOKEN_PATH), 0o700);
  bridge = new WebSocketServer({ host: BRIDGE_HOST, port: BRIDGE_PORT });
  bridge.on('connection', (socket, req) => {
    const url = new URL(req.url || '/', `http://${BRIDGE_HOST}:${BRIDGE_PORT}`);
    const origin = req.headers.origin || '';
    if (url.searchParams.get('token') !== token || !origin.startsWith('chrome-extension://')) { socket.close(1008, 'unauthorized'); return; }
    if (peer && peer.readyState === WebSocket.OPEN) peer.close(4001, 'replaced by new extension connection');
    peer = socket;
    socket.on('message', raw => {
      let msg: any;
      try { msg = JSON.parse(raw.toString()); } catch { return; }
      if (msg?.type === 'hello' || msg?.type === 'pong') return;
      const p = pending.get(String(msg?.id));
      if (!p) return;
      clearTimeout(p.timer); pending.delete(String(msg.id));
      if (msg.error) p.reject(new Error(String(msg.error)));
      else p.resolve(msg.result);
    });
    socket.on('close', () => { if (peer === socket) peer = null; });
    socket.on('error', () => { if (peer === socket) peer = null; });
  });
  bridge.on('error', err => process.stderr.write(`[my-mcp] Chrome bridge error: ${err.message}\n`));
}

async function command(action: string, args: Record<string, unknown> = {}, timeoutMs = 20000): Promise<any> {
  startBridge();
  if (!peer || peer.readyState !== WebSocket.OPEN) throw new Error('日常 Chrome 扩展尚未连接。请在 chrome://extensions 加载 extension/chrome-control，或检查扩展是否已启用。');
  const id = crypto.randomUUID();
  return await new Promise((resolve, reject) => {
    const timer = setTimeout(() => { pending.delete(id); reject(new Error(`Chrome command timed out: ${action}`)); }, timeoutMs);
    pending.set(id, { resolve, reject, timer });
    peer!.send(JSON.stringify({ id, action, args }), err => {
      if (err) { clearTimeout(timer); pending.delete(id); reject(err); }
    });
  });
}

function result(action: string, data: any) {
  return { content: [{ type: 'text' as const, text: typeof data === 'string' ? data : JSON.stringify(data, null, 2) }], structuredContent: { action, ...((data && typeof data === 'object') ? data : { result: data }) } };
}

export function registerBrowserTools(): void {
  startBridge();
  registerTool({ name: 'browser_status', description: 'Check whether the Chrome extension bridge is connected to the everyday desktop Google Chrome.', inputSchema: z.object({}), annotations: { readOnlyHint: true }, handler: async () => result('status', { connected: !!peer && peer.readyState === WebSocket.OPEN, mode: 'shared-desktop-chrome', port: BRIDGE_PORT }) });
  registerTool({ name: 'browser_navigate', description: 'Navigate the active tab in the user’s everyday Google Chrome.', inputSchema: z.object({ url: z.string().url() }), annotations: { openWorldHint: true }, handler: async i => { checkEmergencyStop(); return result('navigate', await command('navigate', i)); } });
  registerTool({ name: 'browser_snapshot', description: 'Read an accessibility-oriented snapshot of the active page in everyday Chrome.', inputSchema: z.object({}), annotations: { readOnlyHint: true }, handler: async () => result('snapshot', await command('snapshot')) });
  registerTool({ name: 'browser_get_text', description: 'Read visible text matching a CSS selector in the active Chrome tab.', inputSchema: z.object({ selector: z.string() }), annotations: { readOnlyHint: true }, handler: async i => result('get_text', await command('get_text', i)) });
  registerTool({ name: 'browser_get_html', description: 'Read HTML matching a CSS selector in the active Chrome tab.', inputSchema: z.object({ selector: z.string().optional() }), annotations: { readOnlyHint: true }, handler: async i => result('get_html', await command('get_html', i)) });
  registerTool({ name: 'browser_click', description: 'Click a CSS-selected element in the active Chrome tab.', inputSchema: z.object({ selector: z.string() }), annotations: { openWorldHint: true }, handler: async i => { checkEmergencyStop(); return result('click', await command('click', i)); } });
  registerTool({ name: 'browser_type', description: 'Type into a CSS-selected field in the active Chrome tab.', inputSchema: z.object({ selector: z.string(), text: z.string(), overwrite: z.boolean().default(false) }), annotations: { openWorldHint: true }, handler: async i => { checkEmergencyStop(); return result('type', await command('type', i)); } });
  registerTool({ name: 'browser_fill_form', description: 'Fill CSS-selector form fields in the active Chrome tab.', inputSchema: z.object({ fields: z.record(z.string()) }), annotations: { openWorldHint: true }, handler: async i => { checkEmergencyStop(); return result('fill_form', await command('fill_form', i)); } });
  registerTool({ name: 'browser_select_option', description: 'Select an option in a select element in the active Chrome tab.', inputSchema: z.object({ selector: z.string(), value: z.string() }), handler: async i => { checkEmergencyStop(); return result('select_option', await command('select_option', i)); } });
  registerTool({ name: 'browser_press_key', description: 'Press a keyboard key in the active Chrome tab.', inputSchema: z.object({ key: z.string() }), handler: async i => { checkEmergencyStop(); return result('press_key', await command('press_key', i)); } });
  registerTool({ name: 'browser_scroll', description: 'Scroll the active Chrome tab.', inputSchema: z.object({ selector: z.string().optional(), x: z.number().default(0), y: z.number().default(0) }), handler: async i => result('scroll', await command('scroll', i)) });
  registerTool({ name: 'browser_tab_list', description: 'List tabs in the everyday Google Chrome window.', inputSchema: z.object({}), annotations: { readOnlyHint: true }, handler: async () => result('tab_list', await command('tab_list')) });
  registerTool({ name: 'browser_tab_new', description: 'Open a new tab in the everyday Google Chrome window.', inputSchema: z.object({ url: z.string().url().optional() }), handler: async i => { checkEmergencyStop(); return result('tab_new', await command('tab_new', i)); } });
  registerTool({ name: 'browser_tab_close', description: 'Close a tab by its index in everyday Chrome.', inputSchema: z.object({ index: z.number().int().min(0) }), annotations: { destructiveHint: true }, handler: async i => { checkEmergencyStop(); return result('tab_close', await command('tab_close', i)); } });
  registerTool({ name: 'browser_screenshot', description: 'Capture the complete visible Chrome viewport at native capture resolution, with CSS viewport and devicePixelRatio metadata. The returned image may be visually scaled by the chat UI; use normalized 0..10000 coordinates for browser_click_at_normalized.', inputSchema: z.object({}), annotations: { readOnlyHint: true }, handler: async () => {
    const data = await command('screenshot');
    const dataUrl = String(data.dataUrl || '');
    const comma = dataUrl.indexOf(',');
    if (!dataUrl.startsWith('data:image/png;base64,') || comma < 0) throw new Error('chrome_screenshot_payload_invalid');
    const imageBase64 = dataUrl.slice(comma + 1);
    return { content: [{ type: 'text', text: JSON.stringify({ tabId: data.tabId, windowId: data.windowId, title: data.title, url: data.url, viewportWidth: data.viewportWidth, viewportHeight: data.viewportHeight, devicePixelRatio: data.devicePixelRatio, coordinateSpace: data.coordinateSpace, normalizedRange: data.normalizedRange }) }, { type: 'image', data: imageBase64, mimeType: 'image/png' }], structuredContent: { tabId: data.tabId, windowId: data.windowId, title: data.title, url: data.url, viewportWidth: data.viewportWidth, viewportHeight: data.viewportHeight, devicePixelRatio: data.devicePixelRatio, coordinateSpace: data.coordinateSpace, normalizedRange: data.normalizedRange } };
  } });
  registerTool({ name: 'browser_click_at_normalized', description: 'Click an element at normalized 0..10000 coordinates within the full Chrome viewport using DOM hit-testing, without moving the physical mouse.', inputSchema: z.object({ x: z.number().int().min(0).max(10000), y: z.number().int().min(0).max(10000) }), annotations: { openWorldHint: true }, handler: async i => { checkEmergencyStop(); return result('click_at', await command('click_at', i)); } });
  registerTool({ name: 'browser_close', description: 'Disconnect browser control without closing the user’s Chrome.', inputSchema: z.object({}), annotations: { destructiveHint: false }, handler: async () => result('close', await command('noop')) });
}
