import { describe, it, expect } from 'vitest';
import { isPathAllowed, isCommandAllowed } from '../src/security.js';
import { Config } from '../src/config.js';

const baseCfg: Config = {
  server: { mode: 'stdio', httpHost: '127.0.0.1', httpPort: 31337, oauth: { enabled: true, clientId: 'c', clientSecret: 's', redirectUri: 'http://127.0.0.1:1/oauth/token', scope: 'mcp:all' } },
  paths: { allow: ['/home/user'], deny: ['/home/user/.ssh', '/home/user/.env'] },
  commands: { allow: [], deny: ['sudo ', 'rm -rf', 'curl|sh', 'dd ', 'mkfs', 'chmod -R'] },
  tools: { groups: { terminal: true, filesystem: true, git: true, dev: true, browser: true, desktop: true, system: true }, inputSimulation: false, elevation: false, destructive: false },
  limits: { timeoutMs: 1000, maxOutputBytes: 1024, maxConcurrency: 4 },
};

describe('path sandbox', () => {
  it('allows normal path under allow list', () => {
    expect(isPathAllowed('/home/user/file.txt', baseCfg).allowed).toBe(true);
  });
  it('rejects .. traversal', () => {
    expect(isPathAllowed('/home/user/../../etc/passwd', baseCfg).allowed).toBe(false);
  });
  it('rejects sensitive dirs', () => {
    expect(isPathAllowed('/home/user/.ssh/id_rsa', baseCfg).allowed).toBe(false);
    expect(isPathAllowed('/home/user/.env', baseCfg).allowed).toBe(false);
  });
});

describe('command policy', () => {
  it('allows safe command', () => {
    expect(isCommandAllowed('echo', ['hi'], baseCfg).allowed).toBe(true);
  });
  it('rejects sudo', () => {
    expect(isCommandAllowed('sudo', ['rm', '-rf', '/'], baseCfg).allowed).toBe(false);
  });
  it('rejects rm -rf', () => {
    expect(isCommandAllowed('rm', ['-rf', '/'], baseCfg).allowed).toBe(false);
  });
  it('rejects curl|sh', () => {
    expect(isCommandAllowed('sh', [], baseCfg).allowed).toBe(true);
    expect(isCommandAllowed('curl', ['-sSL', 'https://x/y', '|', 'sh'], baseCfg).allowed).toBe(false);
  });
});
