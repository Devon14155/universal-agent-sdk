import type { Tool, ToolContext, ToolExecution, ToolSpec } from "../types.js";

/**
 * MCP (Model Context Protocol) bridge — load tools from external MCP servers
 * (stdio or SSE) and expose them as native agent tools. Codex (codex-mcp) and
 * openCode both integrate MCP; this gives hosts a zero-dependency starter.
 *
 * Usage:
 *   const mcpTools = await loadMcpTools({
 *     command: "npx",
 *     args: ["-y", "@modelcontextprotocol/server-filesystem", "/tmp"],
 *   });
 *   for (const t of mcpTools) agent.registerTool(t);
 */

export interface McpServerConfig {
  /** For stdio servers: executable + args. */
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  /** For SSE servers: endpoint URL. */
  url?: string;
}

interface McpToolDescriptor {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

export async function loadMcpTools(config: McpServerConfig): Promise<Tool[]> {
  if (config.url) return loadSseTools(config.url);
  if (config.command) return loadStdioTools(config);
  throw new Error("McpServerConfig requires either `url` (SSE) or `command` (stdio)");
}

async function loadSseTools(url: string): Promise<Tool[]> {
  // Lightweight SSE client: connect, send initialize + tools/list, parse.
  const res = await fetch(url, { headers: { Accept: "text/event-stream" } });
  if (!res.body) throw new Error("No SSE body from MCP endpoint");
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let sessionId = "";
  const tools: McpToolDescriptor[] = [];

  const post = async (body: unknown) => {
    const r = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...(sessionId ? { "mcp-session-id": sessionId } : {}) },
      body: JSON.stringify(body),
    });
    sessionId = r.headers.get("mcp-session-id") ?? sessionId;
  };

  // Read the stream until we see the endpoint event (server ready).
  let endpointFound = false;
  for (;;) {
    const { done, value } = await reader.read();
    if (done || endpointFound) break;
    buffer += decoder.decode(value, { stream: true });
    const lines = buffer.split("\n");
    buffer = lines.pop() ?? "";
    for (const line of lines) {
      if (line.startsWith("event: endpoint")) endpointFound = true;
      const m = line.match(/^data:\s*(\S+)$/);
      if (m) {
        const r = await fetch(m[1]!, { headers: { Accept: "text/event-stream" } });
        sessionId = r.headers.get("mcp-session-id") ?? sessionId;
      }
    }
  }

  await post({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "omni-agent", version: "0.1.0" } } });
  await post({ jsonrpc: "2.0", method: "notifications/initialized" });
  const listRes = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...(sessionId ? { "mcp-session-id": sessionId } : {}) },
    body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }),
  });
  const body = (await listRes.json()) as { result?: { tools?: McpToolDescriptor[] } };
  for (const t of body.result?.tools ?? []) tools.push(t);

  // Wrap each MCP tool as a native Tool that re-POSTs tools/call.
  return tools.map(
    (t): Tool => ({
      spec: { name: t.name, description: t.description.slice(0, 500), parameters: (t.inputSchema ?? { type: "object" }) as unknown as ToolSpec["parameters"], sensitivity: "safe" },
      execute: async (args, ctx): Promise<ToolExecution> => {
        try {
          const callRes = await fetch(url, {
            method: "POST",
            headers: { "Content-Type": "application/json", ...(sessionId ? { "mcp-session-id": sessionId } : {}) },
            body: JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: t.name, arguments: args } }),
            signal: ctx.signal,
          });
          const callBody = (await callRes.json()) as {
            result?: { content?: { type: string; text?: string }[] };
            error?: { message?: string };
          };
          if (callBody.error) return { content: `MCP error: ${callBody.error.message}`, isError: true };
          const texts = callBody.result?.content?.map((c) => c.text ?? "").join("\n") ?? "(no content)";
          return { content: texts.slice(0, 40_000) };
        } catch (err) {
          return { content: `MCP call failed: ${(err as Error).message}`, isError: true };
        }
      },
    }),
  );
}

async function loadStdioTools(config: McpServerConfig): Promise<Tool[]> {
  const { spawn } = await import("node:child_process");
  const proc = spawn(config.command!, config.args ?? [], {
    stdio: ["pipe", "pipe", "pipe"],
    env: { ...process.env, ...config.env },
  });

  let buffer = "";
  let nextId = 1;
  const pending = new Map<number, (value: unknown) => void>();

  proc.stdout.on("data", (chunk: Buffer) => {
    buffer += chunk.toString();
    let idx = buffer.indexOf("\n");
    while (idx !== -1) {
      const line = buffer.slice(0, idx).trim();
      buffer = buffer.slice(idx + 1);
      idx = buffer.indexOf("\n");
      if (!line) continue;
      try {
        const msg = JSON.parse(line) as { id?: number; result?: unknown };
        if (msg.id !== undefined) pending.get(msg.id)?.(msg.result);
      } catch {
        // skip non-JSON lines
      }
    }
  });

  const call = (method: string, params: unknown): Promise<unknown> =>
    new Promise((resolve) => {
      const id = nextId++;
      pending.set(id, resolve);
      proc.stdin!.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    });

  await call("initialize", { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "omni-agent", version: "0.1.0" } });
  void call("notifications/initialized", {});
  const listBody = (await call("tools/list", {})) as { tools?: McpToolDescriptor[] };

  return (listBody.tools ?? []).map(
    (t): Tool => ({
      spec: { name: t.name, description: t.description.slice(0, 500), parameters: (t.inputSchema ?? { type: "object" }) as unknown as ToolSpec["parameters"], sensitivity: "safe" },
      execute: async (args, ctx): Promise<ToolExecution> => {
        try {
          const callBody = (await call("tools/call", { name: t.name, arguments: args })) as {
            content?: { type: string; text?: string }[];
          };
          const texts = callBody.content?.map((c) => c.text ?? "").join("\n") ?? "(no content)";
          void ctx;
          return { content: texts.slice(0, 40_000) };
        } catch (err) {
          return { content: `MCP call failed: ${(err as Error).message}`, isError: true };
        }
      },
    }),
  );
}
