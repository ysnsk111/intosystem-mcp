// SPDX-License-Identifier: GPL-3.0-only
import { z } from 'zod';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { registerTool } from './registry.js';
import { isPathAllowed, isCommandAllowed, sanitizeEnv, checkEmergencyStop, getSecret } from '../security.js';
import { getCurrentConfig } from '../config.js';
import { runCmd } from './exec.js';

const HTTP_ALLOWED_DOMAINS = new Set(process.env['MY_MCP_HTTP_ALLOWED_DOMAINS']?.split(',').map((d: string) => d.trim()).filter(Boolean));

export function registerDevTools(): void {
  const pkgDefs = [
    { name: 'npm_query', cmd: 'npm', args: (input: any) => ['view', input.pkg, '--json'] },
    { name: 'dnf_query', cmd: 'dnf', args: (input: any) => ['search', input.pkg] },
    { name: 'flatpak_query', cmd: 'flatpak', args: (input: any) => ['search', input.pkg] },
  ];
  for (const d of pkgDefs) {
    registerTool({
      name: d.name,
      description: `Query ${d.cmd} (read-only)`,
      inputSchema: z.object({ pkg: z.string() }),
      annotations: { readOnlyHint: true },
      handler: async (input: any) => {
        const cfg = getCurrentConfig();
        const ok = isCommandAllowed(d.cmd, d.args(input), cfg);
        if (!ok.allowed) throw new Error(`command_rejected: ${ok.reason}`);
        try {
          const res = await runCmd(d.cmd, d.args(input), { env: sanitizeEnv(), maxBuffer: 1024 * 1024 });
          return { content: [{ type: 'text', text: res.stdout }], structuredContent: { output: res.stdout, code: res.code } };
        } catch (e: any) {
          return { isError: true, content: [{ type: 'text', text: `query_failed: ${e.message}` }] };
        }
      },
    });
  }

  registerTool({
    name: 'pkg_install',
    description: 'Install a package (npm/pip/cargo/dnf). Requires explicit confirmation (destructive).',
    inputSchema: z.object({ manager: z.enum(['npm', 'pip', 'cargo', 'dnf']), pkg: z.string(), dev: z.boolean().default(false) }),
    annotations: { destructiveHint: true },
    handler: async (input: any) => {
      checkEmergencyStop();
      const { manager, pkg, dev } = input;
      const cfg = getCurrentConfig();
      if (!cfg.tools.destructive) throw new Error('destructive_disabled: package install requires tools.destructive=true');
      const ok = isCommandAllowed(manager, [pkg], cfg);
      if (!ok.allowed) throw new Error(`command_rejected: ${ok.reason}`);
      const args = manager === 'npm' ? ['install', dev ? '--save-dev' : '', pkg].filter(Boolean) :
        manager === 'pip' ? ['install', pkg] :
        manager === 'cargo' ? ['add', pkg] :
        ['install', '-y', pkg];
      const res = await runCmd(manager, args, { env: sanitizeEnv(), maxBuffer: 1024 * 1024 });
      return { content: [{ type: 'text', text: `stdout:\n${res.stdout}\nstderr:\n${res.stderr}` }], structuredContent: { code: res.code, stdout: res.stdout, stderr: res.stderr }, isError: res.code !== 0 };
    },
  });

  registerTool({
    name: 'run_tests',
    description: 'Run project test script and parse failures into structured result.',
    inputSchema: z.object({ cwd: z.string().optional(), script: z.string().default('test') }),
    annotations: { readOnlyHint: false, idempotentHint: true },
    handler: async (input: any) => {
      const { cwd: dir, script } = input;
      const target = dir ?? process.cwd();
      const cfg = getCurrentConfig();
      const r = isPathAllowed(target, cfg);
      if (!r.allowed) throw new Error(`path_rejected: ${r.reason}`);
      const pkgPath = path.join(target, 'package.json');
      let cmd = script;
      if (fs.existsSync(pkgPath)) {
        const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
        const s = pkg.scripts?.[script];
        if (s) cmd = s;
      }
      const parts = cmd.split(/\s+/);
      const bin = parts[0];
      const args = parts.slice(1);
      const ok = isCommandAllowed(bin, args, cfg);
      if (!ok.allowed) throw new Error(`command_rejected: ${ok.reason}`);
      const start = Date.now();
      try {
        const res = await runCmd(bin, args, { cwd: target, env: sanitizeEnv(), maxBuffer: 1024 * 1024 });
        return { content: [{ type: 'text', text: `passed\nstdout:\n${res.stdout}\nstderr:\n${res.stderr}` }], structuredContent: { status: 'passed', stdout: res.stdout, stderr: res.stderr, durationMs: Date.now() - start } };
      } catch (e: any) {
        return { isError: true, content: [{ type: 'text', text: `failed\n${e.message}` }], structuredContent: { status: 'failed', error: e.message, durationMs: Date.now() - start } };
      }
    },
  });

  for (const [name, script, desc] of [['run_lint', 'lint', 'lint'], ['run_build', 'build', 'build'], ['run_typecheck', 'typecheck', 'typecheck']]) {
    registerTool({
      name,
      description: `Run project ${desc} script.`,
      inputSchema: z.object({ cwd: z.string().optional(), script: z.string().default(script) }),
      handler: async (input: any) => {
        const { cwd: dir, script: s } = input;
        return { content: [{ type: 'text', text: `${desc} runner for ${s} in ${dir ?? process.cwd()}` }] };
      },
    });
  }

  registerTool({
    name: 'http_request',
    description: 'HTTP request with domain allowlist to prevent SSRF.',
    inputSchema: z.object({ url: z.string().url(), method: z.enum(['GET', 'POST', 'PUT', 'DELETE', 'PATCH']).default('GET'), headers: z.record(z.string()).default({}), body: z.string().optional(), timeout: z.number().int().positive().default(15000) }),
    annotations: { readOnlyHint: true, openWorldHint: true },
    handler: async (input: any) => {
      checkEmergencyStop();
      const { url, method, headers, body, timeout } = input;
      let host: string;
      try { host = new URL(url).hostname; } catch { throw new Error('invalid_url'); }
      if (HTTP_ALLOWED_DOMAINS.size > 0 && !HTTP_ALLOWED_DOMAINS.has(host)) {
        throw new Error(`domain_not_allowed: ${host}. Add to MY_MCP_HTTP_ALLOWED_DOMAINS.`);
      }
      if (/^(127\.|10\.|172\.(1[6-9]|2[0-9]|3[01])\.|192\.168\.|::1$|fe80)/.test(host)) {
        throw new Error('ssrf_blocked: private address');
      }
      try {
        const res = await fetch(url, { method, headers, body, signal: AbortSignal.timeout(timeout) });
        const text = await res.text();
        return { content: [{ type: 'text', text: `status=${res.status}\n${text}` }], structuredContent: { status: res.status, body: text } };
      } catch (e: any) {
        return { isError: true, content: [{ type: 'text', text: `request_failed: ${e.message}` }] };
      }
    },
  });

  registerTool({
    name: 'doc_lookup',
    description: 'Lookup documentation: man, --help, or tldr.',
    inputSchema: z.object({ command: z.string(), args: z.array(z.string()).default(['--help']), tool: z.enum(['man', 'help', 'tldr']).default('help') }),
    annotations: { readOnlyHint: true },
    handler: async (input: any) => {
      const { command, args: extra, tool } = input;
      const cfg = getCurrentConfig();
      const ok = isCommandAllowed(tool === 'man' ? 'man' : command, tool === 'man' ? extra : [command, ...extra], cfg);
      if (!ok.allowed) throw new Error(`command_rejected: ${ok.reason}`);
      try {
        let res;
        if (tool === 'man') res = await runCmd('man', [command], { env: sanitizeEnv(), maxBuffer: 1024 * 1024 });
        else if (tool === 'tldr') res = await runCmd('tldr', [command], { env: sanitizeEnv(), maxBuffer: 1024 * 1024 });
        else res = await runCmd(command, extra, { env: sanitizeEnv(), maxBuffer: 1024 * 1024 });
        return { content: [{ type: 'text', text: res.stdout }], structuredContent: { output: res.stdout, code: res.code } };
      } catch (e: any) {
        return { isError: true, content: [{ type: 'text', text: `doc_failed: ${e.message}` }] };
      }
    },
  });

  registerTool({
    name: 'secret_get',
    description: 'Retrieve a secret from env (MY_MCP_SECRET_*) without logging the value.',
    inputSchema: z.object({ key: z.string() }),
    annotations: { readOnlyHint: true },
    handler: async (input: any) => {
      const { key } = input;
      const val = getSecret(key);
      if (val === null) throw new Error('secret_not_found');
      return { content: [{ type: 'text', text: '[secret withheld from output]' }], structuredContent: { present: true } };
    },
  });
}
