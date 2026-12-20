import { z } from 'zod';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { registerTool } from './registry.js';
import { isPathAllowed, isCommandAllowed, sanitizeEnv, checkEmergencyStop } from '../security.js';
import { getCurrentConfig, Config } from '../config.js';
import { runCmd } from './exec.js';

async function hyprctl(args: string[]): Promise<{ stdout: string; stderr: string; code: number }> {
  const baseEnv = sanitizeEnv();
  const first = await runCmd('hyprctl', args, { env: baseEnv, maxBuffer: 1024 * 1024 });
  if (first.code === 0) return first;

  // systemd --user can retain a stale compositor signature after Hyprland restarts.
  // Discover the live instance without trusting the inherited signature, then retry.
  const discoveryEnv = { ...baseEnv };
  delete discoveryEnv.HYPRLAND_INSTANCE_SIGNATURE;
  const instances = await runCmd('hyprctl', ['instances'], { env: discoveryEnv, maxBuffer: 256 * 1024 });
  const liveSignature = instances.stdout.match(/^instance\s+([^\s:]+):/m)?.[1];
  if (!liveSignature || liveSignature === baseEnv.HYPRLAND_INSTANCE_SIGNATURE) return first;

  return runCmd('hyprctl', args, {
    env: { ...baseEnv, HYPRLAND_INSTANCE_SIGNATURE: liveSignature },
    maxBuffer: 1024 * 1024,
  });
}

export function normalizedCoordinatesToPoint(
  bounds: { x: number; y: number; width: number; height: number },
  x: number,
  y: number,
): { x: number; y: number } {
  return {
    x: Math.round(bounds.x + (x / 10000) * Math.max(0, bounds.width - 1)),
    y: Math.round(bounds.y + (y / 10000) * Math.max(0, bounds.height - 1)),
  };
}

