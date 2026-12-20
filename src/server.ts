import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  ListResourcesRequestSchema,
  ReadResourceRequestSchema,
  ListPromptsRequestSchema,
  GetPromptRequestSchema,
  ErrorCode,
  McpError,
} from '@modelcontextprotocol/sdk/types.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { zodToJsonSchema } from 'zod-to-json-schema';
import { Config, loadConfig, ensureStateDirs, setCurrentConfig } from './config.js';
import { checkEmergencyStop, auditLog } from './security.js';
import {
  validateAccessToken,
  revokeTokens,
  wellKnownAuthorizationServer,
  wellKnownProtectedResource,
  ensureOAuthDirs,
  registerClient,
  findClient,
  isAllowedRedirectUri,
  issueAuthorizationCode,
  tokenRequest,
  revokeTokenRequest,
  introspectToken,
  AccessTokenInfo,
} from './oauth.js';
import { callTool, listToolDefs } from './tools/registry.js';
import { registerAllTools } from './tools/index.js';
import { listResources, readResource } from './resources.js';
import { listPrompts, getPrompt } from './prompts.js';

let cfg: Config;
export function getConfig(): Config { return cfg; }

const SUPPORTED_PROTOCOL_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];
const ICON_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64'
);

function jsonRpcError(code: number, message: string, data?: unknown): never {
  throw new McpError(code as ErrorCode, message, data);
}

class UnauthorizedError extends Error {
  constructor(message: string) { super(message); this.name = 'UnauthorizedError'; }
}

function requireBearer(req: http.IncomingMessage): AccessTokenInfo {
  if (!cfg.server.oauth.enabled) {
    return { client_id: 'anonymous', scope: cfg.server.oauth.scope, expires_at: Math.floor(Date.now() / 1000) + 3600 };
  }
  const auth = req.headers['authorization'] || '';
  const bearer = /^Bearer\s+/i.test(auth) ? auth.replace(/^Bearer\s+/i, '').trim() : '';
  if (!bearer) throw new UnauthorizedError('missing Bearer token');
  const info = validateAccessToken(cfg, bearer);
  if (!info) throw new UnauthorizedError('invalid or expired Bearer token');
  return info;
}

