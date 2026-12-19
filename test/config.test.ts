import { describe, it, expect } from 'vitest';
import { loadConfig } from '../src/config.js';
import { Config } from '../src/config.js';
import { writeFileSync, mkdirSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

describe('config', () => {
  it('loads a real config file and applies defaults', () => {
    const dir = mkdtempSync(join(tmpdir(), 'my-mcp-test-'));
    const cfgPath = join(dir, 'config.toml');
    writeFileSync(cfgPath, `
[server]
mode = "http"
httpHost = "127.0.0.1"
httpPort = 9999

[server.oauth]
enabled = true
clientId = "cid"
clientSecret = "secret"
redirectUri = "http://127.0.0.1:9999/oauth/token"

[tools]
inputSimulation = true
destructive = true

[commands]
allow = []
deny = ["sudo "]

[limits]
timeoutMs = 5000
maxOutputBytes = 1048576
maxConcurrency = 8
`);
    const cfg = loadConfig(cfgPath) as Config;
    expect(cfg.server.mode).toBe('http');
    expect(cfg.server.httpPort).toBe(9999);
    expect(cfg.server.oauth.clientId).toBe('cid');
    expect(cfg.tools.inputSimulation).toBe(true);
    expect(cfg.tools.destructive).toBe(true);
    // defaults still applied for omitted sections
    expect(cfg.server.httpHost).toBe('127.0.0.1');
    expect(cfg.limits.timeoutMs).toBe(5000);
  });

  it('uses runtime environment variables to override OAuth secrets', () => {
    const dir = mkdtempSync(join(tmpdir(), 'my-mcp-env-test-'));
    const cfgPath = join(dir, 'config.toml');
    writeFileSync(cfgPath, [
      '[server]',
      'mode = "stdio"',
      '',
      '[server.oauth]',
      'enabled = true',
      'clientId = "test-client"',
      'clientSecret = "file-placeholder"',
      'redirectUri = "http://127.0.0.1:9999/oauth/callback"',
      'consentKey = "file-placeholder"',
      '',
      '[commands]',
      'allow = []',
      'deny = []',
      '',
      '[tools]',
      'inputSimulation = false',
      'elevation = false',
      'destructive = false',
      '',
      '[limits]',
      'timeoutMs = 120000',
      'maxOutputBytes = 1048576',
      'maxConcurrency = 16',
      ''
    ].join('\n'));
    const oldClientSecret = process.env.MY_MCP_CLIENT_SECRET;
    const oldConsentKey = process.env.MY_MCP_CONSENT_KEY;
    process.env.MY_MCP_CLIENT_SECRET = 'runtime-client-secret';
    process.env.MY_MCP_CONSENT_KEY = 'runtime-consent-key';
    try {
      const cfg = loadConfig(cfgPath);
      expect(cfg.server.oauth.clientSecret).toBe('runtime-client-secret');
      expect(cfg.server.oauth.consentKey).toBe('runtime-consent-key');
    } finally {
      if (oldClientSecret === undefined) delete process.env.MY_MCP_CLIENT_SECRET;
      else process.env.MY_MCP_CLIENT_SECRET = oldClientSecret;
      if (oldConsentKey === undefined) delete process.env.MY_MCP_CONSENT_KEY;
      else process.env.MY_MCP_CONSENT_KEY = oldConsentKey;
    }
  });

});
