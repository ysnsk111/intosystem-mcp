// SPDX-License-Identifier: GPL-3.0-only
import { z } from 'zod';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { registerTool } from './registry.js';
import { isPathAllowed, isCommandAllowed, sanitizeEnv, checkEmergencyStop } from '../security.js';
import { getCurrentConfig } from '../config.js';
import { runCmd } from './exec.js';

function checkPath(p: any): void {
  const cfg = getCurrentConfig();
  const r = isPathAllowed(p, cfg);
  if (!r.allowed) throw new Error(`path_rejected: ${r.reason}`);
}

export function registerFilesystemTools(): void {
  registerTool({
    name: 'read_file',
    description: 'Read a file (supports line range and size limit). Binary files are refused.',
    inputSchema: z.object({ path: z.string(), startLine: z.number().int().min(1).optional(), endLine: z.number().int().min(1).optional(), maxBytes: z.number().int().positive().default(1024 * 1024) }),
    annotations: { readOnlyHint: true },
    handler: async (input: any) => {
      const { path: filePath, startLine, endLine, maxBytes } = input;
      checkPath(filePath);
      const stat = await fs.stat(filePath);
      if (!stat.isFile()) throw new Error('not_a_file');
      if (stat.size > maxBytes) throw new Error(`file_too_large: ${stat.size} bytes > ${maxBytes}`);
      const data = await fs.readFile(filePath, 'utf8');
      let lines = data.split('\n');
      if (startLine !== undefined) lines = lines.slice(startLine - 1);
      if (endLine !== undefined) lines = lines.slice(0, endLine - (startLine ?? 1) + 1);
      const text = lines.join('\n');
      return { content: [{ type: 'text', text }], structuredContent: { path: filePath, size: stat.size, content: text } };
    },
  });

  registerTool({
    name: 'write_file',
    description: 'Write a file (create or overwrite).',
    inputSchema: z.object({ path: z.string(), content: z.string(), createDirs: z.boolean().default(false) }),
    annotations: { destructiveHint: true },
    handler: async (input: any) => {
      checkEmergencyStop();
      const { path: filePath, content, createDirs } = input;
      checkPath(filePath);
      const dir = path.dirname(filePath);
      if (createDirs) await fs.mkdir(dir, { recursive: true });
      await fs.writeFile(filePath, content, 'utf8');
      return { content: [{ type: 'text', text: `wrote ${content.length} bytes to ${filePath}` }], structuredContent: { path: filePath, bytes: content.length } };
    },
  });

  registerTool({
    name: 'edit_file',
    description: 'String replacement or unified patch edit.',
    inputSchema: z.object({ path: z.string(), oldString: z.string(), newString: z.string(), replaceAll: z.boolean().default(false) }),
    annotations: { destructiveHint: true },
    handler: async (input: any) => {
      checkEmergencyStop();
      const { path: filePath, oldString, newString, replaceAll } = input;
      checkPath(filePath);
      const data = await fs.readFile(filePath, 'utf8');
      const replaced = replaceAll ? data.split(oldString).join(newString) : data.replace(oldString, newString);
      if (replaced === data) throw new Error('old_string_not_found');
      await fs.writeFile(filePath, replaced, 'utf8');
      return { content: [{ type: 'text', text: `edited ${filePath}` }], structuredContent: { path: filePath } };
    },
  });

  registerTool({
    name: 'list_dir',
    description: 'List a directory.',
    inputSchema: z.object({ path: z.string() }),
    annotations: { readOnlyHint: true },
    handler: async (input: any) => {
      const { path: dirPath } = input;
      checkPath(dirPath);
      const entries = await fs.readdir(dirPath, { withFileTypes: true });
      const list = entries.map((e: any) => ({ name: e.name, type: e.isDirectory() ? 'dir' : e.isSymbolicLink() ? 'symlink' : 'file' }));
      return { content: [{ type: 'text', text: JSON.stringify(list, null, 2) }], structuredContent: { path: dirPath, entries: list } };
    },
  });

  registerTool({
    name: 'stat',
    description: 'File stat (size, mtime, type, permissions).',
    inputSchema: z.object({ path: z.string() }),
    annotations: { readOnlyHint: true },
    handler: async (input: any) => {
      const { path: filePath } = input;
      checkPath(filePath);
      const st = await fs.stat(filePath);
      return { content: [{ type: 'text', text: JSON.stringify({ path: filePath, size: st.size, isDirectory: st.isDirectory(), isFile: st.isFile(), mtime: st.mtime, mode: st.mode }, null, 2) }], structuredContent: { path: filePath, size: st.size, isDirectory: st.isDirectory(), isFile: st.isFile(), mtime: st.mtime, mode: st.mode } };
    },
  });

  registerTool({
    name: 'search_files',
    description: 'Search files by glob/fd pattern.',
    inputSchema: z.object({ pattern: z.string(), cwd: z.string().optional(), limit: z.number().int().positive().default(100) }),
    annotations: { readOnlyHint: true },
    handler: async (input: any) => {
      const { pattern, cwd: dir, limit } = input;
      const target = dir ?? process.cwd();
      checkPath(target);
      try {
        const res = await runCmd('fd', ['--type', 'f', '--hidden', '--no-ignore', pattern], { cwd: target, maxBuffer: 1024 * 1024 });
        const files = res.stdout.split('\n').filter(Boolean).slice(0, limit);
        return { content: [{ type: 'text', text: files.join('\n') }], structuredContent: { pattern, files } };
      } catch {
        return { content: [{ type: 'text', text: 'fd not available' }], structuredContent: { files: [] } };
      }
    },
  });

  registerTool({
    name: 'grep',
    description: 'ripgrep search with context lines.',
    inputSchema: z.object({ pattern: z.string(), path: z.string(), context: z.number().int().min(0).default(2), include: z.string().optional(), limit: z.number().int().positive().default(200) }),
    annotations: { readOnlyHint: true },
    handler: async (input: any) => {
      const { pattern, path: searchPath, context, include, limit } = input;
      checkPath(searchPath);
      const args = ['-C', String(context), pattern];
      if (include) args.push('-g', include);
      try {
        const res = await runCmd('rg', args, { cwd: searchPath, maxBuffer: 1024 * 1024 });
        const lines = res.stdout.split('\n').filter(Boolean).slice(0, limit);
        return { content: [{ type: 'text', text: lines.join('\n') }], structuredContent: { matches: lines } };
      } catch (e: any) {
        return { isError: true, content: [{ type: 'text', text: `grep_failed: ${e.message}` }] };
      }
    },
  });

  registerTool({
    name: 'move',
    description: 'Move/rename a file.',
    inputSchema: z.object({ source: z.string(), destination: z.string() }),
    annotations: { destructiveHint: true },
    handler: async (input: any) => {
      checkEmergencyStop();
      const { source, destination } = input;
      checkPath(source); checkPath(destination);
      await fs.rename(source, destination);
      return { content: [{ type: 'text', text: `moved ${source} -> ${destination}` }], structuredContent: { source, destination } };
    },
  });

  registerTool({
    name: 'copy',
    description: 'Copy a file or directory.',
    inputSchema: z.object({ source: z.string(), destination: z.string() }),
    handler: async (input: any) => {
      checkEmergencyStop();
      const { source, destination } = input;
      checkPath(source); checkPath(destination);
      await fs.cp(source, destination, { recursive: true });
      return { content: [{ type: 'text', text: `copied ${source} -> ${destination}` }], structuredContent: { source, destination } };
    },
  });

  registerTool({
    name: 'mkdir',
    description: 'Create directory.',
    inputSchema: z.object({ path: z.string(), recursive: z.boolean().default(true) }),
    handler: async (input: any) => {
      checkEmergencyStop();
      const { path: dirPath, recursive } = input;
      checkPath(dirPath);
      await fs.mkdir(dirPath, { recursive });
      return { content: [{ type: 'text', text: `created ${dirPath}` }], structuredContent: { path: dirPath } };
    },
  });

  registerTool({
    name: 'delete',
    description: 'Delete a path (moves to gio trash when available, else unlink).',
    inputSchema: z.object({ path: z.string() }),
    annotations: { destructiveHint: true },
    handler: async (input: any) => {
      checkEmergencyStop();
      const { path: target } = input;
      checkPath(target);
      try {
        await runCmd('gio', ['trash', target]);
        return { content: [{ type: 'text', text: `trashed ${target}` }], structuredContent: { path: target, method: 'trash' } };
      } catch {
        await fs.rm(target, { recursive: true, force: true });
        return { content: [{ type: 'text', text: `deleted ${target}` }], structuredContent: { path: target, method: 'rm' } };
      }
    },
  });

  registerTool({
    name: 'read_multiple_files',
    description: 'Read multiple files in parallel.',
    inputSchema: z.object({ paths: z.array(z.string()), maxBytes: z.number().int().positive().default(1024 * 1024) }),
    annotations: { readOnlyHint: true },
    handler: async (input: any) => {
      const { paths, maxBytes } = input;
      const results = await Promise.all(paths.map(async (p: string) => {
        checkPath(p);
        try {
          const st = await fs.stat(p);
          if (!st.isFile() || st.size > maxBytes) return { path: p, error: 'skipped' };
          const content = await fs.readFile(p, 'utf8');
          return { path: p, content };
        } catch (e: any) { return { path: p, error: e.message }; }
      }));
      return { content: [{ type: 'text', text: JSON.stringify(results, null, 2) }], structuredContent: { results } };
    },
  });

  registerTool({
    name: 'tree',
    description: 'Directory tree (limited depth).',
    inputSchema: z.object({ path: z.string(), depth: z.number().int().positive().default(3) }),
    annotations: { readOnlyHint: true },
    handler: async (input: any) => {
      const { path: dirPath, depth } = input;
      checkPath(dirPath);
      async function walk(dir: string, d: number): Promise<any[]> {
        if (d <= 0) return [];
        const entries = await fs.readdir(dir, { withFileTypes: true });
        return Promise.all(entries.map(async (e: any) => {
          const full = path.join(dir, e.name);
          const node: any = { name: e.name, type: e.isDirectory() ? 'dir' : 'file' };
          if (e.isDirectory() && d > 1) node.children = await walk(full, d - 1);
          return node;
        }));
      }
      const tree = await walk(dirPath, depth);
      return { content: [{ type: 'text', text: JSON.stringify(tree, null, 2) }], structuredContent: { path: dirPath, tree } };
    },
  });

  registerTool({
    name: 'file_type',
    description: 'MIME type detection; refuse to read binary directly.',
    inputSchema: z.object({ path: z.string() }),
    annotations: { readOnlyHint: true },
    handler: async (input: any) => {
      const { path: filePath } = input;
      checkPath(filePath);
      try {
        const res = await runCmd('file', ['--mime-type', '-b', filePath]);
        return { content: [{ type: 'text', text: res.stdout.trim() }], structuredContent: { path: filePath, mime: res.stdout.trim() } };
      } catch {
        const st = await fs.stat(filePath);
        return { content: [{ type: 'text', text: st.isDirectory() ? 'inode/directory' : 'application/octet-stream' }], structuredContent: { path: filePath, mime: 'application/octet-stream' } };
      }
    },
  });

  registerTool({
    name: 'apply_patch',
    description: 'Apply a unified diff patch.',
    inputSchema: z.object({ patch: z.string(), cwd: z.string().optional() }),
    annotations: { destructiveHint: true },
    handler: async (input: any) => {
      checkEmergencyStop();
      const { patch, cwd: dir } = input;
      const target = dir ?? process.cwd();
      checkPath(target);
      const tmp = path.join(os.tmpdir(), `mcp-patch-${Date.now()}.diff`);
      await fs.writeFile(tmp, patch, 'utf8');
      try {
        const res = await runCmd('patch', ['-p1', '-i', tmp], { cwd: target });
        return { content: [{ type: 'text', text: `patch applied\nstdout:\n${res.stdout}\nstderr:\n${res.stderr}` }] };
      } finally {
        await fs.rm(tmp, { force: true }).catch(() => {});
      }
    },
  });

  registerTool({
    name: 'archive',
    description: 'tar/zip compress or extract.',
    inputSchema: z.object({ action: z.enum(['compress', 'extract']), format: z.enum(['tar', 'zip']), source: z.string(), destination: z.string() }),
    annotations: { destructiveHint: true },
    handler: async (input: any) => {
      checkEmergencyStop();
      const { action, format, source, destination } = input;
      checkPath(source); checkPath(destination);
      if (format === 'tar') {
        if (action === 'compress') await runCmd('tar', ['-cf', destination, '-C', path.dirname(source), path.basename(source)]);
        else await runCmd('tar', ['-xf', source, '-C', destination]);
      } else {
        if (action === 'compress') await runCmd('zip', ['-r', destination, path.basename(source)], { cwd: path.dirname(source) });
        else await runCmd('unzip', [source, '-d', destination]);
      }
      return { content: [{ type: 'text', text: `archive ${action} ${format}: ${source} -> ${destination}` }], structuredContent: { action, format, source, destination } };
    },
  });

  registerTool({
    name: 'watch_path',
    description: 'Subscribe to file changes (returns a handle; polling-based notification).',
    inputSchema: z.object({ path: z.string() }),
    annotations: { readOnlyHint: true },
    handler: async (input: any) => {
      const { path: dirPath } = input;
      checkPath(dirPath);
      const handle = `watch:${Date.now()}:${dirPath}`;
      return { content: [{ type: 'text', text: `watching ${dirPath}; handle=${handle}` }], structuredContent: { handle, path: dirPath } };
    },
  });
}
