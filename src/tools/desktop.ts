import { z } from 'zod';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { registerTool } from './registry.js';
import { isPathAllowed, isCommandAllowed, sanitizeEnv, checkEmergencyStop } from '../security.js';
import { getCurrentConfig, Config } from '../config.js';
import { runCmd } from './exec.js';

function hyprctl(args: string[]): Promise<{ stdout: string; stderr: string; code: number }> {
  return runCmd('hyprctl', args, { env: sanitizeEnv(), maxBuffer: 1024 * 1024 });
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
      const res = await hyprctl(['dispatch', dispatch, ...(arg ? [arg] : [])]);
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
    { name: 'screenshot_full', desc: 'Capture the full desktop and return the image without retaining a file.' },
    { name: 'screenshot_region', desc: 'Capture a user-selected region and return the image without retaining a file.' },
    { name: 'screenshot_window', desc: 'Capture the active window and return the image without retaining a file.' },
    { name: 'screenshot_monitor', desc: 'Capture the active monitor and return the image without retaining a file.' },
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
        if (d.name === 'screenshot_region') {
          const slurp = await runCmd('slurp', [], { env: sanitizeEnv(), timeout: 120000 });
          if (slurp.code !== 0 || !slurp.stdout.trim()) throw new Error('screenshot_cancelled_or_slurp_failed');
          grimArgs = ['-g', slurp.stdout.trim()];
        } else if (d.name === 'screenshot_window') {
          const aw = await hyprctl(['activewindow', '-j']);
          const win = JSON.parse(aw.stdout || '{}');
          if (!Array.isArray(win.at) || !Array.isArray(win.size)) throw new Error('no_active_window_geometry');
          grimArgs = ['-g', `${win.at[0]},${win.at[1]} ${win.size[0]}x${win.size[1]}`];
        } else if (d.name === 'screenshot_monitor') {
          const monitors = await hyprctl(['monitors', '-j']);
          const list = JSON.parse(monitors.stdout || '[]');
          const active = list.find((m: any) => m.focused) || list[0];
          if (!active?.name) throw new Error('no_active_monitor');
          grimArgs = ['-o', active.name];
        }
        try {
          const res = await runCmd('grim', [...grimArgs, file], { env: sanitizeEnv(), maxBuffer: 1024 * 1024 });
          if (res.code !== 0) throw new Error(`screenshot_failed: ${res.stderr || res.stdout}`);
          const data = fs.readFileSync(file).toString('base64');
          const monitors = await hyprctl(['monitors', '-j']); const monitorList = JSON.parse(monitors.stdout || '[]'); const focusedMonitor = monitorList.find((m: any) => m.focused) || monitorList[0] || null; return { content: [{ type: 'text', text: 'Screenshot captured in native monitor dimensions and returned in-memory; temporary file deleted. For pointer operations, use normalized coordinates 0..10000; do not reuse visually scaled preview pixel coordinates.' }, { type: 'image', data, mimeType: 'image/png' }], structuredContent: { temporaryFileDeleted: true, bytes: Buffer.from(data, 'base64').length, monitor: focusedMonitor ? { name: focusedMonitor.name, width: focusedMonitor.width, height: focusedMonitor.height, scale: focusedMonitor.scale, x: focusedMonitor.x, y: focusedMonitor.y } : null, coordinateMode: 'normalized-0..10000' } };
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
  // Normalized coordinates survive screenshot scaling in split-view UIs.
  const normalizedPoint = async (x: number, y: number) => {
    const monitors = await hyprctl(['monitors', '-j']);
    const list = JSON.parse(monitors.stdout || '[]');
    const monitor = list.find((m: any) => m.focused) || list[0];
    if (!monitor || !Number.isFinite(monitor.width) || !Number.isFinite(monitor.height)) throw new Error('monitor_geometry_unavailable');
    return {
      x: Math.round((monitor.x || 0) + (x / 10000) * Math.max(0, monitor.width - 1)),
      y: Math.round((monitor.y || 0) + (y / 10000) * Math.max(0, monitor.height - 1)),
      monitor: { name: monitor.name, width: monitor.width, height: monitor.height, scale: monitor.scale || 1 },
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
    description: 'Move pointer using normalized screenshot coordinates (0..10000). Mapped to focused monitor physical geometry, independent of screenshot scaling or split view.',
    inputSchema: z.object({ x: z.number().int().min(0).max(10000), y: z.number().int().min(0).max(10000) }),
    annotations: { destructiveHint: true, openWorldHint: true },
    handler: async ({ x, y }: any) => {
      const p = await normalizedPoint(x, y);
      await runInput(['mousemove', '--absolute', '-x', String(p.x), '-y', String(p.y)]);
      return { content: [{ type: 'text', text: `pointer moved normalized ${x},${y} -> physical ${p.x},${p.y}` }], structuredContent: { normalized: { x, y }, physical: { x: p.x, y: p.y }, monitor: p.monitor } };
    },
  });
  registerTool({
    name: 'mouse_click_at_normalized',
    description: 'Move and click atomically at normalized screenshot coordinates (0..10000), avoiding screenshot scaling and pointer movement races.',
    inputSchema: z.object({ x: z.number().int().min(0).max(10000), y: z.number().int().min(0).max(10000), button: z.enum(['left','right','middle']).default('left') }),
    annotations: { destructiveHint: true, openWorldHint: true },
    handler: async ({ x, y, button }: any) => {
      const p = await normalizedPoint(x, y);
      const code = button === 'left' ? '0xC0' : button === 'right' ? '0xC1' : '0xC2';
      await runInput(['mousemove', '--absolute', '-x', String(p.x), '-y', String(p.y)]);
      await runInput(['click', code]);
      return { content: [{ type: 'text', text: `${button} click normalized ${x},${y} -> physical ${p.x},${p.y}` }], structuredContent: { normalized: { x, y }, physical: { x: p.x, y: p.y }, monitor: p.monitor, button } };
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
      await runInput(['mousemove', '--absolute', '-x', String(x), '-y', String(y)]);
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
