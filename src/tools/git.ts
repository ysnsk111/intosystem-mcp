// SPDX-License-Identifier: GPL-3.0-only
import { z } from 'zod';
import path from 'node:path';
import { registerTool } from './registry.js';
import { isPathAllowed, isCommandAllowed, sanitizeEnv, checkEmergencyStop } from '../security.js';
import { getCurrentConfig } from '../config.js';
import { runCmd } from './exec.js';

function gitDir(cwd: any): string {
  const target = cwd ?? process.cwd();
  const cfg = getCurrentConfig();
  const r = isPathAllowed(target, cfg);
  if (!r.allowed) throw new Error(`path_rejected: ${r.reason}`);
  return target;
}

async function git(args: string[], cwd?: string): Promise<{ stdout: string; stderr: string; code: number }> {
  const dir = gitDir(cwd);
  const cfg = getCurrentConfig();
  const ok = isCommandAllowed('git', args, cfg);
  if (!ok.allowed) throw new Error(`command_rejected: ${ok.reason}`);
  return runCmd('git', args, { cwd: dir, env: sanitizeEnv(), maxBuffer: 1024 * 1024 });
}

function destructiveGit(args: string[]): boolean {
  const joined = args.join(' ');
  return /\bpush\b/.test(joined) || /\breset\s+--hard\b/.test(joined) || /\bclean\b/.test(joined) || /\b--force\b/.test(joined) || /\bforce\b/.test(joined);
}

export function registerGitTools(): void {
  const defs: Array<{ name: string; desc: string; baseArgs: string[]; schema: any; readonly?: boolean; destructive?: boolean }> = [
    { name: 'git_status', desc: 'Show working tree status', baseArgs: ['status', '--porcelain'], schema: z.object({ path: z.string().optional() }), readonly: true },
    { name: 'git_diff', desc: 'Show diff', baseArgs: ['diff'], schema: z.object({ path: z.string().optional(), cached: z.boolean().default(false) }), readonly: true },
    { name: 'git_log', desc: 'Show commit log', baseArgs: ['log', '--oneline', '-n', '20'], schema: z.object({ limit: z.number().int().positive().default(20), path: z.string().optional() }), readonly: true },
    { name: 'git_add', desc: 'Stage files', baseArgs: ['add'], schema: z.object({ paths: z.array(z.string()).default(['.']) }) },
    { name: 'git_commit', desc: 'Commit staged changes', baseArgs: ['commit'], schema: z.object({ message: z.string(), amend: z.boolean().default(false) }) },
    { name: 'git_branch', desc: 'List/create branches', baseArgs: ['branch'], schema: z.object({ create: z.string().optional(), list: z.boolean().default(true) }), readonly: true },
    { name: 'git_checkout', desc: 'Checkout branch or path', baseArgs: ['checkout'], schema: z.object({ target: z.string() }), destructive: true },
    { name: 'git_stash', desc: 'Stash changes', baseArgs: ['stash'], schema: z.object({ pop: z.boolean().default(false), list: z.boolean().default(false) }) },
  ];

  for (const d of defs) {
    registerTool({
      name: d.name,
      description: d.desc,
      inputSchema: d.schema,
      annotations: { readOnlyHint: !!d.readonly, destructiveHint: !!d.destructive },
      handler: async (input: any) => {
        checkEmergencyStop();
        const cfg = getCurrentConfig();
        const dir = gitDir(input.path ?? input.cwd);
        const baseArgs = [...d.baseArgs];
        if (d.name === 'git_diff') { if (input.cached) baseArgs.push('--cached'); if (input.path) baseArgs.push('--', input.path); }
        if (d.name === 'git_log') { baseArgs.push('-n', String(input.limit ?? 20)); if (input.path) baseArgs.push('--', input.path); }
        if (d.name === 'git_add') baseArgs.push(...input.paths);
        if (d.name === 'git_commit') { baseArgs.push('-m', input.message); if (input.amend) baseArgs.push('--amend'); }
        if (d.name === 'git_branch') { if (input.create) baseArgs.push(input.create); }
        if (d.name === 'git_checkout') baseArgs.push(input.target);
        if (d.name === 'git_stash') { if (input.pop) baseArgs.push('pop'); else if (input.list) baseArgs.push('list'); }

        const destructive = destructiveGit(baseArgs);
        if (destructive && !cfg.tools.destructive) throw new Error(`destructive_git_disabled: ${d.name} requires tools.destructive=true`);

        const res = await git(baseArgs, dir);
        return { content: [{ type: 'text', text: `code=${res.code}\nstdout:\n${res.stdout}\nstderr:\n${res.stderr}` }], structuredContent: { code: res.code, stdout: res.stdout, stderr: res.stderr }, isError: res.code !== 0 };
      },
    });
  }

  registerTool({
    name: 'git_push',
    description: 'Push to remote (high risk, requires tools.destructive=true and explicit confirmation).',
    inputSchema: z.object({ remote: z.string().default('origin'), branch: z.string().optional(), force: z.boolean().default(false), path: z.string().optional() }),
    annotations: { destructiveHint: true },
    handler: async (input: any) => {
      checkEmergencyStop();
      const cfg = getCurrentConfig();
      if (!cfg.tools.destructive) throw new Error('destructive_git_disabled: git_push requires tools.destructive=true');
      const dir = gitDir(input.path);
      const args = ['push', input.remote, ...(input.branch ? [input.branch] : []), ...(input.force ? ['--force'] : [])];
      const res = await git(args, dir);
      return { content: [{ type: 'text', text: `code=${res.code}\n${res.stdout}\n${res.stderr}` }], structuredContent: { code: res.code, stdout: res.stdout, stderr: res.stderr }, isError: res.code !== 0 };
    },
  });
  registerTool({
    name: 'git_reset_hard',
    description: 'Reset --hard (high risk, requires tools.destructive=true).',
    inputSchema: z.object({ commit: z.string().default('HEAD'), path: z.string().optional() }),
    annotations: { destructiveHint: true },
    handler: async (input: any) => {
      checkEmergencyStop();
      const cfg = getCurrentConfig();
      if (!cfg.tools.destructive) throw new Error('destructive_git_disabled');
      const dir = gitDir(input.path);
      const res = await git(['reset', '--hard', input.commit], dir);
      return { content: [{ type: 'text', text: `code=${res.code}\n${res.stdout}\n${res.stderr}` }], structuredContent: { code: res.code, stdout: res.stdout, stderr: res.stderr }, isError: res.code !== 0 };
    },
  });
  registerTool({
    name: 'git_clean',
    description: 'clean -fd (high risk, requires tools.destructive=true).',
    inputSchema: z.object({ path: z.string().optional(), force: z.boolean().default(true), directories: z.boolean().default(true) }),
    annotations: { destructiveHint: true },
    handler: async (input: any) => {
      checkEmergencyStop();
      const cfg = getCurrentConfig();
      if (!cfg.tools.destructive) throw new Error('destructive_git_disabled');
      const dir = gitDir(input.path);
      const args: string[] = ['clean'];
      if (input.force) args.push('-f');
      if (input.directories) args.push('-d');
      const res = await git(args, dir);
      return { content: [{ type: 'text', text: `code=${res.code}\n${res.stdout}\n${res.stderr}` }], structuredContent: { code: res.code, stdout: res.stdout, stderr: res.stderr }, isError: res.code !== 0 };
    },
  });
}