async function handleMcpMessage(message: any): Promise<any | null> {
  const { method, params, id, jsonrpc } = message ?? {};
  const isNotification = id === undefined || id === null || (typeof method === 'string' && method.startsWith('notifications/'));
  try {
    if (typeof method !== 'string') {
      return id === undefined ? null : { jsonrpc: '2.0', id, error: { code: ErrorCode.InvalidRequest, message: 'method is required' } };
    }
    switch (method) {
      case 'initialize': {
        const requested = typeof params?.protocolVersion === 'string' ? params.protocolVersion : '';
        const protocolVersion = SUPPORTED_PROTOCOL_VERSIONS.includes(requested) ? requested : '2025-06-18';
        return {
          jsonrpc: '2.0', id,
          result: {
            protocolVersion,
            capabilities: {
              tools: { listChanged: false },
              resources: { subscribe: false, listChanged: false },
              prompts: { listChanged: false },
              logging: {},
            },
            serverInfo: { name: 'my-mcp', version: '1.0.0', title: 'my-mcp (Fedora + Hyprland full control)' },
            instructions:
              'Full-control MCP server for the owner\'s Fedora + Hyprland workstation. ' +
              'Prefer read-only tools before modifying state; destructive/system/input tools are gated by server config and may require owner confirmation. ' +
              'Use run_command for one-off shell commands, filesystem tools for file edits, git tools for repositories, browser_* for Chrome, and desktop/system tools for Hyprland and host control. Do not switch workspaces for routine browser tasks. Before launching Chrome call browser_status and inspect hypr_clients; if a Chrome window exists, reuse it. If none exists, call chrome_ensure once, then wait for the extension bridge; never launch a second Chrome instance/window to continue the same task. Browser operations must use browser_* DOM/accessibility APIs and browser_screenshot; never use ydotool mouse/keyboard simulation for web tasks. browser_screenshot returns the complete visible viewport and native image plus viewportWidth/viewportHeight/devicePixelRatio metadata; chat preview scaling must never be used as raw pixel coordinates. For coordinate-based web clicks use browser_click_at_normalized (0..10000) which performs DOM hit-testing in CSS viewport coordinates without moving the physical pointer. Prefer CSS selectors and accessibility snapshots over coordinates. For native desktop screenshots, screenshot_window returns the complete active/tiled window with its bounds; coordinate clicks and moves must use scope=\"window\" so normalized 0..10000 points map to that same window, not the whole monitor. screenshot_monitor pairs with scope=\"monitor\" and screenshot_full pairs with scope=\"desktop\". Never use scaled chat-preview pixels as raw coordinates. Never grab, disable, suppress, or intercept your physical keyboard, touchpad, or mouse; never install an evdev grab. Do not claim exclusive input ownership. Desktop ydotool input is global and may race with the the owner physical input, so use it only when explicitly required for native GUI work and tell the user before doing so. Keep the the owner existing workspace and windows intact.',
          },
        };
      }
      case 'notifications/initialized':
      case 'notifications/cancelled':
      case 'notifications/progress':
        return null;
      case 'ping':
        return { jsonrpc: '2.0', id, result: {} };
      case 'tools/list':
        return { jsonrpc: '2.0', id, result: { tools: listToolDefs().map((d) => ({
          name: d.name,
          description: d.description,
          inputSchema: zodToJsonSchema(d.inputSchema as any, { $refStrategy: 'none' }) ?? { type: 'object', properties: {} },
          ...(d.annotations ? { annotations: d.annotations } : {}),
        })) } };
      case 'tools/call': {
        checkEmergencyStop();
        const name = params?.name as string;
        const result = await callTool(name, params?.arguments ?? {});
        return { jsonrpc: '2.0', id, result };
      }
      case 'resources/list':
        return { jsonrpc: '2.0', id, result: { resources: listResources() } };
      case 'resources/read': {
        const result = await readResource(params?.uri as string);
        return { jsonrpc: '2.0', id, result };
      }
      case 'resources/templates/list':
        return { jsonrpc: '2.0', id, result: { resourceTemplates: [] } };
      case 'prompts/list':
        return { jsonrpc: '2.0', id, result: { prompts: listPrompts() } };
      case 'prompts/get': {
        const result = await getPrompt(params?.name as string, params?.arguments ?? {});
        return { jsonrpc: '2.0', id, result };
      }
      default:
        if (isNotification) return null;
        jsonRpcError(ErrorCode.MethodNotFound, `unknown method: ${method}`);
    }
  } catch (e: any) {
    if (isNotification) return null;
    if (e instanceof McpError) {
      return { jsonrpc: '2.0', id, error: { code: e.code, message: e.message, data: e.data } };
    }
    return { jsonrpc: '2.0', id, error: { code: ErrorCode.InternalError, message: String(e?.message ?? e) } };
  }
}

// ---------- HTTP helpers ----------

async function readBody(req: http.IncomingMessage, limit = 4 * 1024 * 1024): Promise<string> {
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buf.length;
    if (size > limit) throw new Error('request body too large');
    chunks.push(buf);
  }
  return Buffer.concat(chunks).toString('utf8');
}

