// SPDX-License-Identifier: GPL-3.0-only
import { z } from 'zod';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { registerTool } from './registry.js';
import { isPathAllowed, isCommandAllowed, sanitizeEnv, checkEmergencyStop } from '../security.js';
import { getCurrentConfig } from '../config.js';
import { runCmd } from './exec.js';

export function registerSystemTools(): void {
  registerTool({
    name: 'system_info',
    description: 'CPU, memory, disk, load, kernel, distro, uptime.',
    inputSchema: z.object({}),
    annotations: { readOnlyHint: true },
    handler: async () => {
      const uname = await runCmd('uname', ['-a'], { env: sanitizeEnv() });
      let uptimeOut = '', meminfoOut = '', osRelease = '';
      try { uptimeOut = (await fs.promises.readFile('/proc/uptime', 'utf8')).toString(); } catch { /* */ }
      try { meminfoOut = (await fs.promises.readFile('/proc/meminfo', 'utf8')).toString(); } catch { /* */ }
      try { osRelease = (await fs.promises.readFile('/etc/os-release', 'utf8')).toString(); } catch { /* */ }
      const totalmem = os.totalmem();
      const freemem = os.freemem();
      return {
        content: [{ type: 'text', text: `uname: ${uname.stdout}\nuptime: ${uptimeOut}\nos-release: ${osRelease.slice(0, 500)}\nmemory: total=${totalmem} free=${freemem} used=${totalmem - freemem}\ncpus: ${os.cpus().length} (${os.cpus()[0]?.model ?? 'unknown'})\nplatform: ${os.platform()} arch=${os.arch()}` }],
        structuredContent: { uname: uname.stdout, uptime: uptimeOut, osRelease: osRelease.slice(0, 500), memory: { total: totalmem, free: freemem, used: totalmem - freemem }, cpus: os.cpus().length, platform: os.platform(), arch: os.arch() },
      };
    },
  });

  registerTool({
    name: 'process_top',
    description: 'Process list sorted by CPU/memory.',
    inputSchema: z.object({ sort: z.enum(['cpu', 'mem']).default('cpu'), limit: z.number().int().positive().default(20) }),
    annotations: { readOnlyHint: true },
    handler: async (input: any) => {
      const { sort, limit } = input;
      const res = await runCmd('ps', ['-eo', 'pid,pcpu,pmem,comm', `--sort=-${sort === 'mem' ? 'pmem' : 'pcpu'}`, '--no-headers'], { env: sanitizeEnv(), maxBuffer: 1024 * 1024 });
      const lines = res.stdout.split('\n').filter(Boolean).slice(0, limit);
      return { content: [{ type: 'text', text: lines.join('\n') }], structuredContent: { processes: lines } };
    },
  });

  registerTool({
    name: 'disk_usage',
    description: 'Disk usage.',
    inputSchema: z.object({ path: z.string().default('/') }),
    annotations: { readOnlyHint: true },
    handler: async (input: any) => {
      const { path: target } = input;
      const cfg = getCurrentConfig();
      const r = isPathAllowed(target, cfg);
      if (!r.allowed) throw new Error(`path_rejected: ${r.reason}`);
      const res = await runCmd('df', ['-h', target], { env: sanitizeEnv() });
      return { content: [{ type: 'text', text: res.stdout }], structuredContent: { df: res.stdout, code: res.code } };
    },
  });

  registerTool({
    name: 'journal_query',
    description: 'journalctl query (unit, time, priority, limited lines).',
    inputSchema: z.object({ unit: z.string().optional(), since: z.string().optional(), until: z.string().optional(), priority: z.string().optional(), lines: z.number().int().positive().default(100) }),
    annotations: { readOnlyHint: true },
    handler: async (input: any) => {
      const { unit, since, until, priority, lines } = input;
      const args: string[] = ['-n', String(lines), '--no-pager'];
      if (unit) args.push('-u', unit);
      if (since) args.push('--since', since);
      if (until) args.push('--until', until);
      if (priority) args.push('-p', priority);
      const res = await runCmd('journalctl', args, { env: sanitizeEnv(), maxBuffer: 1024 * 1024 });
      return { content: [{ type: 'text', text: res.stdout }], structuredContent: { journal: res.stdout, code: res.code } };
    },
  });

  registerTool({
    name: 'systemd_status',
    description: 'systemd unit status (--user preferred).',
    inputSchema: z.object({ unit: z.string(), user: z.boolean().default(true) }),
    annotations: { readOnlyHint: true },
    handler: async (input: any) => {
      const { unit, user } = input;
      const args = [user ? '--user' : '--system', 'status', unit, '--no-pager', '-n', '50'];
      const res = await runCmd('systemctl', args, { env: sanitizeEnv() });
      return { content: [{ type: 'text', text: res.stdout }], structuredContent: { status: res.stdout, code: res.code } };
    },
  });

  registerTool({
    name: 'systemd_list_units',
    description: 'List systemd units (--user preferred).',
    inputSchema: z.object({ user: z.boolean().default(true), type: z.string().optional() }),
    annotations: { readOnlyHint: true },
    handler: async (input: any) => {
      const { user, type } = input;
      const args = [user ? '--user' : '--system', 'list-units', '--no-pager', '--no-legend'];
      if (type) args.push('--type', type);
      const res = await runCmd('systemctl', args, { env: sanitizeEnv() });
      return { content: [{ type: 'text', text: res.stdout }], structuredContent: { units: res.stdout, code: res.code } };
    },
  });

  registerTool({
    name: 'systemd_control',
    description: 'start/stop/restart/enable/disable (HIGH RISK: explicit confirmation).',
    inputSchema: z.object({ action: z.enum(['start', 'stop', 'restart', 'enable', 'disable']), unit: z.string(), user: z.boolean().default(true) }),
    annotations: { destructiveHint: true },
    handler: async (input: any) => {
      checkEmergencyStop();
      const cfg = getCurrentConfig();
      if (!cfg.tools.elevation) throw new Error('systemd_control_disabled: requires tools.elevation=true');
      const { action, unit, user } = input;
      const args = [user ? '--user' : '--system', action, unit];
      const res = await runCmd('systemctl', args, { env: sanitizeEnv() });
      return { content: [{ type: 'text', text: `systemctl ${action} ${unit}: code=${res.code}\n${res.stdout}\n${res.stderr}` }], structuredContent: { code: res.code, stdout: res.stdout, stderr: res.stderr }, isError: res.code !== 0 };
    },
  });

  registerTool({
    name: 'dnf_query',
    description: 'dnf search/info/list-installed (read-only).',
    inputSchema: z.object({ action: z.enum(['search', 'info', 'list-installed']), pkg: z.string() }),
    annotations: { readOnlyHint: true },
    handler: async (input: any) => {
      const { action, pkg } = input;
      const args: string[] = [];
      if (action === 'search') args.push('search', pkg);
      else if (action === 'info') args.push('info', pkg);
      else args.push('list', 'installed', pkg);
      const res = await runCmd('dnf', args, { env: sanitizeEnv() });
      return { content: [{ type: 'text', text: res.stdout }], structuredContent: { output: res.stdout, code: res.code } };
    },
  });

  registerTool({
    name: 'dnf_install_remove',
    description: 'dnf install/remove/upgrade (HIGH RISK: explicit confirmation).',
    inputSchema: z.object({ action: z.enum(['install', 'remove', 'upgrade']), pkg: z.string() }),
    annotations: { destructiveHint: true },
    handler: async (input: any) => {
      checkEmergencyStop();
      const cfg = getCurrentConfig();
      if (!cfg.tools.destructive) throw new Error('dnf_write_disabled: requires tools.destructive=true');
      const { action, pkg } = input;
      const res = await runCmd('dnf', [action, '-y', pkg], { env: sanitizeEnv() });
      return { content: [{ type: 'text', text: `dnf ${action} ${pkg}: code=${res.code}\n${res.stdout}\n${res.stderr}` }], structuredContent: { code: res.code, stdout: res.stdout, stderr: res.stderr }, isError: res.code !== 0 };
    },
  });

  registerTool({
    name: 'flatpak_query',
    description: 'Flatpak query (read-only).',
    inputSchema: z.object({ pkg: z.string() }),
    annotations: { readOnlyHint: true },
    handler: async (input: any) => {
      const { pkg } = input;
      const res = await runCmd('flatpak', ['search', pkg], { env: sanitizeEnv() });
      return { content: [{ type: 'text', text: res.stdout }], structuredContent: { output: res.stdout, code: res.code } };
    },
  });

  registerTool({
    name: 'selinux_status',
    description: 'SELinux status and AVC audit (read-only).',
    inputSchema: z.object({}),
    annotations: { readOnlyHint: true },
    handler: async () => {
      const sestatus = await runCmd('sestatus', [], { env: sanitizeEnv() }).catch(() => ({ stdout: '', stderr: '', code: 1 }));
      const avc = await runCmd('ausearch', ['-m', 'avc', '-i'], { env: sanitizeEnv() }).catch(() => ({ stdout: '', stderr: '', code: 1 }));
      return { content: [{ type: 'text', text: `sestatus:\n${sestatus.stdout}\navc:\n${avc.stdout}` }], structuredContent: { sestatus: sestatus.stdout, avc: avc.stdout } };
    },
  });

  registerTool({
    name: 'dconf_read',
    description: 'Read dconf/gsettings (read-only).',
    inputSchema: z.object({ path: z.string(), key: z.string().optional() }),
    annotations: { readOnlyHint: true },
    handler: async (input: any) => {
      const { path: dpath, key } = input;
      const args = key ? ['get', dpath, key] : ['read', dpath];
      const res = await runCmd('dconf', args, { env: sanitizeEnv() });
      return { content: [{ type: 'text', text: res.stdout }], structuredContent: { output: res.stdout, code: res.code } };
    },
  });

  registerTool({
    name: 'dconf_write',
    description: 'Write dconf/gsettings (HIGH RISK: explicit confirmation).',
    inputSchema: z.object({ path: z.string(), key: z.string(), value: z.string() }),
    annotations: { destructiveHint: true },
    handler: async (input: any) => {
      checkEmergencyStop();
      const cfg = getCurrentConfig();
      if (!cfg.tools.destructive) throw new Error('dconf_write_disabled: requires tools.destructive=true');
      const { path: dpath, key, value } = input;
      const res = await runCmd('dconf', ['write', dpath, key, value], { env: sanitizeEnv() });
      return { content: [{ type: 'text', text: `dconf write: code=${res.code}\n${res.stderr}` }], structuredContent: { code: res.code }, isError: res.code !== 0 };
    },
  });
}
