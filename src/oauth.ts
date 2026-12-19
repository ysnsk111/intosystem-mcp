// SPDX-License-Identifier: GPL-3.0-only
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { Config } from './config.js';

const TOKENS_DIR = path.join(os.homedir(), '.local', 'state', 'my-mcp', 'oauth');
const CODES_DIR = path.join(TOKENS_DIR, 'codes');
const CLIENTS_PATH = path.join(TOKENS_DIR, 'clients.json');
const AUTH_CODES_PATH = path.join(TOKENS_DIR, 'auth-codes.json');
const DYN_TOKENS_PATH = path.join(TOKENS_DIR, 'tokens.json');

const ACCESS_TOKEN_TTL = 3600; // seconds
const AUTH_CODE_TTL = 300; // seconds
const MAX_CLIENTS = 200;

export interface OAuthTokens {
  access_token: string;
  refresh_token: string;
  expires_in: number; // seconds
  scope: string;
  token_type: string;
  created_at: number; // epoch ms
}

export interface ClientRecord {
  client_id: string;
  client_secret?: string;
  client_name?: string;
  redirect_uris: string[];
  grant_types: string[];
  response_types: string[];
  token_endpoint_auth_method: 'none' | 'client_secret_post' | 'client_secret_basic';
  scope?: string;
  created_at: number;
}

interface AuthCodeRecord {
  code: string;
  client_id: string;
  redirect_uri: string;
  code_challenge: string;
  scope: string;
  resource?: string;
  expires_at: number; // epoch ms
}

interface DynamicTokenRecord {
  access_token: string;
  refresh_token: string;
  client_id: string;
  scope: string;
  resource?: string;
  expires_at: number; // epoch ms
  created_at: number; // epoch ms
}

export function ensureOAuthDirs(): void {
  fs.mkdirSync(TOKENS_DIR, { recursive: true });
  fs.mkdirSync(CODES_DIR, { recursive: true });
}

function readJson<T>(file: string, fallback: T): T {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8')) as T;
  } catch {
    return fallback;
  }
}

function writeJson(file: string, value: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2), { encoding: 'utf8', mode: 0o600 });
  fs.renameSync(tmp, file);
}

export function generateCodeVerifier(): string {
  return crypto.randomBytes(48).toString('base64url');
}

export function generateCodeChallenge(verifier: string): string {
  return crypto.createHash('sha256').update(verifier).digest('base64url');
}

export function randomToken(length = 48): string {
  return crypto.randomBytes(length).toString('base64url');
}

export function tokenPath(clientId: string): string {
  return path.join(TOKENS_DIR, `${clientId}.json`);
}

export function codePath(code: string): string {
  return path.join(CODES_DIR, `${code}.json`);
}

// ---------- Legacy (static configured client) token helpers ----------

export function readTokens(clientId: string): OAuthTokens | null {
  try {
    return JSON.parse(fs.readFileSync(tokenPath(clientId), 'utf8')) as OAuthTokens;
  } catch {
    return null;
  }
}

export function writeTokens(clientId: string, tokens: OAuthTokens): void {
  fs.mkdirSync(TOKENS_DIR, { recursive: true });
  fs.writeFileSync(tokenPath(clientId), JSON.stringify(tokens, null, 2), { encoding: 'utf8', mode: 0o600 });
}

export function isTokenValid(tokens: OAuthTokens): boolean {
  const now = Date.now();
  return now < tokens.created_at + tokens.expires_in * 1000 - 60_000; // 1 min margin
}

