// SPDX-License-Identifier: GPL-3.0-only
import { z } from 'zod';
import { homedir } from 'node:os';
import path from 'node:path';

export interface Prompt {
  name: string;
  description: string;
  arguments?: Array<{ name: string; description: string; required?: boolean }>;
}

export function listPrompts(): Prompt[] {
  return [
    {
      name: 'fix_failed_tests',
      description: 'Analyze failed tests and propose fixes',
      arguments: [{ name: 'cwd', description: 'Project directory', required: true }, { name: 'testCommand', description: 'Test command (default npm test)', required: false }],
    },
    {
      name: 'organize_downloads',
      description: 'Organize the Downloads directory by file type',
      arguments: [{ name: 'downloadsDir', description: 'Path to Downloads dir', required: false }],
    },
    {
      name: 'secure_review',
      description: 'Review a file for secrets and security issues before sharing',
      arguments: [{ name: 'path', description: 'File path to review', required: true }],
    },
    {
      name: 'hyprland_rice_review',
      description: 'Review Hyprland config and suggest improvements',
      arguments: [{ name: 'configPath', description: 'Path to hyprland.conf', required: false }],
    },
  ];
}

export async function getPrompt(name: string, args: Record<string, unknown>): Promise<{ description: string; messages: Array<{ role: string; content: { type: 'text'; text: string } }> }> {
  const cwd = (args.cwd ?? args.downloadsDir ?? args.path ?? args.configPath ?? process.cwd()) as string;
  switch (name) {
    case 'fix_failed_tests': {
      const testCommand = (args.testCommand ?? 'npm test') as string;
      return {
        description: 'Analyze failed tests and propose fixes',
        messages: [
          { role: 'user', content: { type: 'text', text: `Run the tests in ${cwd} with: ${testCommand}\nIf they fail, capture the full error output, identify the failing tests and root cause, then propose a minimal patch. Do not run destructive git operations without confirmation.` } },
        ],
      };
    }
    case 'organize_downloads': {
      const dir = (args.downloadsDir ?? path.join(homedir(), 'Downloads')) as string;
      return {
        description: 'Organize the Downloads directory by file type',
        messages: [
          { role: 'user', content: { type: 'text', text: `List files in ${dir}, group them by extension (images, documents, archives, installers, others), and propose a move plan. Only move files after explicit confirmation.` } },
        ],
      };
    }
    case 'secure_review': {
      return {
        description: 'Review a file for secrets and security issues before sharing',
        messages: [
          { role: 'user', content: { type: 'text', text: `Scan ${cwd} for hardcoded secrets (API keys, tokens, passwords), private keys, and PII. Report findings with line numbers and suggest remediation (move secrets to environment variables / secret-tool). Do not print the actual secret values.` } },
        ],
      };
    }
    case 'hyprland_rice_review': {
      const configPath = (args.configPath ?? path.join(homedir(), '.config', 'hypr', 'hyprland.conf')) as string;
      return {
        description: 'Review Hyprland config and suggest improvements',
        messages: [
          { role: 'user', content: { type: 'text', text: `Read ${configPath} and review: keybinds, window rules, decorations, autostart apps. Suggest Hyprland-specific improvements and warn about any unsafe binds (e.g. exec of untrusted commands).` } },
        ],
      };
    }
    default:
      throw new Error(`unknown_prompt: ${name}`);
  }
}
