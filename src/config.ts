// SPDX-License-Identifier: GPL-3.0-only
import fs from 'node:fs';
import path from 'node:path';
import toml from 'toml';
import { z } from 'zod';

export const CONFIG_DIR = path.join(process.env.HOME || require('node:os').homedir(), '.config', 'my-mcp');
export const CONFIG_PATH = path.join(CONFIG_DIR, 'config.toml');
export const AUDIT_PATH = path.join(process.env.HOME || require('node:os').homedir(), '.local', 'state', 'my-mcp', 'audit.jsonl');
export const EMERGENCY_STOP_PATH = path.join(CONFIG_DIR, 'emergency.stop');

export const ConfigSchema = z.object({
  server: z.object({
    mode: z.enum(['stdio', 'http']).default('stdio'),
    httpHost: z.string().default('127.0.0.1'),
    httpPort: z.number().int().positive().default(31337),
    oauth: z.object({
      enabled: z.boolean().default(true),
      clientId: z.string().min(1),
      clientSecret: z.string().min(1),
      redirectUri: z.string().url(),
      authorizeUrl: z.string().url().optional(),
      tokenUrl: z.string().url().optional(),
      scope: z.string().default('mcp:all'),
      consentKey: z.string().optional(),
    }),
  }),
  paths: z.object({
    allow: z.array(z.string()).default([process.env.HOME || '/']),
    deny: z.array(z.string()).default([
      '~/.ssh', '~/.gnupg', '~/.config/**/*credential*', '~/.config/**/*secret*',
      '~/.aws', '~/.azure', '~/.gcp', '~/.config/google-chrome',
      '~/.config/Chromium', '~/.mozilla', '~/.config/microsoft-edge',
    ]),
  }),
  commands: z.object({
    allow: z.array(z.string()).default([]),
    deny: z.array(z.string()).default(['sudo', 'rm -rf', 'curl|sh', 'curl | sh', 'dd ', 'mkfs', 'chmod -R']),
  }),
  tools: z.object({
    groups: z.record(z.boolean()).default({
      terminal: true, filesystem: true, git: true, dev: true,
      browser: true, desktop: true, system: true, productivity: true,
    }),
    inputSimulation: z.boolean().default(false),
    elevation: z.boolean().default(false),
    destructive: z.boolean().default(false),
  }),
  limits: z.object({
    timeoutMs: z.number().int().positive().default(120000),
    maxOutputBytes: z.number().int().positive().default(1024 * 1024),
    maxConcurrency: z.number().int().positive().default(16),
  }),
});

export type Config = z.infer<typeof ConfigSchema>;

export let currentConfig: Config | null = null;
export function setCurrentConfig(c: Config): void { currentConfig = c; }
export function getCurrentConfig(): Config { if (!currentConfig) throw new Error('config not loaded'); return currentConfig; }

function expandHome(p: string): string {
  if (p.startsWith('~')) {
    const home = process.env.HOME || require('node:os').homedir();
    return path.join(home, p.slice(1));
  }
  return p;
}

export function loadConfig(configPath: string = CONFIG_PATH): Config {
  let raw: string;
  if (!fs.existsSync(configPath)) {
    const example = path.join(path.dirname(require.main?.filename || ''), '..', 'config.toml.example');
    raw = fs.existsSync(example) ? fs.readFileSync(example, 'utf8') : '';
  } else {
    raw = fs.readFileSync(configPath, 'utf8');
  }

  const parsed = toml.parse(raw);
  // expand ~ in path arrays
  const normalizePaths = (arr: unknown[]): string[] =>
    (arr as string[]).map(expandHome);

  const oauth = parsed.server?.oauth || {};
  const norm = {
    ...parsed,
    server: { ...(parsed.server || {}), oauth: {
      ...oauth,
      clientSecret: process.env.MY_MCP_CLIENT_SECRET || oauth.clientSecret,
      consentKey: process.env.MY_MCP_CONSENT_KEY || oauth.consentKey,
    }},
    paths: {
      allow: normalizePaths(parsed.paths?.allow || []),
      deny: normalizePaths(parsed.paths?.deny || []),
    },
  };
  return ConfigSchema.parse(norm);
}

export function saveConfig(config: Config, configPath: string = CONFIG_PATH): void {
  fs.mkdirSync(CONFIG_DIR, { recursive: true });
  fs.writeFileSync(configPath, (toml as any).stringify(config), 'utf8');
}

export function ensureStateDirs(): void {
  fs.mkdirSync(CONFIG_DIR, { recursive: true });
  fs.mkdirSync(path.dirname(AUDIT_PATH), { recursive: true });
}
