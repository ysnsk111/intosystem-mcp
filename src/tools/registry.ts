// SPDX-License-Identifier: GPL-3.0-only
import { z } from 'zod';
import { zodToJsonSchema } from 'zod-to-json-schema';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { Config } from '../config.js';
import { auditLog, checkEmergencyStop } from '../security.js';

export type ToolHandler = (args: Record<string, unknown>) => Promise<{
  content: Array<{ type: 'text'; text: string } | { type: 'image'; data: string; mimeType: string }>;
  structuredContent?: unknown;
  isError?: boolean;
}>;

export interface ToolDef {
  name: string;
  description: string;
  inputSchema: z.ZodTypeAny;
  annotations?: {
    readOnlyHint?: boolean;
    destructiveHint?: boolean;
    idempotentHint?: boolean;
    openWorldHint?: boolean;
  };
  handler: ToolHandler;
}

export const toolRegistry = new Map<string, ToolDef>();

export function registerTool(def: ToolDef): void {
  toolRegistry.set(def.name, def);
}

export function listToolDefs(): ToolDef[] {
  return Array.from(toolRegistry.values());
}

export async function callTool(name: string, args: unknown): Promise<any> {
  checkEmergencyStop();
  const def = toolRegistry.get(name);
  if (!def) {
    throw new Error(`tool_not_found: ${name}`);
  }
  const parsed = def.inputSchema.parse(args);
  const result = await def.handler(parsed as Record<string, unknown>);
  auditLog(name, parsed, result, undefined);
  return result;
}

export function registerAllTools(server: any, cfg: Config): void {
  // tools/list
  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: listToolDefs().map((d) => ({
      name: d.name,
      description: d.description,
      inputSchema: zodToJsonSchema(d.inputSchema as any) ?? {},
      annotations: d.annotations,
    })),
  }));

  // tools/call
  server.setRequestHandler(CallToolRequestSchema, async (req) => {
    const name = req.params.name as string;
    const result = await callTool(name, req.params.arguments ?? {});
    return {
      content: result.content ?? [{ type: 'text', text: JSON.stringify(result.structuredContent ?? result) }],
      structuredContent: result.structuredContent,
      isError: result.isError,
    };
  });
}
