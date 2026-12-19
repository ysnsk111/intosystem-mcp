// SPDX-License-Identifier: GPL-3.0-only
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { Config } from '../config.js';
import { registerTerminalTools } from './terminal.js';
import { registerFilesystemTools } from './filesystem.js';
import { registerGitTools } from './git.js';
import { registerDevTools } from './dev.js';
import { registerDesktopTools } from './desktop.js';
import { registerSystemTools } from './system.js';
import { registerBrowserTools } from './browser.js';

export function registerAllTools(server: Server, cfg: Config): void {
  const groups = cfg.tools.groups;

  if (groups.terminal !== false) registerTerminalTools();
  if (groups.filesystem !== false) registerFilesystemTools();
  if (groups.git !== false) registerGitTools();
  if (groups.dev !== false) registerDevTools();
  if (groups.browser !== false) registerBrowserTools();
  if (groups.desktop !== false) registerDesktopTools();
  if (groups.system !== false) registerSystemTools();

  // tool count guard: warn if > 30
  const count = require('../tools/registry.js').toolRegistry.size;
  if (count > 30) {
    process.stderr.write(`[my-mcp] WARN: ${count} tools registered (>30). Consider disabling some groups for better agent precision.\n`);
  }
}
