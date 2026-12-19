// SPDX-License-Identifier: GPL-3.0-only
import { z } from 'zod';
import { spawn } from 'node:child_process';
import { registerTool } from './registry.js';
import { isCommandAllowed, sanitizeEnv, checkEmergencyStop } from '../security.js';
import { getCurrentConfig } from '../config.js';
import { runCmd } from './exec.js';

const procs = new Map<number, { proc: import('node:child_process').ChildProcess; out: string[]; err: string[] }>();

function registerProc(pid: number, proc: import('node:child_process').ChildProcess): void {
  procs.set(pid, { proc, out: [], err: [] });
  proc.stdout?.on('data', (d) => { procs.get(pid)?.out.push(d.toString()); });
  proc.stderr?.on('data', (d) => { procs.get(pid)?.err.push(d.toString()); });
  proc.on('close', () => { /* keep chunks for read_output */ });
}

export function registerTerminalTools(): void {
  registerTool({
    name: 'run_command',
    description: 'Run a one-time command and return stdout, stderr, exit code, and duration. Supports cwd, env, timeout, output truncation.',
    inputSchema: z.object({
      command: z.string(),
      args: z.array(z.string()).default([]),
      cwd: z.string().optional(),
      env: z.record(z.string()).optional(),
      timeout: z.number().int().positive().default(60000),
      maxOutput: z.number().int().positive().default(1024 * 1024),
    }),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    handler: async (input: any) => {
      checkEmergencyStop();
      const cfg = getCurrentConfig();
      const { command, args, cwd, env, timeout, maxOutput } = input;
      const ok = isCommandAllowed(command, args, cfg);
      if (!ok.allowed) throw new Error(`command_rejected: ${ok.reason}`);
      const start = Date.now();
      const res = await runCmd(command, args, { cwd, env: sanitizeEnv(env), timeout, maxBuffer: maxOutput });
      const duration = Date.now() - start;
      return {
        content: [{ type: 'text', text: `exit_code: ${res.code}\nstdout:\n${truncate(res.stdout, maxOutput)}\nstderr:\n${truncate(res.stderr, maxOutput)}\nduration_ms: ${duration}` }],
        structuredContent: { exitCode: res.code, stdout: truncate(res.stdout, maxOutput), stderr: truncate(res.stderr, maxOutput), durationMs: duration },
        isError: res.code !== 0,
      };
    },
  });

  registerTool({
    name: 'start_process',
    description: 'Start a background process (dev server, watch, build). Returns pid/id.',
    inputSchema: z.object({ command: z.string(), args: z.array(z.string()).default([]), cwd: z.string().optional(), env: z.record(z.string()).optional(), detached: z.boolean().default(true) }),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    handler: async (input: any) => {
      checkEmergencyStop();
      const cfg = getCurrentConfig();
      const { command, args, cwd, env, detached } = input;
      const ok = isCommandAllowed(command, args, cfg);
      if (!ok.allowed) throw new Error(`command_rejected: ${ok.reason}`);
      const proc = spawn(command, args, { cwd, env: sanitizeEnv(env), detached, stdio: ['ignore', 'pipe', 'pipe'] });
      const pid = proc.pid ?? 0;
      registerProc(pid, proc);
      return { content: [{ type: 'text', text: `started pid=${pid} command=${command} args=${args.join(' ')}` }], structuredContent: { pid, command, args, cwd } };
    },
  });

  registerTool({
    name: 'read_output',
    description: 'Incrementally read output of a background process (with cursor).',
    inputSchema: z.object({ pid: z.number(), stream: z.enum(['stdout', 'stderr', 'both']).default('both'), offset: z.number().int().min(0).default(0), limit: z.number().int().positive().default(1024 * 1024) }),
    handler: async (input: any) => {
      const { pid, stream, offset, limit } = input;
      const entry = procs.get(pid);
      if (!entry) throw new Error(`process_not_found: pid=${pid}`);
      const out = stream !== 'stderr' ? entry.out.join('').slice(offset, offset + limit) : '';
      const err = stream !== 'stdout' ? entry.err.join('').slice(offset, offset + limit) : '';
      return { content: [{ type: 'text', text: `stdout:\n${out}\nstderr:\n${err}` }], structuredContent: { pid, stdout: out, stderr: err, offset, limit } };
    },
  });

  registerTool({
    name: 'send_input',
    description: 'Write to a process stdin.',
    inputSchema: z.object({ pid: z.number(), data: z.string() }),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    handler: async (input: any) => {
      const { pid, data } = input;
      const entry = procs.get(pid);
      if (!entry || !entry.proc.stdin) throw new Error(`process_not_found_or_no_stdin: pid=${pid}`);
      entry.proc.stdin.write(data);
      return { content: [{ type: 'text', text: `wrote ${data.length} bytes to pid=${pid}` }], structuredContent: { pid, bytes: data.length } };
    },
  });

  registerTool({
    name: 'kill_process',
    description: 'Kill a process by pid (kills process group).',
    inputSchema: z.object({ pid: z.number(), signal: z.string().default('SIGTERM') }),
    annotations: { destructiveHint: true },
    handler: async (input: any) => {
      checkEmergencyStop();
      const { pid, signal } = input;
      const entry = procs.get(pid);
      if (!entry) throw new Error(`process_not_found: pid=${pid}`);
      try { process.kill(-pid, signal as NodeJS.Signals); } catch { entry.proc.kill(signal as NodeJS.Signals); }
      procs.delete(pid);
      return { content: [{ type: 'text', text: `killed pid=${pid} signal=${signal}` }], structuredContent: { pid, signal } };
    },
  });

  registerTool({
    name: 'list_processes',
    description: 'List background processes started by this MCP server.',
    inputSchema: z.object({}),
    handler: async () => {
      const list = Array.from(procs.entries()).map(([pid, e]) => ({ pid, command: (e.proc as any).spawncmd ?? 'unknown' }));
      return { content: [{ type: 'text', text: JSON.stringify(list, null, 2) }], structuredContent: { processes: list } };
    },
  });

  registerTool({
    name: 'wait_process',
    description: 'Wait for a background process to exit and return its output.',
    inputSchema: z.object({ pid: z.number(), timeout: z.number().int().positive().default(300000) }),
    handler: async (input: any) => {
      const { pid, timeout } = input;
      const entry = procs.get(pid);
      if (!entry) throw new Error(`process_not_found: pid=${pid}`);
      const code = await new Promise<number | null>((resolve) => {
        entry.proc.on('close', (c) => resolve(c ?? null));
        setTimeout(() => resolve(null), timeout);
      });
      procs.delete(pid);
      return {
        content: [{ type: 'text', text: `pid=${pid} exit_code=${code}\nstdout:\n${entry.out.join('')}\nstderr:\n${entry.err.join('')}` }],
        structuredContent: { pid, exitCode: code, stdout: entry.out.join(''), stderr: entry.err.join('') },
      };
    },
  });

  try {
    const pty = require('node-pty');
    registerTool({
      name: 'pty_open_session',
      description: 'Open a PTY session (vim, ssh, REPL, interactive installers).',
      inputSchema: z.object({ command: z.string().default('bash'), args: z.array(z.string()).default([]), cwd: z.string().optional(), cols: z.number().int().positive().default(80), rows: z.number().int().positive().default(24), env: z.record(z.string()).optional() }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
      handler: async (input: any) => {
        checkEmergencyStop();
        const cfg = getCurrentConfig();
        const { command, args, cwd, cols, rows, env } = input;
        const ok = isCommandAllowed(command, args, cfg);
        if (!ok.allowed) throw new Error(`command_rejected: ${ok.reason}`);
        const ptyProc = pty.spawn(command, args, { cwd, env: sanitizeEnv(env), cols, rows });
        const id = String(ptyProc.pid);
        registerProc(ptyProc.pid, ptyProc as any);
        return { content: [{ type: 'text', text: `pty_session id=${id} pid=${ptyProc.pid}` }], structuredContent: { id, pid: ptyProc.pid } };
      },
    });
    registerTool({
      name: 'pty_write_session',
      description: 'Write to a PTY session.',
      inputSchema: z.object({ id: z.string(), data: z.string() }),
      handler: async (input: any) => {
        const { id, data } = input;
        const entry = procs.get(Number(id));
        if (!entry) throw new Error(`session_not_found: id=${id}`);
        (entry.proc as any).write(data);
        return { content: [{ type: 'text', text: `wrote to session ${id}` }] };
      },
    });
    registerTool({
      name: 'pty_read_session',
      description: 'Read PTY session output (incremental).',
      inputSchema: z.object({ id: z.string(), offset: z.number().int().min(0).default(0), limit: z.number().int().positive().default(1024 * 1024) }),
      handler: async (input: any) => {
        const { id, offset, limit } = input;
        const entry = procs.get(Number(id));
        if (!entry) throw new Error(`session_not_found: id=${id}`);
        const out = entry.out.join('').slice(offset, offset + limit);
        return { content: [{ type: 'text', text: out }], structuredContent: { id, output: out } };
      },
    });
    registerTool({
      name: 'pty_close_session',
      description: 'Close a PTY session.',
      inputSchema: z.object({ id: z.string() }),
      annotations: { destructiveHint: true },
      handler: async (input: any) => {
        const { id } = input;
        const entry = procs.get(Number(id));
        if (!entry) throw new Error(`session_not_found: id=${id}`);
        entry.proc.kill();
        procs.delete(Number(id));
        return { content: [{ type: 'text', text: `closed session ${id}` }] };
      },
    });
    registerTool({
      name: 'pty_resize_session',
      description: 'Resize a PTY session.',
      inputSchema: z.object({ id: z.string(), cols: z.number().int().positive(), rows: z.number().int().positive() }),
      handler: async (input: any) => {
        const { id, cols, rows } = input;
        const entry = procs.get(Number(id));
        if (!entry) throw new Error(`session_not_found: id=${id}`);
        (entry.proc as any).resize(cols, rows);
        return { content: [{ type: 'text', text: `resized session ${id} ${cols}x${rows}` }] };
      },
    });
  } catch {
    // node-pty unavailable
  }
}

function truncate(s: string, max: number): string {
  if (Buffer.byteLength(s) <= max) return s;
  return s.slice(0, max) + `\n...[output truncated at ${max} bytes]...`;
}
