// SPDX-License-Identifier: GPL-3.0-only
import { readFileSync, existsSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { AUDIT_PATH, CONFIG_PATH, getCurrentConfig } from './config.js';

export interface Resource {
  uri: string;
  name: string;
  description: string;
  mimeType?: string;
}

export function listResources(): Resource[] {
  const resources: Resource[] = [
    { uri: 'my-mcp://config', name: 'MCP config', description: 'Current server configuration (redacted)', mimeType: 'application/json' },
    { uri: 'my-mcp://audit', name: 'Audit log', description: 'Recent audit log entries', mimeType: 'application/json' },
    { uri: 'my-mcp://system/info', name: 'System info', description: 'CPU, memory, disk, distro', mimeType: 'application/json' },
    { uri: 'my-mcp://hypr/active-window', name: 'Active window', description: 'Current Hyprland active window', mimeType: 'application/json' },
    { uri: 'my-mcp://hypr/workspaces', name: 'Workspaces', description: 'Hyprland workspaces', mimeType: 'application/json' },
    { uri: 'my-mcp://clipboard', name: 'Clipboard', description: 'Current clipboard contents', mimeType: 'text/plain' },
    { uri: 'my-mcp://oauth/status', name: 'OAuth token status', description: 'Whether a valid access token exists', mimeType: 'application/json' },
  ];
  return resources;
}

export async function readResource(uri: string): Promise<{ contents: Array<{ uri: string; mimeType: string; text: string }> }> {
  const cfg = getCurrentConfig();
  switch (uri) {
    case 'my-mcp://config': {
      const redacted = {
        server: { mode: cfg.server.mode, httpHost: cfg.server.httpHost, httpPort: cfg.server.httpPort, oauth: { enabled: cfg.server.oauth.enabled, hasClientSecret: !!cfg.server.oauth.clientSecret, scope: cfg.server.oauth.scope } },
        paths: { allow: cfg.paths.allow, deny: cfg.paths.deny },
        tools: cfg.tools,
        limits: cfg.limits,
      };
      return { contents: [{ uri, mimeType: 'application/json', text: JSON.stringify(redacted, null, 2) }] };
    }
    case 'my-mcp://audit': {
      let text = '[]';
      if (existsSync(AUDIT_PATH)) {
        const lines = readFileSync(AUDIT_PATH, 'utf8').split('\n').filter(Boolean).slice(-50);
        text = '[' + lines.join(',\n') + ']';
      }
      return { contents: [{ uri, mimeType: 'application/json', text }] };
    }
    case 'my-mcp://system/info': {
      return { contents: [{ uri, mimeType: 'application/json', text: JSON.stringify({ platform: process.platform, arch: process.arch, node: process.version, cwd: process.cwd(), homedir }, null, 2) }] };
    }
    case 'my-mcp://hypr/active-window':
    case 'my-mcp://hypr/workspaces':
    case 'my-mcp://hypr/monitors':
    case 'my-mcp://hypr/clients': {
      const { execFile } = await import('node:child_process');
      const { promisify } = await import('node:util');
      const exec = promisify(execFile);
      const arg = uri === 'my-mcp://hypr/clients' ? 'clients' : uri === 'my-mcp://hypr/monitors' ? 'monitors' : uri === 'my-mcp://hypr/workspaces' ? 'workspaces' : 'activewindow';
      let text = 'hyprctl not available';
      try {
        const { stdout } = await exec('hyprctl', [arg, '-j'], { env: { PATH: '/usr/bin:/bin' }, maxBuffer: 1024 * 1024 });
        text = stdout;
      } catch { /* keep fallback */ }
      return { contents: [{ uri, mimeType: 'application/json', text }] };
    }
    case 'my-mcp://clipboard': {
      let text = '';
      try {
        const { execFile } = await import('node:child_process');
        const { promisify } = await import('node:util');
        const exec = promisify(execFile);
        const { stdout } = await exec('wl-paste', ['--type', 'text/plain;charset=utf-8'], { env: { PATH: '/usr/bin:/bin' }, maxBuffer: 1024 * 1024 });
        text = stdout;
      } catch { text = '[clipboard unavailable]'; }
      return { contents: [{ uri, mimeType: 'text/plain', text }] };
    }
    case 'my-mcp://oauth/status': {
      const { readTokens, isTokenValid } = await import('./oauth.js');
      const tokens = readTokens(cfg.server.oauth.clientId);
      const status = { hasToken: !!tokens, valid: tokens ? isTokenValid(tokens) : false, scope: tokens?.scope, createdAt: tokens?.created_at };
      return { contents: [{ uri, mimeType: 'application/json', text: JSON.stringify(status, null, 2) }] };
    }
    default:
      throw new Error(`unknown_resource: ${uri}`);
  }
}
