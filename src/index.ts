// SPDX-License-Identifier: GPL-3.0-only
import { run } from './server.js';
import { loadConfig, CONFIG_PATH, AUDIT_PATH, ensureStateDirs } from './config.js';
import {
  ensureOAuthDirs, makeAuthorizationUrl, exchangeCode, refreshAccessToken, revokeTokens,
  readTokens, isTokenValid, generateCodeVerifier, generateCodeChallenge, randomToken,
} from './oauth.js';
import { setEmergencyStop } from './security.js';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

const VERSION = '1.0.0';

function printHelp(): void {
  console.log(`
my-mcp v${VERSION} - Full-control MCP server (Fedora + Hyprland + Node) with OAuth 2.0

Usage:
  my-mcp                      Run in stdio mode (default)
  my-mcp --mode http          Run Streamable HTTP on 127.0.0.1:31337 (for cloudflared tunnel)
  my-mcp --config <path>      Use a custom config file
  my-mcp --version            Print version
  my-mcp --help               Print this help

OAuth 2.0 (Authorization Code + PKCE + Refresh):
  my-mcp oauth authorize      Print the authorization URL to open in a browser
  my-mcp oauth token --code <code> --state <state> --verifier <verifier>
                              Exchange authorization code for tokens
  my-mcp oauth refresh        Refresh the access token
  my-mcp oauth revoke         Revoke stored tokens
  my-mcp oauth status         Show token validity status

ChatGPT / OpenAI custom connector (Streamable HTTP + OAuth 2.1):
  Server URL: https://mcp.example.com/mcp
  Authentication: OAuth (Dynamic Client Registration + PKCE S256)
  Consent page asks for consentKey from ~/.config/my-mcp/config.toml

Safety:
  my-mcp emergency-stop       Enable emergency stop (refuse all write/execute)
  my-mcp emergency-start      Disable emergency stop
  my-mcp doctor               Check dependencies, env, permissions

Config: ~/.config/my-mcp/config.toml
  Edit [server.oauth] to set clientId, clientSecret, redirectUri.
  For public exposure via Cloudflare Tunnel (mcp.example.com), set:
    redirectUri = "https://mcp.example.com/oauth/callback"
  Tunnel config (DNS only, cloudflared):
    ingress:
      - hostname: mcp.example.com
        service: http://127.0.0.1:31337
      - service: http_status:404
`);
}

async function cmdAuthorize(configPath: string): Promise<void> {
  const cfg = loadConfig(configPath);
  const { url, state } = makeAuthorizationUrl(cfg);
  console.log('=== OAuth Authorization ===');
  console.log('Open this URL in a browser (independent profile recommended):');
  console.log(url);
  console.log('');
  console.log('state (save for token exchange):', state);
  console.log('After approval, you will be redirected to the redirectUri with ?code=&state=.');
  console.log('Then run: my-mcp oauth token --code <code> --state <state> --verifier <code_verifier>');
}

async function cmdToken(configPath: string, code: string, state: string, verifier: string): Promise<void> {
  const cfg = loadConfig(configPath);
  ensureOAuthDirs();
  // derive code verifier from stored state if not provided
  let v = verifier;
  if (!v && state) {
    const p = path.join(os.homedir(), '.local', 'state', 'my-mcp', 'oauth', 'codes', `${state}.verifier`);
    try { v = JSON.parse(fs.readFileSync(p, 'utf8')).codeVerifier; } catch { /* ignore */ }
  }
  if (!v) throw new Error('code_verifier is required');
  const tokens = await exchangeCode(cfg, code, state, v);
  console.log('Tokens stored. access_token expires in', tokens.expires_in, 's');
  console.log('refresh_token present:', !!tokens.refresh_token);
}

async function cmdRefresh(configPath: string): Promise<void> {
  const cfg = loadConfig(configPath);
  const tokens = await refreshAccessToken(cfg);
  console.log('Token refreshed. expires in', tokens.expires_in, 's');
}

async function cmdRevoke(configPath: string): Promise<void> {
  const cfg = loadConfig(configPath);
  revokeTokens(cfg.server.oauth.clientId);
  console.log('Tokens revoked.');
}

async function cmdStatus(configPath: string): Promise<void> {
  const cfg = loadConfig(configPath);
  const tokens = readTokens(cfg.server.oauth.clientId);
  console.log('hasToken:', !!tokens);
  console.log('valid:', tokens ? isTokenValid(tokens) : false);
  if (tokens) console.log('scope:', tokens.scope, 'expiresIn:', tokens.expires_in, 's');
}