function escapeHtml(s: unknown): string {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function htmlPage(title: string, body: string): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)}</title>
<style>
  body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; background:#0f172a; color:#e2e8f0; margin:0; padding:40px 16px; }
  .card { max-width: 480px; margin: 0 auto; background:#1e293b; border:1px solid #334155; border-radius:14px; padding:28px; box-shadow:0 18px 50px rgba(0,0,0,.35); }
  h1 { font-size: 20px; margin: 0 0 6px; }
  p { line-height: 1.5; color:#cbd5e1; font-size: 14px; }
  code { background:#0f172a; border:1px solid #334155; padding:2px 6px; border-radius:6px; font-size: 12px; word-break: break-all; }
  .meta { background:#0f172a; border:1px solid #334155; border-radius:10px; padding:12px 14px; margin:16px 0; font-size:13px; }
  .meta div { margin:4px 0; }
  label { display:block; font-size:13px; color:#cbd5e1; margin:14px 0 6px; }
  input[type=password] { width:100%; box-sizing:border-box; padding:10px 12px; border-radius:8px; border:1px solid #475569; background:#0f172a; color:#f8fafc; font-size:15px; }
  .actions { display:flex; gap:10px; margin-top:18px; }
  button { flex:1; padding:10px 14px; border-radius:8px; border:0; font-size:14px; font-weight:600; cursor:pointer; }
  button.allow { background:#22c55e; color:#052e16; }
  button.deny { background:#334155; color:#e2e8f0; }
  .err { color:#fca5a5; font-size:13px; }
  .success { color:#86efac; }
</style>
</head>
<body><div class="card">${body}</div></body>
</html>`;
}

function sendHtml(res: http.ServerResponse, status: number, html: string): void {
  res.writeHead(status, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(html);
}

function errorPage(res: http.ServerResponse, status: number, title: string, message: string): void {
  sendHtml(res, status, htmlPage(title, `<h1>${escapeHtml(title)}</h1><p class="err">${escapeHtml(message)}</p>`));
}

function parseBasicAuth(header?: string): { clientId: string; clientSecret: string } | undefined {
  if (!header || !/^Basic\s+/i.test(header)) return undefined;
  try {
    const decoded = Buffer.from(header.replace(/^Basic\s+/i, '').trim(), 'base64').toString('utf8');
    const idx = decoded.indexOf(':');
    if (idx < 0) return undefined;
    const dec = (v: string) => { try { return decodeURIComponent(v.replace(/\+/g, ' ')); } catch { return v; } };
    return { clientId: dec(decoded.slice(0, idx)), clientSecret: dec(decoded.slice(idx + 1)) };
  } catch {
    return undefined;
  }
}

function allowedResource(baseUrl: string, resource: string | undefined | null): boolean {
  if (!resource) return true;
  return [baseUrl, `${baseUrl}/`, `${baseUrl}/mcp`].includes(resource);
}

function normalizeScope(cfg: Config, requested: string | null | undefined, clientScope?: string): { scope?: string; error?: string } {
  const supported = new Set<string>(['mcp:all']);
  for (const s of (cfg.server.oauth.scope || 'mcp:all').split(/\s+/)) if (s) supported.add(s);
  const fallback = (clientScope || cfg.server.oauth.scope || 'mcp:all').trim() || 'mcp:all';
  if (!requested || !requested.trim()) return { scope: fallback };
  const parts = requested.trim().split(/\s+/).filter(Boolean);
  for (const p of parts) if (!supported.has(p)) return { error: `unsupported scope: ${p}` };
  return { scope: Array.from(new Set(parts)).join(' ') };
}

function buildRedirectUrl(redirectUri: string, params: Record<string, string | undefined>, baseUrl: string): string {
  const u = new URL(redirectUri);
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined && v !== null) u.searchParams.set(k, v);
  }
  u.searchParams.set('iss', baseUrl);
  return u.toString();
}

function consentHtml(params: {
  clientName: string;
  clientId: string;
  scope: string;
  resource?: string;
  hidden: Record<string, string>;
}): string {
  const hiddenInputs = Object.entries(params.hidden)
    .filter(([, v]) => v !== undefined && v !== null && v !== '')
    .map(([k, v]) => `<input type="hidden" name="${escapeHtml(k)}" value="${escapeHtml(v)}">`)
    .join('\n');
  return htmlPage(
    'Authorize my-mcp',
    `<h1>Authorize access to my-mcp</h1>
<p>The application below wants full-control access to this workstation via MCP.</p>
<div class="meta">
  <div><strong>Application:</strong> ${escapeHtml(params.clientName)}</div>
  <div><strong>Client ID:</strong> <code>${escapeHtml(params.clientId)}</code></div>
  <div><strong>Scopes:</strong> <code>${escapeHtml(params.scope)}</code></div>
  ${params.resource ? `<div><strong>Resource:</strong> <code>${escapeHtml(params.resource)}</code></div>` : ''}
</div>
<form method="post" action="/oauth/authorize">
${hiddenInputs}
<label for="consent_key">Owner access key (consentKey in ~/.config/my-mcp/config.toml)</label>
<input id="consent_key" name="consent_key" type="password" autocomplete="current-password" autofocus required>
<div class="actions">
  <button class="deny" type="submit" name="decision" value="deny">Deny</button>
  <button class="allow" type="submit" name="decision" value="allow">Authorize</button>
</div>
</form>`
  );
}

// ---------- Streamable HTTP transport + OAuth server ----------

export function startHttpServer(): http.Server {
  const httpServer = http.createServer(async (req, res) => {
    try {
      await handleRequest(req, res);
    } catch (e: any) {
      if (!res.headersSent) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'server_error', error_description: String(e?.message ?? e) }));
      } else {
        try { res.end(); } catch { /* ignore */ }
      }
    }
  });
  return httpServer;
}

async function handleRequest(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
  const u = new URL(req.url ?? '/', 'http://127.0.0.1');
  const host = req.headers['host'] || '127.0.0.1';
  const proto = String(req.headers['x-forwarded-proto'] || 'http').split(',')[0].trim() || 'http';
  const baseUrl = `${proto}://${host}`;

  // CORS (no cookies/auth via browser; token in Authorization header only)
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type, Accept, Mcp-Session-Id, MCP-Protocol-Version, Last-Event-ID');
  res.setHeader('Access-Control-Expose-Headers', 'Mcp-Session-Id, WWW-Authenticate, MCP-Protocol-Version');

  if (req.method === 'OPTIONS') { res.writeHead(204); res.end(); return; }

  const pathname = u.pathname;

  // Static icon / health
  if ((pathname === '/icon.png' || pathname === '/favicon.ico') && req.method === 'GET') {
    res.writeHead(200, { 'Content-Type': 'image/png', 'Cache-Control': 'public, max-age=86400' });
    res.end(ICON_PNG);
    return;
  }
  if (pathname === '/health' && req.method === 'GET') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ status: 'ok', service: 'my-mcp', version: '1.0.0' }));
    return;
  }

  // ---- OAuth / MCP discovery metadata ----
  if (pathname === '/.well-known/oauth-authorization-server' && req.method === 'GET') {
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify(wellKnownAuthorizationServer(baseUrl)));
    return;
  }
  if (pathname === '/.well-known/oauth-protected-resource' && req.method === 'GET') {
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify(wellKnownProtectedResource(baseUrl, baseUrl)));
    return;
  }
  if (pathname === '/.well-known/oauth-protected-resource/mcp' && req.method === 'GET') {
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify(wellKnownProtectedResource(baseUrl, `${baseUrl}/mcp`)));
    return;
  }

  // ---- Dynamic Client Registration (RFC 7591) ----
  if (pathname === '/oauth/register' && req.method === 'POST') {
    let parsed: any;
    try {
      parsed = JSON.parse(await readBody(req));
    } catch {
      res.writeHead(400, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify({ error: 'invalid_client_metadata', error_description: 'invalid JSON body' }));
      return;
    }
    const result = registerClient(parsed);
    res.writeHead(result.status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify(result.body));
    return;
  }

  // ---- Authorization endpoint (consent page + decision) ----
  if (pathname === '/oauth/authorize' && req.method === 'GET') {
    const p = u.searchParams;
    const responseType = p.get('response_type') ?? '';
    const clientId = p.get('client_id') ?? '';
    const redirectUri = p.get('redirect_uri') ?? '';
    const state = p.get('state') ?? '';
    const codeChallenge = p.get('code_challenge') ?? '';
    const codeChallengeMethod = p.get('code_challenge_method') ?? '';
    const scopeParam = p.get('scope');
    const resource = p.get('resource') ?? undefined;

    if (responseType !== 'code') { errorPage(res, 400, 'Invalid request', 'response_type must be "code".'); return; }
    if (!clientId) { errorPage(res, 400, 'Invalid request', 'client_id is required.'); return; }
    const client = findClient(clientId, cfg);
    if (!client) { errorPage(res, 400, 'Invalid client', 'Unknown client_id. Register the client via POST /oauth/register first.'); return; }
    if (!redirectUri || !client.redirect_uris.includes(redirectUri)) {
      errorPage(res, 400, 'Invalid redirect_uri', 'The redirect_uri is not registered for this client.');
      return;
    }
    if (!codeChallenge || codeChallengeMethod !== 'S256') {
      const location = buildRedirectUrl(redirectUri, { error: 'invalid_request', error_description: 'PKCE code_challenge with method S256 is required', state: state || undefined }, baseUrl);
      res.writeHead(302, { Location: location }); res.end(); return;
    }
    if (!allowedResource(baseUrl, resource)) {
      const location = buildRedirectUrl(redirectUri, { error: 'invalid_target', error_description: 'resource is not served by this authorization server', state: state || undefined }, baseUrl);
      res.writeHead(302, { Location: location }); res.end(); return;
    }
    const { scope, error: scopeError } = normalizeScope(cfg, scopeParam, client.scope);
    if (scopeError || !scope) {
      const location = buildRedirectUrl(redirectUri, { error: 'invalid_scope', error_description: scopeError ?? 'invalid scope', state: state || undefined }, baseUrl);
      res.writeHead(302, { Location: location }); res.end(); return;
    }

    sendHtml(res, 200, consentHtml({
      clientName: client.client_name || client.client_id,
      clientId: client.client_id,
      scope,
      resource,
      hidden: {
        response_type: 'code',
        client_id: clientId,
        redirect_uri: redirectUri,
        state,
        code_challenge: codeChallenge,
        code_challenge_method: codeChallengeMethod,
        scope,
        resource: resource ?? '',
      },
    }));
    return;
  }

  if (pathname === '/oauth/authorize' && req.method === 'POST') {
    const p = new URLSearchParams(await readBody(req));
    const responseType = p.get('response_type') ?? 'code';
    const clientId = p.get('client_id') ?? '';
    const redirectUri = p.get('redirect_uri') ?? '';
    const state = p.get('state') ?? '';
    const codeChallenge = p.get('code_challenge') ?? '';
    const codeChallengeMethod = p.get('code_challenge_method') ?? '';
    const scopeParam = p.get('scope');
    const resource = p.get('resource') || undefined;
    const decision = p.get('decision') ?? '';
    const consentKey = p.get('consent_key') ?? '';

    if (responseType !== 'code') { errorPage(res, 400, 'Invalid request', 'response_type must be "code".'); return; }
    const client = findClient(clientId, cfg);
    if (!client) { errorPage(res, 400, 'Invalid client', 'Unknown client_id.'); return; }
    if (!redirectUri || !client.redirect_uris.includes(redirectUri)) {
      errorPage(res, 400, 'Invalid redirect_uri', 'The redirect_uri is not registered for this client.');
      return;
    }
    const { scope, error: scopeError } = normalizeScope(cfg, scopeParam, client.scope);
    if (scopeError || !scope) {
      const location = buildRedirectUrl(redirectUri, { error: 'invalid_scope', error_description: scopeError ?? 'invalid scope', state: state || undefined }, baseUrl);
      res.writeHead(302, { Location: location }); res.end(); return;
    }
    if (!allowedResource(baseUrl, resource)) {
      const location = buildRedirectUrl(redirectUri, { error: 'invalid_target', error_description: 'resource is not served by this authorization server', state: state || undefined }, baseUrl);
      res.writeHead(302, { Location: location }); res.end(); return;
    }
    if (decision !== 'allow') {
      const location = buildRedirectUrl(redirectUri, { error: 'access_denied', error_description: 'The user denied the authorization request', state: state || undefined }, baseUrl);
      res.writeHead(302, { Location: location }); res.end(); return;
    }
    const expectedKey = cfg.server.oauth.consentKey ?? cfg.server.oauth.clientSecret;
    const a = Buffer.from(consentKey);
    const b = Buffer.from(expectedKey);
    const keyOk = a.length === b.length && crypto.timingSafeEqual(a, b);
    if (!keyOk) {
      sendHtml(res, 403, htmlPage('Authorization denied', `<h1>Invalid access key</h1><p class="err">The owner access key does not match. Go back and try again.</p>`));
      return;
    }
    if (!codeChallenge || codeChallengeMethod !== 'S256') {
      const location = buildRedirectUrl(redirectUri, { error: 'invalid_request', error_description: 'PKCE code_challenge with method S256 is required', state: state || undefined }, baseUrl);
      res.writeHead(302, { Location: location }); res.end(); return;
    }
    const code = issueAuthorizationCode({ client, redirectUri, codeChallenge, scope, resource });
    const location = buildRedirectUrl(redirectUri, { code, state: state || undefined }, baseUrl);
    res.writeHead(302, { Location: location });
    res.end();
    return;
  }

  // ---- Token endpoint ----
  if (pathname === '/oauth/token' && req.method === 'POST') {
    let body = '';
    try { body = await readBody(req); } catch {
      res.writeHead(413, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify({ error: 'invalid_request', error_description: 'request body too large' }));
      return;
    }
    const params = new URLSearchParams(body);
    const basicAuth = parseBasicAuth(req.headers['authorization']);
    const result = tokenRequest(cfg, params, basicAuth);
    res.writeHead(result.status, {
      'Content-Type': 'application/json',
      'Cache-Control': 'no-store',
      'Pragma': 'no-cache',
    });
    res.end(JSON.stringify(result.body));
    return;
  }

  // ---- Revocation (RFC 7009) ----
  if (pathname === '/oauth/revoke' && req.method === 'POST') {
    const params = new URLSearchParams(await readBody(req));
    revokeTokenRequest(cfg, params.get('token'));
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    res.end('{}');
    return;
  }

  // ---- Introspection (RFC 7662) ----
  if (pathname === '/oauth/introspect' && req.method === 'POST') {
    const params = new URLSearchParams(await readBody(req));
    const token = params.get('token') ?? '';
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify(introspectToken(cfg, token)));
    return;
  }

  // ---- Human-readable callback page for the static CLI client ----
  if (pathname === '/oauth/callback' && req.method === 'GET') {
    const code = u.searchParams.get('code') ?? '';
    const state = u.searchParams.get('state') ?? '';
    const err = u.searchParams.get('error') ?? '';
    if (err) {
      sendHtml(res, 200, htmlPage('Authorization failed', `<h1>Authorization failed</h1><p class="err">${escapeHtml(err)}: ${escapeHtml(u.searchParams.get('error_description') ?? '')}</p>`));
    } else {
      sendHtml(res, 200, htmlPage('Authorization complete', `<h1 class="success">Authorization complete</h1>
<p>Exchange this code from your terminal (the PKCE verifier is looked up from the <code>state</code> automatically):</p>
<div class="meta">
  <div><strong>code:</strong> <code>${escapeHtml(code)}</code></div>
  <div><strong>state:</strong> <code>${escapeHtml(state)}</code></div>
</div>
<p><code>my-mcp oauth token --code ${escapeHtml(code)} --state ${escapeHtml(state)}</code></p>`));
    }
    return;
  }

  // ---- MCP Streamable HTTP endpoint(s) ----
  const isMcpPath = pathname === '/mcp' || pathname === '/' || pathname === '/message';
  if (isMcpPath && req.method === 'POST') {
    let tokenInfo: AccessTokenInfo;
    try {
      tokenInfo = requireBearer(req);
    } catch (e: any) {
      res.writeHead(401, {
        'Content-Type': 'application/json',
        'WWW-Authenticate': `Bearer resource_metadata="${baseUrl}/.well-known/oauth-protected-resource", scope="mcp:all"`,
      });
      res.end(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32001, message: e?.message ?? 'Unauthorized' } }));
      return;
    }
    let body: string;
    try { body = await readBody(req); } catch {
      res.writeHead(413, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Request body too large' } }));
      return;
    }
    let parsed: any;
    try {
      parsed = JSON.parse(body);
    } catch {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error: invalid JSON' } }));
      return;
    }
    const isBatch = Array.isArray(parsed);
    const messages = isBatch ? parsed : [parsed];
    const responses: any[] = [];
    for (const m of messages) {
      const r = await handleMcpMessage(m);
      if (r !== null) responses.push(r);
    }
    // Notifications only → 202 Accepted with empty body (MCP Streamable HTTP spec)
    if (responses.length === 0) {
      res.writeHead(202, { 'Cache-Control': 'no-store' });
      res.end();
      return;
    }
    const payload = isBatch ? responses : responses[0];
    const accept = String(req.headers['accept'] || '');
    const wantsSse = accept.includes('text/event-stream') && !accept.includes('application/json');
    if (wantsSse) {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache, no-transform',
        'Connection': 'keep-alive',
        'X-Accel-Buffering': 'no',
        'MCP-Protocol-Version': SUPPORTED_PROTOCOL_VERSIONS[0],
      });
      res.write(`event: message\ndata: ${JSON.stringify(payload)}\n\n`);
      res.end();
    } else {
      res.writeHead(200, {
        'Content-Type': 'application/json',
        'Cache-Control': 'no-store',
        'MCP-Protocol-Version': SUPPORTED_PROTOCOL_VERSIONS[0],
      });
      res.end(JSON.stringify(payload));
    }
    return;
  }

  if (isMcpPath && req.method === 'DELETE') {
    res.writeHead(204);
    res.end();
    return;
  }

  // ---- SSE streams (Streamable HTTP GET /mcp + legacy GET /sse and GET /) ----
  if ((pathname === '/mcp' || pathname === '/sse' || pathname === '/') && req.method === 'GET') {
    try {
      requireBearer(req);
    } catch (e: any) {
      res.writeHead(401, {
        'Content-Type': 'application/json',
        'WWW-Authenticate': `Bearer resource_metadata="${baseUrl}/.well-known/oauth-protected-resource", scope="mcp:all"`,
      });
      res.end(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32001, message: e?.message ?? 'Unauthorized' } }));
      return;
    }
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache, no-transform',
      'X-Accel-Buffering': 'no',
      'Connection': 'keep-alive',
      'MCP-Protocol-Version': SUPPORTED_PROTOCOL_VERSIONS[0],
    });
    if (pathname === '/sse' || pathname === '/') {
      // Legacy SSE transport handshake: tell client where to POST messages
      res.write('event: endpoint\ndata: /message\n\n');
    } else {
      res.write(': connected\n\n');
    }
    const heartbeat = setInterval(() => {
      try { res.write(': ping\n\n'); } catch { /* ignore */ }
    }, 25000);
    req.on('close', () => { clearInterval(heartbeat); try { res.end(); } catch { /* ignore */ } });
    return;
  }

  res.writeHead(404, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ error: 'not_found' }));
}

