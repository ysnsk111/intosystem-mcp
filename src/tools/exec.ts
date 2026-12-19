// SPDX-License-Identifier: GPL-3.0-only
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const exec = promisify(execFile) as (file: string, args?: string[], opts?: any) => Promise<{ stdout: string; stderr: string }>;

export interface CmdResult { stdout: string; stderr: string; code: number; }

export async function runCmd(file: string, args: string[] = [], opts: any = {}): Promise<CmdResult> {
  try {
    const { stdout, stderr } = await exec(file, args, opts);
    return { stdout: String(stdout ?? ''), stderr: String(stderr ?? ''), code: 0 };
  } catch (e: any) {
    return {
      stdout: String(e.stdout ?? ''),
      stderr: String(e.stderr ?? (e instanceof Error ? e.message : String(e))),
      code: Number(e.code ?? 1),
    };
  }
}

export { exec };
