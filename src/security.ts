// SPDX-License-Identifier: GPL-3.0-only
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { Config } from './config.js';

let emergencyStop = false;

export function setEmergencyStop(v: boolean): void {
  emergencyStop = v;
}

export function isEmergencyStopped(): boolean {
  return emergencyStop || fs.existsSync(process.env['MY_MCP_EMERGENCY_STOP'] || '');
}

export function checkEmergencyStop(): void {
  if (isEmergencyStopped()) {
    throw new Error('EMERGENCY_STOP_ACTIVE: all write/execute tools are refused. Remove the emergency stop file or unset MY_MCP_EMERGENCY_STOP.');
  }
}

// ---------- Path sandbox ----------

function homeDir(): string {
  return process.env.HOME || os.homedir();
}

function resolveReal(p: string): string {
  try {
    return fs.realpathSync(p);
  } catch {
    // path may not exist yet; resolve lexically
    return path.resolve(p);
  }
}

export function isPathAllowed(p: string, cfg: Config): { allowed: boolean; reason?: string } {
  const expanded = p.startsWith('~') ? path.join(homeDir(), p.slice(1)) : p;
  const abs = path.resolve(expanded);
  const real = resolveReal(abs);

  // reject .. traversal
  if (abs.includes('..') || real.includes('..')) {
    return { allowed: false, reason: 'path_traversal: .. components are rejected' };
  }

  // deny list
  for (const deny of cfg.paths.deny) {
    const dAbs = path.resolve(deny.startsWith('~') ? path.join(homeDir(), deny.slice(1)) : deny);
    const dReal = resolveReal(dAbs);
    if (real === dReal || real.startsWith(dReal + path.sep) || abs.startsWith(dAbs + path.sep)) {
      return { allowed: false, reason: `denied_path: ${deny}` };
    }
  }

  // allow list (if non-empty, restrict)
  if (cfg.paths.allow.length > 0) {
    let matched = false;
    for (const allow of cfg.paths.allow) {
      const aAbs = path.resolve(allow.startsWith('~') ? path.join(homeDir(), allow.slice(1)) : allow);
      const aReal = resolveReal(aAbs);
      if (real === aReal || real.startsWith(aReal + path.sep) || abs.startsWith(aAbs + path.sep)) {
        matched = true;
        break;
      }
    }
    if (!matched) {
      return { allowed: false, reason: 'path_not_allowed: outside allow list' };
    }
  }

  return { allowed: true };
}

// ---------- Command policy ----------

const DANGEROUS_PATTERNS = [
  /\bsudo\b/,
  /\brm\s+-r[rf]/,
  /\bcurl\s*[^|]*\|\s*sh\b/,
  /\bcurl\s*\|.*sh\b/,
  /\bwget\s*[^|]*\|\s*sh\b/,
  /\bdd\s/,
  /\bmkfs\b/,
  /\bchmod\s+-R/,
];

export function isCommandAllowed(cmd: string, args: string[], cfg: Config): { allowed: boolean; reason?: string } {
  const full = [cmd, ...args].join(' ');

  // elevation denied unless explicitly enabled
  if (/\bsudo\b/.test(full) || /^pkexec$/.test(cmd) || /^doas$/.test(cmd)) {
    if (!cfg.tools.elevation) {
      return { allowed: false, reason: 'elevation_denied: sudo/pkexec/doas require tools.elevation=true' };
    }
  }

  for (const pat of DANGEROUS_PATTERNS) {
    if (pat.test(full)) {
      return { allowed: false, reason: `dangerous_pattern: ${pat.source}` };
    }
  }

  // deny list exact prefixes
  for (const deny of cfg.commands.deny) {
    if (full.startsWith(deny)) {
      return { allowed: false, reason: `denied_command_prefix: ${deny}` };
    }
  }

  // allow list (if non-empty, cmd must match)
  if (cfg.commands.allow.length > 0) {
    const matched = cfg.commands.allow.some((a) => full.startsWith(a) || cmd === a);
    if (!matched) {
      return { allowed: false, reason: 'command_not_allowed: outside allow list' };
    }
  }

  return { allowed: true };
}

// ---------- Audit log ----------

export function auditLog(tool: string, params: unknown, result: unknown, exitCode?: number): void {
  try {
    const dir = path.dirname(require('./config.js').AUDIT_PATH);
    fs.mkdirSync(dir, { recursive: true });
    const entry = {
      ts: new Date().toISOString(),
      tool,
      params: redact(params),
      result: redact(result),
      exitCode,
    };
    fs.appendFileSync(require('./config.js').AUDIT_PATH, JSON.stringify(entry) + '\n');
  } catch {
    // best-effort audit
  }
}

function redact(v: unknown): unknown {
  if (v === null || v === undefined) return v;
  if (typeof v === 'string') {
    return v.replace(/(token|secret|password|api[_-]?key|Authorization)\s*[:=]\s*[\S]+/gi, '$1=[REDACTED]');
  }
  if (Array.isArray(v)) return v.map(redact);
  if (typeof v === 'object') {
    const o: Record<string, unknown> = {};
    for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
      o[k] = /token|secret|password|key/i.test(k) ? '[REDACTED]' : redact(val);
    }
    return o;
  }
  return v;
}

// ---------- Environment sanitization ----------

const ENV_ALLOWLIST = [
  'PATH', 'HOME', 'USER', 'LANG', 'LC_ALL', 'LC_CTYPE', 'TERM',
  'DISPLAY', 'WAYLAND_DISPLAY', 'HYPRLAND_INSTANCE_SIGNATURE', 'XDG_RUNTIME_DIR',
  'XDG_CURRENT_DESKTOP', 'DBUS_SESSION_BUS_ADDRESS', 'NODE_ENV',
];

export function sanitizeEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const k of ENV_ALLOWLIST) {
    if (process.env[k] !== undefined) env[k] = process.env[k];
  }
  for (const [k, v] of Object.entries(extra)) {
    if (ENV_ALLOWLIST.includes(k) || /^MY_MCP_/.test(k)) {
      env[k] = v;
    }
  }
  return env;
}

// ---------- Secrets (libsecret / env) ----------

export function getSecret(key: string): string | null {
  // prefer env var injected by operator, never log it
  return process.env[`MY_MCP_SECRET_${key.replace(/[^A-Z0-9_]/gi, '_').toUpperCase()}`] ?? null;
}