export function broadcastSse(_message: any): void {
  // best-effort placeholder for future server-initiated notifications
}

export async function run(cliMode: 'stdio' | 'http' = 'stdio'): Promise<void> {
  ensureStateDirs();
  ensureOAuthDirs();
  cfg = loadConfig();
  setCurrentConfig(cfg);
  const effectiveMode = cliMode ?? cfg.server.mode;

  // Build an MCP server instance to populate the tool/resource/prompt registries.
  const { Server } = await import('@modelcontextprotocol/sdk/server/index.js');
  const server = new Server(
    { name: 'my-mcp', version: '1.0.0' },
    { capabilities: { tools: {}, resources: { subscribe: true, listChanged: true }, prompts: {}, logging: {} } }
  );
  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: listToolDefs().map((d) => ({
      name: d.name,
      description: d.description,
      inputSchema: zodToJsonSchema(d.inputSchema as any, { $refStrategy: 'none' }) ?? { type: 'object', properties: {} },
      ...(d.annotations ? { annotations: d.annotations } : {}),
    })),
  }));
  server.setRequestHandler(CallToolRequestSchema, async (req) => {
    const result = await callTool(req.params.name as string, req.params.arguments ?? {});
    return {
      content: result.content ?? [{ type: 'text', text: JSON.stringify(result.structuredContent ?? result) }],
      structuredContent: result.structuredContent,
      isError: result.isError,
    };
  });
  server.setRequestHandler(ListResourcesRequestSchema, async () => ({ resources: listResources() }));
  server.setRequestHandler(ReadResourceRequestSchema, async (req) => readResource(req.params.uri as string));
  server.setRequestHandler(ListPromptsRequestSchema, async () => ({ prompts: listPrompts() }));
  server.setRequestHandler(GetPromptRequestSchema, async (req) => getPrompt(req.params.name as string, req.params.arguments ?? {}));

  // register all tools (gated by config groups)
  registerAllTools(server as any, cfg);
  ;(server as any).setErrorHandler?.((err: unknown) => {
    if (err instanceof McpError) return { isError: true, error: { name: err.name, message: err.message } };
    return { isError: true, error: { name: 'Error', message: String(err) } };
  });

  if (effectiveMode === 'http') {
    const httpServer = startHttpServer();
    httpServer.listen(cfg.server.httpPort, cfg.server.httpHost, () => {
      process.stderr.write(`[my-mcp] HTTP listening on http://${cfg.server.httpHost}:${cfg.server.httpPort}\n`);
    });
    return new Promise(() => {}); // keep alive
  }

  // stdio mode
  const transport = new StdioServerTransport();
  await server.connect(transport);
}