async function cmdDoctor(): Promise<void> {
  const checks: Array<{ name: string; ok: boolean; detail: string }> = [];
  const cmdExists = (cmd: string): boolean => {
    try { fs.accessSync(`/usr/bin/${cmd}`, fs.constants.X_OK); return true; } catch { return false; }
  };
  const home = require('node:os').homedir();
  const deps = ['grim', 'slurp', 'hyprctl', 'wtype', 'ydotool', 'wl-copy', 'wl-paste', 'tesseract', 'hyprpicker',
    'wpctl', 'playerctl', 'brightnessctl', 'nmcli', 'bluetoothctl', 'dnf', 'flatpak', 'systemctl', 'journalctl',
    'git', 'npm', 'node', 'rg', 'fd', 'patch', 'tar', 'zip', 'unzip', 'gio', 'notify-send', 'gtk-launch', 'man', 'tldr'];
  for (const d of deps) checks.push({ name: `dep:${d}`, ok: cmdExists(d) || cmdExists(`/${d}`), detail: d });
  checks.push({ name: 'env:HYPRLAND_INSTANCE_SIGNATURE', ok: !!process.env.HYPRLAND_INSTANCE_SIGNATURE, detail: process.env.HYPRLAND_INSTANCE_SIGNATURE ?? 'missing' });
  checks.push({ name: 'env:WAYLAND_DISPLAY', ok: !!process.env.WAYLAND_DISPLAY, detail: process.env.WAYLAND_DISPLAY ?? 'missing' });
  checks.push({ name: 'env:XDG_RUNTIME_DIR', ok: !!process.env.XDG_RUNTIME_DIR, detail: process.env.XDG_RUNTIME_DIR ?? 'missing' });
  checks.push({ name: 'config exists', ok: fs.existsSync(CONFIG_PATH), detail: CONFIG_PATH });
  checks.push({ name: 'audit dir', ok: fs.existsSync(path.dirname(AUDIT_PATH)), detail: path.dirname(AUDIT_PATH) });
  console.log('=== my-mcp doctor ===');
  for (const c of checks) {
    console.log(`${c.ok ? '✓' : '✗'} ${c.name}: ${c.detail}`);
  }
  const bad = checks.filter(c => !c.ok);
  if (bad.length) {
    console.log(`\n${bad.length} check(s) failed. Install missing deps (e.g. sudo dnf install -y ...).`);
    process.exitCode = 1;
  } else {
    console.log('\nAll checks passed.');
  }
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  let configPath = CONFIG_PATH;
  let mode: 'stdio' | 'http' | 'cli' = 'stdio';

  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--help' || a === '-h') { printHelp(); return; }
    if (a === '--version' || a === '-V') { console.log(VERSION); return; }
    if (a === '--config' && args[i + 1]) { configPath = args[++i]; continue; }
    if (a === '--mode' && args[i + 1]) { mode = args[++i] as 'http'; continue; }
    if (a === 'serve') { mode = 'http'; continue; }
    if (a === 'oauth') {
      const sub = args[++i];
      if (sub === 'authorize') { await cmdAuthorize(configPath); return; }
      if (sub === 'token') {
        let code = '', state = '', verifier = '';
        for (let j = i + 1; j < args.length; j++) {
          if (args[j] === '--code') code = args[++j];
          else if (args[j] === '--state') state = args[++j];
          else if (args[j] === '--verifier') verifier = args[++j];
        }
        await cmdToken(configPath, code, state, verifier);
        return;
      }
      if (sub === 'refresh') { await cmdRefresh(configPath); return; }
      if (sub === 'revoke') { await cmdRevoke(configPath); return; }
      if (sub === 'status') { await cmdStatus(configPath); return; }
      console.log('unknown oauth subcommand'); printHelp(); return;
    }
    if (a === 'emergency-stop') { setEmergencyStop(true); console.log('emergency stop enabled'); return; }
    if (a === 'emergency-start') { setEmergencyStop(false); console.log('emergency stop disabled'); return; }
    if (a === 'doctor') { await cmdDoctor(); return; }
  }

  ensureStateDirs();
  await run(mode as 'stdio' | 'http');
}

main().catch((e) => {
  console.error('[my-mcp] fatal:', e.message);
  process.exit(1);
});