export async function refreshAccessToken(cfg: Config): Promise<OAuthTokens> {
  const tokens = readTokens(cfg.server.oauth.clientId);
  if (!tokens || !tokens.refresh_token) {
    throw new Error('no_refresh_token: re-run authorization flow to obtain a new token');
  }

  const res = await fetch(cfg.server.oauth.tokenUrl ?? `${cfg.server.oauth.authorizeUrl?.replace('/authorize', '/token') ?? 'http://127.0.0.1:31337/oauth/token'}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'refresh_token',
      refresh_token: tokens.refresh_token,
      client_id: cfg.server.oauth.clientId,
      client_secret: cfg.server.oauth.clientSecret,
      scope: cfg.server.oauth.scope,
    }),
  });

  if (!res.ok) {
    const txt = await res.text();
    throw new Error(`refresh_failed: ${res.status} ${txt}`);
  }

  const data = await res.json() as Partial<OAuthTokens> & { refresh_token?: string };
  const updated: OAuthTokens = {
    access_token: data.access_token as string,
    refresh_token: data.refresh_token ?? tokens.refresh_token,
    expires_in: Number(data.expires_in ?? tokens.expires_in),
    scope: data.scope ?? tokens.scope,
    token_type: data.token_type ?? 'Bearer',
    created_at: Date.now(),
  };
  writeTokens(cfg.server.oauth.clientId, updated);
  return updated;
}

export async function getValidAccessToken(cfg: Config): Promise<string> {
  ensureOAuthDirs();
  const tokens = readTokens(cfg.server.oauth.clientId);
  if (tokens && isTokenValid(tokens)) {
    return tokens.access_token;
  }
  try {
    const refreshed = await refreshAccessToken(cfg);
    return refreshed.access_token;
  } catch {
    throw new Error('oauth_token_missing_or_expired: please complete the OAuth authorization flow at /oauth/authorize');
  }
}

export function makeAuthorizationUrl(cfg: Config): { url: string; codeVerifier: string; state: string } {
  const codeVerifier = generateCodeVerifier();
  const codeChallenge = generateCodeChallenge(codeVerifier);
  const state = randomToken(24);
  const params = new URLSearchParams({
    response_type: 'code',
    client_id: cfg.server.oauth.clientId,
    redirect_uri: cfg.server.oauth.redirectUri,
    scope: cfg.server.oauth.scope,
    code_challenge: codeChallenge,
    code_challenge_method: 'S256',
    state,
  });
  const url = `${cfg.server.oauth.authorizeUrl ?? 'http://127.0.0.1:31337/oauth/authorize'}?${params}`;
  fs.mkdirSync(CODES_DIR, { recursive: true });
  fs.writeFileSync(path.join(CODES_DIR, `${state}.verifier`), JSON.stringify({ codeVerifier, state }), { encoding: 'utf8', mode: 0o600 });
  return { url, codeVerifier, state };
}

export async function exchangeCode(cfg: Config, code: string, state: string, codeVerifier: string): Promise<OAuthTokens> {
  const res = await fetch(cfg.server.oauth.tokenUrl ?? 'http://127.0.0.1:31337/oauth/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'authorization_code',
      code,
      redirect_uri: cfg.server.oauth.redirectUri,
      client_id: cfg.server.oauth.clientId,
      client_secret: cfg.server.oauth.clientSecret,
      code_verifier: codeVerifier,
    }),
  });
  if (!res.ok) {
    const txt = await res.text();
    throw new Error(`token_exchange_failed: ${res.status} ${txt}`);
  }
  const data = await res.json() as Partial<OAuthTokens> & { refresh_token?: string };
  const tokens: OAuthTokens = {
    access_token: data.access_token as string,
    refresh_token: data.refresh_token ?? randomToken(48),
    expires_in: Number(data.expires_in ?? 3600),
    scope: data.scope ?? cfg.server.oauth.scope,
    token_type: data.token_type ?? 'Bearer',
    created_at: Date.now(),
  };
  writeTokens(cfg.server.oauth.clientId, tokens);
  return tokens;
}

export function revokeTokens(clientId: string): void {
  try { fs.unlinkSync(tokenPath(clientId)); } catch { /* ignore */ }
}

// ---------- Clients (Dynamic Client Registration, RFC 7591) ----------

export function readClients(): ClientRecord[] {
  ensureOAuthDirs();
  const data = readJson<{ clients?: ClientRecord[] }>(CLIENTS_PATH, { clients: [] });
  return Array.isArray(data.clients) ? data.clients : [];
}

function writeClients(clients: ClientRecord[]): void {
  writeJson(CLIENTS_PATH, { clients });
}

export function findClient(clientId: string, cfg: Config): ClientRecord | null {
  if (!clientId) return null;
  // Static client from config (CLI / legacy)
  if (clientId === cfg.server.oauth.clientId) {
    return {
      client_id: clientId,
      client_secret: cfg.server.oauth.clientSecret,
      client_name: 'my-mcp CLI',
      redirect_uris: [cfg.server.oauth.redirectUri],
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: 'client_secret_post',
      scope: cfg.server.oauth.scope,
      created_at: 0,
    };
  }
  return readClients().find((c) => c.client_id === clientId) ?? null;
}

export function isAllowedRedirectUri(uri: string): boolean {
  try {
    const u = new URL(uri);
    if (u.protocol === 'https:') return true;
    if (u.protocol === 'http:' && ['localhost', '127.0.0.1', '::1', '[::1]'].includes(u.hostname)) return true;
    return false;
  } catch {
    return false;
  }
}

export interface RegisterResult {
  status: number;
  body: Record<string, unknown>;
}

export function registerClient(input: any): RegisterResult {
  ensureOAuthDirs();
  if (!input || typeof input !== 'object') {
    return { status: 400, body: { error: 'invalid_client_metadata', error_description: 'JSON body required' } };
  }
  const redirectUris = input.redirect_uris;
  if (!Array.isArray(redirectUris) || redirectUris.length === 0 || !redirectUris.every((u: any) => typeof u === 'string' && isAllowedRedirectUri(u))) {
    return {
      status: 400,
      body: { error: 'invalid_redirect_uri', error_description: 'redirect_uris must be a non-empty array of HTTPS URLs (or http://localhost)' },
    };
  }
  const grantTypes = Array.isArray(input.grant_types) && input.grant_types.length
    ? input.grant_types.filter((g: any) => typeof g === 'string')
    : ['authorization_code', 'refresh_token'];
  const responseTypes = Array.isArray(input.response_types) && input.response_types.length
    ? input.response_types.filter((r: any) => typeof r === 'string')
    : ['code'];
  let authMethod = input.token_endpoint_auth_method;
  if (!authMethod) authMethod = 'none';
  if (!['none', 'client_secret_post', 'client_secret_basic'].includes(authMethod)) {
    return { status: 400, body: { error: 'invalid_client_metadata', error_description: 'unsupported token_endpoint_auth_method' } };
  }

  const clientId = `mcp_client_${randomToken(24).replace(/[^A-Za-z0-9]/g, '').slice(0, 32)}`;
  const client: ClientRecord = {
    client_id: clientId,
    client_name: typeof input.client_name === 'string' ? input.client_name.slice(0, 200) : 'MCP Client',
    redirect_uris: redirectUris.slice(0, 20),
    grant_types: grantTypes,
    response_types: responseTypes,
    token_endpoint_auth_method: authMethod,
    scope: typeof input.scope === 'string' ? input.scope : 'mcp:all',
    created_at: Date.now(),
  };
  if (authMethod !== 'none') {
    client.client_secret = `mcp_cs_${randomToken(32).replace(/[^A-Za-z0-9]/g, '').slice(0, 40)}`;
  }

  let clients = readClients();
  clients.push(client);
  if (clients.length > MAX_CLIENTS) clients = clients.slice(clients.length - MAX_CLIENTS);
  writeClients(clients);

  const body: Record<string, unknown> = {
    client_id: client.client_id,
    client_id_issued_at: Math.floor(client.created_at / 1000),
    client_name: client.client_name,
    redirect_uris: client.redirect_uris,
    grant_types: client.grant_types,
    response_types: client.response_types,
    token_endpoint_auth_method: client.token_endpoint_auth_method,
    scope: client.scope,
  };
  if (client.client_secret) {
    body.client_secret = client.client_secret;
    body.client_secret_expires_at = 0;
  }
  return { status: 201, body };
}

// ---------- Authorization codes + PKCE ----------

export function authenticateClient(
  cfg: Config,
  clientId: string,
  clientSecret: string | undefined,
): { client?: ClientRecord; error?: string; status?: number } {
  const client = findClient(clientId, cfg);
  if (!client) return { status: 401, error: 'invalid_client' };
  if (client.token_endpoint_auth_method === 'none') {
    return { client };
  }
  if (!client.client_secret || clientSecret !== client.client_secret) {
    return { status: 401, error: 'invalid_client' };
  }
  return { client };
}

export function issueAuthorizationCode(params: {
  client: ClientRecord;
  redirectUri: string;
  codeChallenge: string;
  scope: string;
  resource?: string;
}): string {
  ensureOAuthDirs();
  const store = readJson<Record<string, AuthCodeRecord>>(AUTH_CODES_PATH, {});
  const now = Date.now();
  for (const [k, v] of Object.entries(store)) {
    if (v.expires_at < now) delete store[k];
  }
  const code = `mcp_code_${tokenSafe(32)}`;
  store[code] = {
    code,
    client_id: params.client.client_id,
    redirect_uri: params.redirectUri,
    code_challenge: params.codeChallenge,
    scope: params.scope,
    resource: params.resource,
    expires_at: now + AUTH_CODE_TTL * 1000,
  };
  writeJson(AUTH_CODES_PATH, store);
  return code;
}

function tokenSafe(bytes: number): string {
  return crypto.randomBytes(bytes).toString('hex');
}

function readDynamicTokens(): Record<string, DynamicTokenRecord> {
  ensureOAuthDirs();
  const data = readJson<Record<string, DynamicTokenRecord>>(DYN_TOKENS_PATH, {});
  return data && typeof data === 'object' ? data : {};
}

function writeDynamicTokens(tokens: Record<string, DynamicTokenRecord>): void {
  writeJson(DYN_TOKENS_PATH, tokens);
}

function issueDynamicTokens(clientId: string, scope: string, resource: string | undefined): DynamicTokenRecord {
  const tokens = readDynamicTokens();
  const now = Date.now();
  for (const [k, v] of Object.entries(tokens)) {
    if (v.expires_at < now) delete tokens[k];
  }
  const record: DynamicTokenRecord = {
    access_token: `mcp_at_${tokenSafe(32)}`,
    refresh_token: `mcp_rt_${tokenSafe(32)}`,
    client_id: clientId,
    scope,
    resource,
    created_at: now,
    expires_at: now + ACCESS_TOKEN_TTL * 1000,
  };
  tokens[record.access_token] = record;
  writeDynamicTokens(tokens);
  return record;
}

export interface TokenResult {
  status: number;
  body: Record<string, unknown>;
}

function oauthError(status: number, error: string, description?: string): TokenResult {
  return { status, body: description ? { error, error_description: description } : { error } };
}

export function tokenRequest(cfg: Config, params: URLSearchParams, basicAuth?: { clientId: string; clientSecret: string }): TokenResult {
  const grant = params.get('grant_type') ?? '';
  let clientId = params.get('client_id') ?? '';
  let clientSecret = params.get('client_secret') ?? undefined;
  if (basicAuth) {
    clientId = basicAuth.clientId;
    clientSecret = basicAuth.clientSecret;
  }

  if (!clientId) return oauthError(400, 'invalid_request', 'client_id is required');

  // --- Legacy static client refresh (keeps `my-mcp oauth refresh` working) ---
  if (grant === 'refresh_token' && clientId === cfg.server.oauth.clientId) {
    const legacy = readTokens(clientId);
    const provided = params.get('refresh_token');
    if (!legacy || !legacy.refresh_token || provided !== legacy.refresh_token) {
      return oauthError(400, 'invalid_grant', 'unknown refresh_token');
    }
    const newLegacy: OAuthTokens = {
      access_token: `mcp_${tokenSafe(24)}`,
      refresh_token: `mcp_ref_${tokenSafe(24)}`,
      expires_in: ACCESS_TOKEN_TTL,
      scope: legacy.scope,
      token_type: 'Bearer',
      created_at: Date.now(),
    };
    writeTokens(clientId, newLegacy);
    return {
      status: 200,
      body: {
        access_token: newLegacy.access_token,
        token_type: 'Bearer',
        expires_in: newLegacy.expires_in,
        refresh_token: newLegacy.refresh_token,
        scope: newLegacy.scope,
      },
    };
  }

  const auth = authenticateClient(cfg, clientId, clientSecret);
  if (!auth.client) {
    return oauthError(auth.status ?? 401, auth.error ?? 'invalid_client', 'client authentication failed');
  }
  const client = auth.client;

  if (grant === 'authorization_code') {
    const code = params.get('code') ?? '';
    const redirectUri = params.get('redirect_uri') ?? '';
    const codeVerifier = params.get('code_verifier') ?? '';
    if (!code || !redirectUri || !codeVerifier) {
      return oauthError(400, 'invalid_request', 'code, redirect_uri and code_verifier are required');
    }
    if (!client.grant_types.includes('authorization_code')) {
      return oauthError(400, 'unauthorized_client', 'client not allowed to use authorization_code');
    }
    const store = readJson<Record<string, AuthCodeRecord>>(AUTH_CODES_PATH, {});
    const rec = store[code];
    if (!rec) return oauthError(400, 'invalid_grant', 'unknown or already used authorization code');
    delete store[code]; // single use
    writeJson(AUTH_CODES_PATH, store);
    if (rec.expires_at < Date.now()) return oauthError(400, 'invalid_grant', 'authorization code expired');
    if (rec.client_id !== client.client_id) return oauthError(400, 'invalid_grant', 'code was issued to another client');
    if (rec.redirect_uri !== redirectUri) return oauthError(400, 'invalid_grant', 'redirect_uri mismatch');
    if (!client.redirect_uris.includes(redirectUri)) return oauthError(400, 'invalid_grant', 'redirect_uri not registered');
    const challenge = generateCodeChallenge(codeVerifier);
    const a = Buffer.from(challenge);
    const b = Buffer.from(rec.code_challenge);
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
      return oauthError(400, 'invalid_grant', 'PKCE verification failed');
    }
    const requestedResource = params.get('resource') ?? undefined;
    if (requestedResource && rec.resource && requestedResource !== rec.resource) {
      return oauthError(400, 'invalid_target', 'resource does not match authorization request');
    }
    const tokens = issueDynamicTokens(client.client_id, rec.scope, rec.resource ?? requestedResource);
    return {
      status: 200,
      body: {
        access_token: tokens.access_token,
        token_type: 'Bearer',
        expires_in: Math.floor((tokens.expires_at - Date.now()) / 1000),
        refresh_token: tokens.refresh_token,
        scope: tokens.scope,
      },
    };
  }

  if (grant === 'refresh_token') {
    const refreshToken = params.get('refresh_token') ?? '';
    if (!refreshToken) return oauthError(400, 'invalid_request', 'refresh_token is required');
    if (!client.grant_types.includes('refresh_token')) {
      return oauthError(400, 'unauthorized_client', 'client not allowed to use refresh_token');
    }
    const tokens = readDynamicTokens();
    const existing = Object.values(tokens).find((t) => t.refresh_token === refreshToken && t.client_id === client.client_id);
    if (!existing) return oauthError(400, 'invalid_grant', 'unknown refresh_token');
    // Rotate refresh token (invalidate the old access token immediately)
    delete tokens[existing.access_token];
    writeDynamicTokens(tokens);
    const reqScope = params.get('scope');
    const scope = reqScope && reqScope.length ? reqScope.split(/\s+/).filter((s) => s).join(' ') : existing.scope;
    const allowedScopes = new Set(existing.scope.split(/\s+/));
    for (const s of scope.split(/\s+/)) {
      if (!allowedScopes.has(s)) return oauthError(400, 'invalid_scope', 'requested scope exceeds original grant');
    }
    const reqResource = params.get('resource') ?? undefined;
    if (reqResource && existing.resource && reqResource !== existing.resource) {
      return oauthError(400, 'invalid_target', 'resource does not match original grant');
    }
    const next = issueDynamicTokens(client.client_id, scope, existing.resource ?? reqResource);
    return {
      status: 200,
      body: {
        access_token: next.access_token,
        token_type: 'Bearer',
        expires_in: Math.floor((next.expires_at - Date.now()) / 1000),
        refresh_token: next.refresh_token,
        scope: next.scope,
      },
    };
  }

  return oauthError(400, 'unsupported_grant_type');
}

export function revokeTokenRequest(cfg: Config, token: string | null): void {
  if (!token) return;
  // Revoke stored legacy token if matches
  const legacy = readTokens(cfg.server.oauth.clientId);
  if (legacy && (legacy.access_token === token || legacy.refresh_token === token)) {
    revokeTokens(cfg.server.oauth.clientId);
  }
  const tokens = readDynamicTokens();
  let changed = false;
  for (const [k, v] of Object.entries(tokens)) {
    if (v.access_token === token || v.refresh_token === token) {
      delete tokens[k];
      changed = true;
    }
  }
  if (changed) writeDynamicTokens(tokens);
}

export interface AccessTokenInfo {
  client_id: string;
  scope: string;
  resource?: string;
  expires_at: number;
}

export function validateAccessToken(cfg: Config, token: string): AccessTokenInfo | null {
  if (!token) return null;
  const tokens = readDynamicTokens();
  const rec = tokens[token];
  if (rec && rec.expires_at > Date.now()) {
    return { client_id: rec.client_id, scope: rec.scope, resource: rec.resource, expires_at: Math.floor(rec.expires_at / 1000) };
  }
  // Legacy/static configured client token
  const legacy = readTokens(cfg.server.oauth.clientId);
  if (legacy && legacy.access_token === token && isTokenValid(legacy)) {
    return {
      client_id: cfg.server.oauth.clientId,
      scope: legacy.scope,
      expires_at: Math.floor((legacy.created_at + legacy.expires_in * 1000) / 1000),
    };
  }
  return null;
}

export function introspectToken(cfg: Config, token: string): Record<string, unknown> {
  const info = validateAccessToken(cfg, token);
  if (!info) {
    // Check refresh tokens as well
    const tokens = readDynamicTokens();
    const rt = Object.values(tokens).find((t) => t.refresh_token === token);
    if (rt) {
      return {
        active: true,
        token_type: 'refresh_token',
        client_id: rt.client_id,
        scope: rt.scope,
        sub: 'owner',
        aud: rt.resource,
        iss: 'my-mcp',
        iat: Math.floor(rt.created_at / 1000),
      };
    }
    return { active: false };
  }
  return {
    active: true,
    token_type: 'Bearer',
    client_id: info.client_id,
    scope: info.scope,
    sub: 'owner',
    aud: info.resource,
    iss: 'my-mcp',
    exp: info.expires_at,
  };
}

// ---------- Discovery metadata ----------

export function wellKnownAuthorizationServer(baseUrl: string): object {
  return {
    issuer: baseUrl,
    authorization_endpoint: `${baseUrl}/oauth/authorize`,
    token_endpoint: `${baseUrl}/oauth/token`,
    registration_endpoint: `${baseUrl}/oauth/register`,
    revocation_endpoint: `${baseUrl}/oauth/revoke`,
    introspection_endpoint: `${baseUrl}/oauth/introspect`,
    authorization_response_iss_parameter_supported: true,
    code_challenge_methods_supported: ['S256'],
    grant_types_supported: ['authorization_code', 'refresh_token'],
    response_types_supported: ['code'],
    token_endpoint_auth_methods_supported: ['none', 'client_secret_post', 'client_secret_basic'],
    scopes_supported: ['mcp:all'],
  };
}

export function wellKnownProtectedResource(baseUrl: string, resource: string = baseUrl): object {
  return {
    resource,
    authorization_servers: [baseUrl],
    bearer_methods_supported: ['header'],
    scopes_supported: ['mcp:all'],
  };
}

export { ACCESS_TOKEN_TTL, AUTH_CODE_TTL };