export function registerDesktopTools(): void {
  const hyprReadDefs = [
    { name: 'hypr_clients', args: ['clients', '-j'] },
    { name: 'hypr_active_window', args: ['activewindow', '-j'] },
    { name: 'hypr_workspaces', args: ['workspaces', '-j'] },
    { name: 'hypr_monitors', args: ['monitors', '-j'] },
    { name: 'hypr_layers', args: ['layers', '-j'] },
    { name: 'hypr_devices', args: ['devices', '-j'] },
    { name: 'hypr_version', args: ['version'] },
    { name: 'hypr_binds', args: ['binds'] },
  ];
  for (const d of hyprReadDefs) {
    registerTool({
      name: d.name,
      description: `hyprctl ${d.args.join(' ')}`,
      inputSchema: z.object({}),
      annotations: { readOnlyHint: true },
      handler: async () => {
        const res = await hyprctl(d.args);
        return { content: [{ type: 'text', text: res.stdout }], structuredContent: { output: res.stdout, code: res.code }, isError: res.code !== 0 };
      },
    });
  }

  registerTool({
    name: 'hypr_dispatch',
    description: 'hyprctl dispatch (workspace, movetoworkspace, focuswindow, closewindow, togglefloating, fullscreen, movewindow, resizeactive). exec is disabled by default.',
    inputSchema: z.object({ dispatch: z.string(), arg: z.string().optional() }),
    annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
    handler: async (input: any) => {
      checkEmergencyStop();
      const cfg = getCurrentConfig();
      const { dispatch, arg } = input;
      if (dispatch === 'exec' && !cfg.tools.elevation) throw new Error('exec_dispatch_disabled: hyprctl dispatch exec requires tools.elevation=true');
      const version = await hyprctl(['version']);
      const luaDispatch = /v?0\.(?:5[5-9]|[6-9]\d)\./.test(version.stdout);
      let command: string[];
      if (luaDispatch) {
        const selector = arg ? JSON.stringify(arg) : undefined;
        switch (dispatch) {
          case 'focuswindow':
            if (!selector) throw new Error('dispatch_argument_required: focuswindow needs a window selector');
            command = ['dispatch', `hl.dsp.focus({ window = ${selector} })`];
            break;
          case 'workspace':
            if (!selector) throw new Error('dispatch_argument_required: workspace needs a workspace selector');
            command = ['dispatch', `hl.dsp.focus({ workspace = ${selector} })`];
            break;
          case 'closewindow':
            command = ['dispatch', selector ? `hl.dsp.window.close({ window = ${selector} })` : 'hl.dsp.window.close()'];
            break;
          case 'togglefloating':
            command = ['dispatch', 'hl.dsp.window.float({ action = "toggle" })'];
            break;
          case 'fullscreen':
            command = ['dispatch', 'hl.dsp.window.fullscreen({ action = "toggle" })'];
            break;
          default:
            throw new Error(`unsupported_dispatch_on_lua_hyprland: ${dispatch}`);
        }
      } else {
        command = ['dispatch', dispatch, ...(arg ? [arg] : [])];
      }
      const res = await hyprctl(command);
      return { content: [{ type: 'text', text: `code=${res.code}\n${res.stdout}\n${res.stderr}` }], structuredContent: { code: res.code, stdout: res.stdout, stderr: res.stderr }, isError: res.code !== 0 };
    },
  });

  registerTool({
    name: 'hypr_get_option',
    description: 'hyprctl getoption (read-only config query).',
    inputSchema: z.object({ option: z.string() }),
    annotations: { readOnlyHint: true },
    handler: async (input: any) => {
      const { option } = input;
      const res = await hyprctl(['getoption', option]);
      return { content: [{ type: 'text', text: res.stdout }], structuredContent: { option, output: res.stdout }, isError: res.code !== 0 };
    },
  });

  registerTool({
    name: 'hypr_reload',
    description: 'Reload hyprland config.',
    inputSchema: z.object({}),
    annotations: { destructiveHint: false },
    handler: async () => {
      checkEmergencyStop();
      const res = await hyprctl(['reload']);
      return { content: [{ type: 'text', text: `code=${res.code}\n${res.stdout}` }], structuredContent: { code: res.code, stdout: res.stdout }, isError: res.code !== 0 };
    },
  });

  registerTool({
    name: 'hypr_switch_layout',
    description: 'Switch hyprland layout (dwindle/master).',
    inputSchema: z.object({ layout: z.enum(['dwindle', 'master']) }),
    annotations: { destructiveHint: false },
    handler: async (input: any) => {
      checkEmergencyStop();
      const { layout } = input;
      const res = await runCmd('hyprctl', ['keyword', 'layout', layout], { env: sanitizeEnv() });
      return { content: [{ type: 'text', text: `layout -> ${layout}\n${res.stdout}` }], structuredContent: { layout, code: res.code }, isError: res.code !== 0 };
    },
  });

  registerTool({
    name: 'hypr_set_cursor',
    description: 'Set cursor.',
    inputSchema: z.object({ cursor: z.string() }),
    handler: async (input: any) => {
      const { cursor } = input;
      const res = await runCmd('hyprctl', ['setsrc', cursor], { env: sanitizeEnv() });
      return { content: [{ type: 'text', text: `cursor -> ${cursor}` }], structuredContent: { cursor, code: res.code }, isError: res.code !== 0 };
    },
  });

  const shotDefs = [
    { name: 'screenshot_full', desc: 'Capture the complete virtual desktop. Coordinates are normalized against the full desktop bounds.' },
    { name: 'screenshot_region', desc: 'Capture a user-selected region and return the complete selected region in-memory.' },
    { name: 'screenshot_window', desc: 'Capture the complete active window, including tiled/split windows. Use scope="window" for matching normalized pointer coordinates.' },
    { name: 'screenshot_monitor', desc: 'Capture the complete focused monitor. Use scope="monitor" for matching normalized pointer coordinates.' },
  ];
  for (const d of shotDefs) {
    registerTool({
      name: d.name,
      description: d.desc,
      inputSchema: z.object({}),
      annotations: { readOnlyHint: true },
      handler: async () => {
        const file = path.join(os.tmpdir(), `my-mcp-shot-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}.png`);
        let grimArgs: string[] = [];
        let coordinateScope: 'desktop' | 'window' | 'monitor' | 'region' = 'desktop';
        let bounds: { x: number; y: number; width: number; height: number } | null = null;
        let windowInfo: any = null;
        let monitorInfo: any = null;

        if (d.name === 'screenshot_region') {
          const slurp = await runCmd('slurp', [], { env: sanitizeEnv(), timeout: 120000 });
          if (slurp.code !== 0 || !slurp.stdout.trim()) throw new Error('screenshot_cancelled_or_slurp_failed');
          grimArgs = ['-g', slurp.stdout.trim()];
          coordinateScope = 'region';
        } else if (d.name === 'screenshot_window') {
          const aw = await hyprctl(['activewindow', '-j']);
          if (aw.code !== 0) throw new Error(`active_window_query_failed: ${aw.stderr || aw.stdout}`);
          const win = JSON.parse(aw.stdout || '{}');
          if (!Array.isArray(win.at) || !Array.isArray(win.size) || win.size[0] <= 0 || win.size[1] <= 0) throw new Error('no_active_window_geometry');
          bounds = { x: win.at[0], y: win.at[1], width: win.size[0], height: win.size[1] };
          windowInfo = { address: win.address, title: win.title, class: win.class, monitor: win.monitor, at: win.at, size: win.size };
          grimArgs = ['-g', `${bounds.x},${bounds.y} ${bounds.width}x${bounds.height}`];
          coordinateScope = 'window';
        } else {
          const monitorsResult = await hyprctl(['monitors', '-j']);
          if (monitorsResult.code !== 0) throw new Error(`monitor_query_failed: ${monitorsResult.stderr || monitorsResult.stdout}`);
          const monitorList = JSON.parse(monitorsResult.stdout || '[]');
          if (d.name === 'screenshot_monitor') {
            const active = monitorList.find((m: any) => m.focused) || monitorList[0];
            if (!active?.name) throw new Error('no_active_monitor');
            grimArgs = ['-o', active.name];
            bounds = { x: active.x, y: active.y, width: active.width, height: active.height };
            monitorInfo = { name: active.name, width: active.width, height: active.height, scale: active.scale || 1, x: active.x, y: active.y };
            coordinateScope = 'monitor';
          } else {
            if (!monitorList.length) throw new Error('no_monitors_available');
            const left = Math.min(...monitorList.map((m: any) => m.x));
            const top = Math.min(...monitorList.map((m: any) => m.y));
            const right = Math.max(...monitorList.map((m: any) => m.x + m.width));
            const bottom = Math.max(...monitorList.map((m: any) => m.y + m.height));
            bounds = { x: left, y: top, width: right - left, height: bottom - top };
            monitorInfo = monitorList.map((m: any) => ({ name: m.name, x: m.x, y: m.y, width: m.width, height: m.height, scale: m.scale || 1 }));
            coordinateScope = 'desktop';
          }
        }

        try {
          const res = await runCmd('grim', [...grimArgs, file], { env: sanitizeEnv(), maxBuffer: 1024 * 1024 });
          if (res.code !== 0) throw new Error(`screenshot_failed: ${res.stderr || res.stdout}`);
          const data = fs.readFileSync(file).toString('base64');
          const png = Buffer.from(data, 'base64');
          const imageWidth = png.readUInt32BE(16);
          const imageHeight = png.readUInt32BE(20);
          return {
            content: [
              { type: 'text', text: `Screenshot captured at native resolution (${imageWidth}x${imageHeight}); returned in-memory and temporary file deleted. Coordinates are normalized 0..10000 against the reported ${coordinateScope} bounds. For a window screenshot, use mouse_*_normalized with scope="window".` },
              { type: 'image', data, mimeType: 'image/png' },
            ],
            structuredContent: {
              temporaryFileDeleted: true,
              bytes: png.length,
              image: { width: imageWidth, height: imageHeight },
              coordinateScope,
              bounds,
              window: windowInfo,
              monitor: monitorInfo,
              coordinateRange: '0..10000',
            },
          };
        } finally {
          try { fs.unlinkSync(file); } catch { /* already removed */ }
        }
      },
    });
  }

  registerTool({
    name: 'ocr',
    description: 'OCR via tesseract on an image file.',
    inputSchema: z.object({ image: z.string(), lang: z.string().default('eng') }),
    annotations: { readOnlyHint: true },
    handler: async (input: any) => {
      const { image, lang } = input;
      const cfg = getCurrentConfig();
      checkPath(image, cfg);
      const res = await runCmd('tesseract', [image, 'stdout', '-l', lang], { env: sanitizeEnv(), maxBuffer: 1024 * 1024 });
      return { content: [{ type: 'text', text: res.stdout }], structuredContent: { text: res.stdout } };
    },
  });

  registerTool({
    name: 'color_pick',
    description: 'Pick color via hyprpicker.',
    inputSchema: z.object({ format: z.string().default('hex') }),
    handler: async (input: any) => {
      const { format } = input;
      const res = await runCmd('hyprpicker', ['-f', format === 'hex' ? '%h' : '%r,%g,%b'], { env: sanitizeEnv() });
      return { content: [{ type: 'text', text: res.stdout.trim() }], structuredContent: { color: res.stdout.trim() } };
    },
  });

  registerTool({
    name: 'clipboard_read',
    description: 'Read clipboard (wl-clipboard). Confirm recommended (may contain secrets).',
    inputSchema: z.object({ mime: z.string().default('text/plain;charset=utf-8') }),
    annotations: { readOnlyHint: true },
    handler: async (input: any) => {
      const { mime } = input;
      const res = await runCmd('wl-paste', ['--type', mime], { env: sanitizeEnv(), maxBuffer: 1024 * 1024 });
      return { content: [{ type: 'text', text: res.stdout }], structuredContent: { text: res.stdout } };
    },
  });

  registerTool({
    name: 'clipboard_write',
    description: 'Write to clipboard (wl-clipboard).',
    inputSchema: z.object({ text: z.string(), mime: z.string().default('text/plain;charset=utf-8') }),
    handler: async (input: any) => {
      const { text, mime } = input;
      const res = await runCmd('wl-copy', ['--type', mime], { input: text, env: sanitizeEnv() });
      return { content: [{ type: 'text', text: 'written to clipboard' }], structuredContent: { code: res.code } };
    },
  });

  const inputGuard = (): void => {
    checkEmergencyStop();
    if (!getCurrentConfig().tools.inputSimulation) throw new Error('input_simulation_disabled: set tools.inputSimulation=true');
  };
  const runInput = async (args: string[]) => {
    inputGuard();
    const res = await runCmd('ydotool', args, { env: { ...sanitizeEnv(), YDOTOOL_SOCKET: `${process.env.XDG_RUNTIME_DIR || `/run/user/${process.getuid?.() ?? 1000}`}/.ydotool_socket` }, timeout: 10000 });
    if (res.code !== 0) throw new Error(`input_failed: ${res.stderr || res.stdout}`);
    return res;
  };
  // Select cursor positioning by compositor version for cross-version support.
  let luaCursorDispatch: boolean | undefined;
  const warpCursor = async (x: number, y: number) => {
    if (luaCursorDispatch === undefined) {
      const version = await hyprctl(['version']);
      luaCursorDispatch = /v?0\.(?:5[5-9]|[6-9]\d)\./.test(version.stdout);
    }
    if (luaCursorDispatch) {
      const expression = `hl.dsp.cursor.move({ x = ${Math.round(x)}, y = ${Math.round(y)} })`;
      const result = await hyprctl(['dispatch', expression]);
      if (result.code !== 0) throw new Error(`cursor_warp_failed: ${result.stderr || result.stdout}`);
      return result;
    }
    return runInput(['mousemove', '--absolute', '-x', String(x), '-y', String(y)]);
  };
  // Coordinate scope must match the screenshot the agent inspected.
  const normalizedPoint = async (x: number, y: number, scope: 'monitor' | 'window' | 'desktop') => {
    const monitorsResult = await hyprctl(['monitors', '-j']);
    if (monitorsResult.code !== 0) throw new Error('monitor_geometry_unavailable: ' + (monitorsResult.stderr || monitorsResult.stdout));
    const monitors = JSON.parse(monitorsResult.stdout || '[]');
    if (!monitors.length) throw new Error('monitor_geometry_unavailable');

    let bounds: { x: number; y: number; width: number; height: number };
    let monitor: any = null;
    let window: any = null;
    if (scope === 'window') {
      const active = await hyprctl(['activewindow', '-j']);
      if (active.code !== 0) throw new Error('active_window_query_failed: ' + (active.stderr || active.stdout));
      window = JSON.parse(active.stdout || '{}');
      if (!Array.isArray(window.at) || !Array.isArray(window.size) || window.size[0] <= 0 || window.size[1] <= 0) throw new Error('no_active_window_geometry');
      bounds = { x: window.at[0], y: window.at[1], width: window.size[0], height: window.size[1] };
      monitor = monitors.find((m: any) => m.id === window.monitor) || monitors.find((m: any) => m.focused) || monitors[0];
    } else if (scope === 'desktop') {
      const left = Math.min(...monitors.map((m: any) => m.x));
      const top = Math.min(...monitors.map((m: any) => m.y));
      const right = Math.max(...monitors.map((m: any) => m.x + m.width));
      const bottom = Math.max(...monitors.map((m: any) => m.y + m.height));
      bounds = { x: left, y: top, width: right - left, height: bottom - top };
    } else {
      monitor = monitors.find((m: any) => m.focused) || monitors[0];
      if (!Number.isFinite(monitor.width) || !Number.isFinite(monitor.height)) throw new Error('monitor_geometry_unavailable');
      bounds = { x: monitor.x, y: monitor.y, width: monitor.width, height: monitor.height };
    }

    return {
      ...normalizedCoordinatesToPoint(bounds, x, y),
      bounds,
      scope,
      monitor: monitor ? { name: monitor.name, width: monitor.width, height: monitor.height, scale: monitor.scale || 1, x: monitor.x, y: monitor.y } : null,
      window: window ? { address: window.address, title: window.title, at: window.at, size: window.size } : null,
    };
  };
  registerTool({
    name: 'type_text',
    description: 'Type literal text into the currently focused desktop application using ydotool.',
    inputSchema: z.object({ text: z.string().max(20000), delayMs: z.number().int().min(0).max(500).optional().default(12) }),
    annotations: { destructiveHint: true, openWorldHint: true },
    handler: async ({ text, delayMs }: any) => {
      await runInput(['type', '--key-delay', String(delayMs), '--escape', '0', text]);
      return { content: [{ type: 'text', text: `typed ${text.length} characters` }], structuredContent: { characters: text.length } };
    },
  });
  const keycodes: Record<string, number> = {
    ESC:1, ESCAPE:1, BACKSPACE:14, TAB:15, ENTER:28, RETURN:28, CTRL:29, CONTROL:29, SHIFT:42, ALT:56, SPACE:57, CAPSLOCK:58,
    F1:59,F2:60,F3:61,F4:62,F5:63,F6:64,F7:65,F8:66,F9:67,F10:68,F11:87,F12:88,
    RIGHTCTRL:97,RIGHTALT:100,HOME:102,ARROWUP:103,UP:103,PAGEUP:104,LEFT:105,ARROWLEFT:105,RIGHT:106,ARROWRIGHT:106,END:107,DOWN:108,ARROWDOWN:108,PAGEDOWN:109,INSERT:110,DELETE:111,SUPER:125,META:125,LEFTMETA:125,RIGHTMETA:126,
    BACKTICK:41, MINUS:12, EQUAL:13, LEFTBRACKET:26, RIGHTBRACKET:27, BACKSLASH:43, SEMICOLON:39, APOSTROPHE:40, COMMA:51, PERIOD:52, SLASH:53,
  };
  Object.assign(keycodes, { Q:16,W:17,E:18,R:19,T:20,Y:21,U:22,I:23,O:24,P:25,A:30,S:31,D:32,F:33,G:34,H:35,J:36,K:37,L:38,Z:44,X:45,C:46,V:47,B:48,N:49,M:50 });
  for (let i=0;i<10;i++) keycodes[String(i)] = [11,2,3,4,5,6,7,8,9,10][i];
  registerTool({
    name: 'press_key',
    description: 'Press a key or chord in the focused desktop application, e.g. CTRL+S, CTRL+SHIFT+P, SUPER+S, ENTER, ESC.',
    inputSchema: z.object({ key: z.string().min(1).max(80) }),
    annotations: { destructiveHint: true, openWorldHint: true },
    handler: async ({ key }: any) => {
      const parts = key.toUpperCase().split('+').map((v: string) => v.trim()).filter(Boolean);
      const codes = parts.map((v: string) => keycodes[v]);
      if (!codes.length || codes.some((v: number | undefined) => v === undefined)) throw new Error(`unsupported_key: ${key}`);
      const mods = codes.slice(0, -1);
      const main = codes[codes.length - 1];
      const events = [...mods.map((v: number) => `${v}:1`), `${main}:1`, `${main}:0`, ...mods.reverse().map((v: number) => `${v}:0`)];
      await runInput(['key', ...events]);
      return { content: [{ type: 'text', text: `pressed ${key}` }], structuredContent: { key } };
    },
  });
  registerTool({
    name: 'mouse_move_normalized',
    description: 'Move pointer using normalized screenshot coordinates (0..10000). Set scope="window" after screenshot_window, "monitor" after screenshot_monitor, or "desktop" after screenshot_full.',
    inputSchema: z.object({ x: z.number().int().min(0).max(10000), y: z.number().int().min(0).max(10000), scope: z.enum(['monitor', 'window', 'desktop']).default('monitor') }),
    annotations: { destructiveHint: true, openWorldHint: true },
    handler: async ({ x, y, scope }: any) => {
      const p = await normalizedPoint(x, y, scope);
      await warpCursor(p.x, p.y);
      return { content: [{ type: 'text', text: `pointer moved normalized ${x},${y} -> physical ${p.x},${p.y}` }], structuredContent: { normalized: { x, y }, point: { x: p.x, y: p.y }, bounds: p.bounds, scope: p.scope, monitor: p.monitor, window: p.window } };
    },
  });
  registerTool({
    name: 'mouse_click_at_normalized',
    description: 'Move and click atomically at normalized screenshot coordinates (0..10000). Set scope="window" after screenshot_window, "monitor" after screenshot_monitor, or "desktop" after screenshot_full.',
    inputSchema: z.object({ x: z.number().int().min(0).max(10000), y: z.number().int().min(0).max(10000), button: z.enum(['left','right','middle']).default('left'), scope: z.enum(['monitor', 'window', 'desktop']).default('monitor') }),
    annotations: { destructiveHint: true, openWorldHint: true },
    handler: async ({ x, y, button, scope }: any) => {
      const p = await normalizedPoint(x, y, scope);
      const code = button === 'left' ? '0xC0' : button === 'right' ? '0xC1' : '0xC2';
      await warpCursor(p.x, p.y);
      await runInput(['click', code]);
      return { content: [{ type: 'text', text: `${button} click normalized ${x},${y} -> physical ${p.x},${p.y}` }], structuredContent: { normalized: { x, y }, point: { x: p.x, y: p.y }, bounds: p.bounds, scope: p.scope, monitor: p.monitor, window: p.window, button } };
    },
  });
  registerTool({
    name: 'chrome_ensure',
    description: 'Ensure exactly one Chrome GUI launch when no Chrome window exists. Reuses existing Chrome windows and never creates a second window if one is already present.',
    inputSchema: z.object({}),
    annotations: { destructiveHint: false, openWorldHint: true },
    handler: async () => {
      const clients = await hyprctl(['clients', '-j']);
      const windows = JSON.parse(clients.stdout || '[]').filter((w: any) => /chrome|chromium/i.test(`${w.class || ''} ${w.title || ''}`)).map((w: any) => ({ address: w.address, class: w.class, title: w.title, workspace: w.workspace?.name }));
      if (windows.length) return { content: [{ type: 'text', text: `Reusing existing Chrome window(s): ${windows.length}. No new browser process launched.` }], structuredContent: { launched: false, reused: true, windows } };
      const launched = await runCmd('gtk-launch', ['google-chrome.desktop'], { env: sanitizeEnv(), timeout: 15000 });
      if (launched.code !== 0) throw new Error(`chrome_launch_failed: ${launched.stderr || launched.stdout}`);
      return { content: [{ type: 'text', text: 'Chrome launched once because no Chrome window was present. Wait for the extension bridge; do not launch Chrome again.' }], structuredContent: { launched: true, reused: false } };
    },
  });
  registerTool({
    name: 'mouse_move',
    description: 'Move the desktop pointer to absolute screen coordinates.',
    inputSchema: z.object({ x: z.number().int().min(0).max(20000), y: z.number().int().min(0).max(20000) }),
    annotations: { destructiveHint: true, openWorldHint: true },
    handler: async ({ x, y }: any) => {
      await warpCursor(x, y);
      return { content: [{ type: 'text', text: `pointer moved to ${x},${y}` }], structuredContent: { x, y } };
    },
  });
  registerTool({
    name: 'mouse_click',
    description: 'Click a desktop mouse button at the current pointer position.',
    inputSchema: z.object({ button: z.enum(['left','right','middle']).default('left') }),
    annotations: { destructiveHint: true, openWorldHint: true },
    handler: async ({ button }: any) => {
      const code = button === 'left' ? '0xC0' : button === 'right' ? '0xC1' : '0xC2';
      await runInput(['click', code]);
      return { content: [{ type: 'text', text: `${button} click sent` }], structuredContent: { button } };
    },
  });
  registerTool({
    name: 'mouse_scroll',
    description: 'Scroll the desktop pointer location by relative horizontal and vertical wheel amounts.',
    inputSchema: z.object({ x: z.number().int().min(-10000).max(10000).default(0), y: z.number().int().min(-10000).max(10000).default(0) }),
    annotations: { destructiveHint: true, openWorldHint: true },
    handler: async ({ x, y }: any) => {
      await runInput(['mousemove', '--wheel', '-x', String(x), '-y', String(y)]);
      return { content: [{ type: 'text', text: `scrolled x=${x}, y=${y}` }], structuredContent: { x, y } };
    },
  });

  registerTool({
    name: 'app_launch',
    description: 'Launch app via .desktop (gtk-launch), not arbitrary exec.',
    inputSchema: z.object({ app: z.string() }),
    handler: async (input: any) => {
      const { app } = input;
      const res = await runCmd('gtk-launch', [app], { env: sanitizeEnv() });
      return { content: [{ type: 'text', text: `launched ${app}\n${res.stderr}` }], structuredContent: { app, code: res.code }, isError: res.code !== 0 };
    },
  });
  registerTool({
    name: 'app_list',
    description: 'List desktop applications.',
    inputSchema: z.object({}),
    annotations: { readOnlyHint: true },
    handler: async () => {
      const home = process.env.HOME || osHomedir();
      const res = await runCmd('ls', ['/usr/share/applications', path.join(home, '.local', 'share', 'applications')], { env: sanitizeEnv() });
      return { content: [{ type: 'text', text: res.stdout }], structuredContent: { apps: res.stdout.split('\n').filter(Boolean) } };
    },
  });
  registerTool({
    name: 'notify_send',
    description: 'Send desktop notification (libnotify).',
    inputSchema: z.object({ title: z.string(), body: z.string(), urgency: z.enum(['low', 'normal', 'critical']).default('normal') }),
    handler: async (input: any) => {
      const { title, body, urgency } = input;
      const res = await runCmd('notify-send', ['-u', urgency, title, body], { env: sanitizeEnv() });
      return { content: [{ type: 'text', text: 'notification sent' }], structuredContent: { code: res.code } };
    },
  });
  registerTool({
    name: 'volume',
    description: 'PipeWire volume via wpctl.',
    inputSchema: z.object({ action: z.enum(['get', 'set', 'mute', 'unmute']), target: z.string().optional(), value: z.string().optional() }),
    handler: async (input: any) => {
      const { action, target, value } = input;
      const args: string[] = [action, ...(target ? [target] : []), ...(value ? [value] : [])];
      const res = await runCmd('wpctl', args, { env: sanitizeEnv() });
      return { content: [{ type: 'text', text: res.stdout }], structuredContent: { output: res.stdout, code: res.code } };
    },
  });
  registerTool({
    name: 'media_control',
    description: 'Media control via playerctl.',
    inputSchema: z.object({ action: z.enum(['play', 'pause', 'next', 'previous', 'status']) }),
    handler: async (input: any) => {
      const { action } = input;
      const res = await runCmd('playerctl', [action], { env: sanitizeEnv() });
      return { content: [{ type: 'text', text: res.stdout }], structuredContent: { output: res.stdout, code: res.code } };
    },
  });
  registerTool({
    name: 'brightness',
    description: 'Screen brightness via brightnessctl.',
    inputSchema: z.object({ action: z.enum(['get', 'set']), value: z.string().optional() }),
    handler: async (input: any) => {
      const { action, value } = input;
      const args: string[] = [action, ...(value ? [value] : [])];
      const res = await runCmd('brightnessctl', args, { env: sanitizeEnv() });
      return { content: [{ type: 'text', text: res.stdout }], structuredContent: { output: res.stdout, code: res.code } };
    },
  });
  registerTool({
    name: 'network_info',
    description: 'Read-only network info (nmcli / ss).',
    inputSchema: z.object({}),
    annotations: { readOnlyHint: true },
    handler: async () => {
      const [nm, ss] = await Promise.all([
        runCmd('nmcli', ['device', 'status'], { env: sanitizeEnv() }).catch(() => ({ stdout: '', stderr: '', code: 1 })),
        runCmd('ss', ['-tlnp'], { env: sanitizeEnv() }).catch(() => ({ stdout: '', stderr: '', code: 1 })),
      ]);
      return { content: [{ type: 'text', text: `nmcli:\n${nm.stdout}\nss:\n${ss.stdout}` }], structuredContent: { nmcli: nm.stdout, ss: ss.stdout } };
    },
  });
  registerTool({
    name: 'bluetooth_info',
    description: 'Read-only bluetooth info (bluetoothctl).',
    inputSchema: z.object({}),
    annotations: { readOnlyHint: true },
    handler: async () => {
      const res = await runCmd('bluetoothctl', ['show'], { env: sanitizeEnv() });
      return { content: [{ type: 'text', text: res.stdout }], structuredContent: { output: res.stdout, code: res.code } };
    },
  });
  registerTool({
    name: 'power_status',
    description: 'Battery and power status.',
    inputSchema: z.object({}),
    annotations: { readOnlyHint: true },
    handler: async () => {
      const res = await runCmd('wpctl', ['status'], { env: sanitizeEnv() });
      return { content: [{ type: 'text', text: res.stdout }], structuredContent: { output: res.stdout, code: res.code } };
    },
  });
  registerTool({
    name: 'systemd_inhibit',
    description: 'Inhibit sleep/idle for long tasks (systemd-inhibit).',
    inputSchema: z.object({ what: z.string().default('idle:sleep'), who: z.string().default('my-mcp'), why: z.string().default('long running task') }),
    handler: async (input: any) => {
      const { what, who, why } = input;
      const res = await runCmd('systemd-inhibit', ['--what', what, '--who', who, '--why', why, 'sleep', '300'], { env: sanitizeEnv() });
      return { content: [{ type: 'text', text: `inhibited for 300s: ${res.stdout}` }], structuredContent: { code: res.code } };
    },
  });
  registerTool({
    name: 'system_power',
    description: 'Lock/logout/poweroff/reboot (HIGH RISK: explicit confirmation required).',
    inputSchema: z.object({ action: z.enum(['lock', 'logout', 'poweroff', 'reboot', 'suspend']) }),
    annotations: { destructiveHint: true },
    handler: async (input: any) => {
      checkEmergencyStop();
      const cfg = getCurrentConfig();
      if (!cfg.tools.elevation) throw new Error('system_power_disabled: requires tools.elevation=true');
      const { action } = input;
      const cmd = action === 'lock' ? 'hyprlock' : action === 'logout' ? 'loginctl' : 'systemctl';
      const args = action === 'logout' ? ['terminate-session'] : [action];
      const res = await runCmd(cmd, args, { env: sanitizeEnv() });
      return { content: [{ type: 'text', text: `executed ${action}\n${res.stdout}` }], structuredContent: { action, code: res.code }, isError: res.code !== 0 };
    },
  });
}

function checkPath(p: any, cfg: Config): void {
  const r = isPathAllowed(p, cfg);
  if (!r.allowed) throw new Error(`path_rejected: ${r.reason}`);
}

function osHomedir(): string {
  return process.env.HOME || require('node:os').homedir();
}
