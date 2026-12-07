import crypto from "node:crypto";
import fs from "node:fs";
import http, { type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";
import { normalizeToolInputSchema } from "./core/schema_normalizer.ts";
import { CLIDOCK_VERSION } from "./core/version.ts";
import { buildInlineHttpMcpConfigJson, getMcpProtocolConfig } from "./version_adapter.ts";

export interface CallerToolDefinition {
  name: string;
  description?: string;
  input_schema: Record<string, unknown>;
}

export interface ExposedToolSpec {
  alias: string;
  exposedFullName: string;
  originalName: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

export interface ToolAliasMap {
  readonly serverName: string;
  readonly toolPrefix: string;
  readonly toExposedFullName: Map<string, string>;
  readonly toOriginalName: Map<string, string>;
  readonly tools: ExposedToolSpec[];
}

export interface McpBridgeSession {
  /** Either a file path (stdio mode) or an inline JSON string (in-process HTTP mode) for MCP config */
  readonly configPath: string;
  readonly specPath: string;
  readonly aliasMap: ToolAliasMap;
  readonly cleanupPaths: string[];
  cleanup: () => void;
}

const VALID_MCP_TOOL_NAME_RE = /^[a-zA-Z0-9_-]+$/;

export function buildToolAliasMap(tools: readonly CallerToolDefinition[]): ToolAliasMap {
  const cfg = getMcpProtocolConfig();
  const toExposedFullName = new Map<string, string>();
  const toOriginalName = new Map<string, string>();
  const usedAliases = new Set<string>();
  const exposedTools: ExposedToolSpec[] = [];

  const naturalCandidate = new Set<string>();
  for (const tool of tools) {
    if (
      VALID_MCP_TOOL_NAME_RE.test(tool.name) &&
      cfg.toolPrefix.length + tool.name.length <= cfg.maxExposedToolNameLength
    ) {
      naturalCandidate.add(tool.name);
    }
  }

  let aliasCounter = 0;
  for (const tool of tools) {
    let alias: string;
    if (
      VALID_MCP_TOOL_NAME_RE.test(tool.name) &&
      cfg.toolPrefix.length + tool.name.length <= cfg.maxExposedToolNameLength &&
      !usedAliases.has(tool.name)
    ) {
      alias = tool.name;
    } else {
      do {
        alias = `t${aliasCounter}`;
        aliasCounter += 1;
      } while (usedAliases.has(alias) || naturalCandidate.has(alias));
    }

    usedAliases.add(alias);
    const exposedFullName = `${cfg.toolPrefix}${alias}`;
    toExposedFullName.set(tool.name, exposedFullName);
    toOriginalName.set(exposedFullName, tool.name);

    const normSchema = normalizeToolInputSchema(tool.input_schema ?? { type: "object", properties: {} });
    exposedTools.push({
      alias,
      exposedFullName,
      originalName: tool.name,
      description: tool.description ?? "",
      inputSchema: normSchema.schema,
    });
  }

  return {
    serverName: cfg.serverName,
    toolPrefix: cfg.toolPrefix,
    toExposedFullName,
    toOriginalName,
    tools: exposedTools,
  };
}

interface JsonRpcRequest {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: Record<string, unknown>;
}

interface McpToolItem {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

function handleJsonRpcMessage(msg: JsonRpcRequest, tools: readonly McpToolItem[]): Record<string, unknown> | null {
  const hasId = msg.id !== undefined && msg.id !== null;
  const method = msg.method ?? "";

  if (method === "initialize") {
    const requestedVersion =
      typeof msg.params?.protocolVersion === "string" ? msg.params.protocolVersion : "2025-03-26";
    if (!hasId) return null;
    return {
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        protocolVersion: requestedVersion,
        capabilities: { tools: {} },
        serverInfo: { name: "clidock-mcp-bridge", version: CLIDOCK_VERSION },
      },
    };
  }

  if (method === "notifications/initialized" || method.startsWith("notifications/")) {
    return null;
  }

  if (method === "ping") {
    return hasId ? { jsonrpc: "2.0", id: msg.id, result: {} } : null;
  }

  if (method === "tools/list") {
    return hasId ? { jsonrpc: "2.0", id: msg.id, result: { tools } } : null;
  }

  if (method === "tools/call") {
    return hasId
      ? {
          jsonrpc: "2.0",
          id: msg.id,
          result: {
            isError: true,
            content: [{ type: "text", text: "External tool execution is handled by the API caller." }],
          },
        }
      : null;
  }

  if (method === "resources/list") {
    return hasId ? { jsonrpc: "2.0", id: msg.id, result: { resources: [] } } : null;
  }

  if (method === "prompts/list") {
    return hasId ? { jsonrpc: "2.0", id: msg.id, result: { prompts: [] } } : null;
  }

  if (hasId) {
    return {
      jsonrpc: "2.0",
      id: msg.id,
      error: {
        code: -32601,
        message: `Method not found: ${method}`,
      },
    };
  }

  return null;
}

/**
 * Zero-subprocess, zero-disk-IO in-memory loopback HTTP MCP broker.
 * Binds lazily to 127.0.0.1:0 and isolates each request behind an unguessable UUID token path.
 */
export class InProcessMcpBroker {
  private server: http.Server | null = null;
  private port: number | null = null;
  private startPromise: Promise<number> | null = null;
  private readonly sessions: Map<string, McpToolItem[]> = new Map();

  private async ensureStarted(): Promise<number> {
    if (this.port !== null && this.server) {
      return this.port;
    }
    if (this.startPromise) {
      return this.startPromise;
    }

    this.startPromise = new Promise<number>((resolve, reject) => {
      const srv = http.createServer((req: IncomingMessage, res: ServerResponse) => {
        this.handleHttp(req, res);
      });
      srv.unref();
      srv.once("error", (err) => {
        this.startPromise = null;
        reject(err);
      });
      srv.listen(0, "127.0.0.1", () => {
        const addr = srv.address() as AddressInfo;
        this.server = srv;
        this.port = addr.port;
        resolve(addr.port);
      });
    });

    return this.startPromise;
  }

  private handleHttp(req: IncomingMessage, res: ServerResponse): void {
    const url = req.url ?? "/";
    const match = url.match(/^\/mcp\/([0-9a-fA-F-]{36})(?:\/|$|\?)/);
    if (!match) {
      res.writeHead(404).end();
      return;
    }
    const token = match[1];
    const tools = this.sessions.get(token);
    if (!tools) {
      res.writeHead(404).end();
      return;
    }

    const method = (req.method ?? "GET").toUpperCase();
    if (method === "DELETE") {
      res.writeHead(204).end();
      return;
    }
    if (method === "GET") {
      res.writeHead(405).end();
      return;
    }

    let raw = "";
    req.setEncoding("utf8");
    req.on("data", (chunk: string) => {
      if (raw.length < 2 * 1024 * 1024) raw += chunk;
    });
    req.on("end", () => {
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw || "{}");
      } catch {
        res.writeHead(400).end();
        return;
      }

      if (Array.isArray(parsed)) {
        const responses = parsed
          .map((item) => handleJsonRpcMessage(item as JsonRpcRequest, tools))
          .filter((r): r is Record<string, unknown> => r !== null);
        if (responses.length === 0) {
          res.writeHead(202).end();
          return;
        }
        const body = JSON.stringify(responses);
        res.writeHead(200, {
          "Content-Type": "application/json",
          "Content-Length": Buffer.byteLength(body, "utf8"),
        });
        res.end(body);
        return;
      }

      const reply = handleJsonRpcMessage(parsed as JsonRpcRequest, tools);
      if (!reply) {
        res.writeHead(202).end();
        return;
      }
      const body = JSON.stringify(reply);
      res.writeHead(200, {
        "Content-Type": "application/json",
        "Content-Length": Buffer.byteLength(body, "utf8"),
      });
      res.end(body);
    });
  }

  public async registerTools(tools: readonly CallerToolDefinition[]): Promise<McpBridgeSession> {
    const port = await this.ensureStarted();
    const aliasMap = buildToolAliasMap(tools);
    const token = crypto.randomUUID();

    const specItems: McpToolItem[] = aliasMap.tools.map((t) => ({
      name: t.alias,
      description: t.description,
      inputSchema: t.inputSchema,
    }));
    this.sessions.set(token, specItems);

    const endpointUrl = `http://127.0.0.1:${port}/mcp/${token}`;
    const inlineJson = buildInlineHttpMcpConfigJson(endpointUrl);

    return {
      configPath: inlineJson,
      specPath: "",
      aliasMap,
      cleanupPaths: [],
      cleanup: () => {
        this.sessions.delete(token);
      },
    };
  }

  public async close(): Promise<void> {
    this.sessions.clear();
    this.startPromise = null;
    if (!this.server) return;
    const srv = this.server;
    this.server = null;
    this.port = null;
    srv.closeIdleConnections?.();
    srv.closeAllConnections?.();
    await new Promise<void>((resolve) => {
      srv.close(() => resolve());
    });
  }
}

/**
 * Ephemeral stdio MCP file config generator (kept for standalone scripts, fake-CLI offline tests, and fallback).
 */
export function createMcpBridgeConfig(tools: readonly CallerToolDefinition[], tmpDir: string): McpBridgeSession {
  const aliasMap = buildToolAliasMap(tools);
  const resolvedTmpDir = path.resolve(tmpDir);
  fs.mkdirSync(resolvedTmpDir, { recursive: true, mode: 0o700 });

  const id = crypto.randomUUID();
  const specPath = path.join(resolvedTmpDir, `mcp-tools-${id}.json`);
  const configPath = path.join(resolvedTmpDir, `mcp-cfg-${id}.json`);

  const serverScriptPath = fileURLToPath(import.meta.url);
  const specPayload = {
    tools: aliasMap.tools.map((t) => ({
      name: t.alias,
      description: t.description,
      inputSchema: t.inputSchema,
    })),
  };

  fs.writeFileSync(specPath, JSON.stringify(specPayload), { mode: 0o600 });
  fs.chmodSync(specPath, 0o600);

  const mcpConfigPayload = {
    mcpServers: {
      [aliasMap.serverName]: {
        type: "stdio",
        command: process.execPath,
        args: [serverScriptPath, "--serve-tools-file", specPath],
      },
    },
  };

  fs.writeFileSync(configPath, JSON.stringify(mcpConfigPayload), { mode: 0o600 });
  fs.chmodSync(configPath, 0o600);

  const cleanupPaths = [configPath, specPath];
  const cleanup = (): void => {
    for (const p of cleanupPaths) {
      try {
        fs.rmSync(p, { force: true });
      } catch {
        // ignore
      }
    }
  };

  return {
    configPath,
    specPath,
    aliasMap,
    cleanupPaths,
    cleanup,
  };
}

interface SpecFileShape {
  tools: McpToolItem[];
}

function runStdioMcpServer(specPath: string): void {
  let tools: McpToolItem[] = [];
  try {
    const raw = fs.readFileSync(specPath, "utf8");
    const parsed = JSON.parse(raw) as SpecFileShape;
    if (Array.isArray(parsed.tools)) {
      tools = parsed.tools;
    }
  } catch (err) {
    process.stderr.write(`clidock mcp bridge failed to read spec: ${String(err)}\n`);
    process.exit(1);
  }

  const writeMsg = (payload: Record<string, unknown>): void => {
    try {
      process.stdout.write(`${JSON.stringify(payload)}\n`);
    } catch {
      process.exit(0);
    }
  };

  process.stdout.on("error", () => {
    process.exit(0);
  });

  const rl = readline.createInterface({
    input: process.stdin,
    crlfDelay: Infinity,
  });

  rl.on("line", (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let msg: JsonRpcRequest;
    try {
      msg = JSON.parse(trimmed) as JsonRpcRequest;
    } catch {
      return;
    }
    const reply = handleJsonRpcMessage(msg, tools);
    if (reply) {
      writeMsg(reply);
    }
  });

  const shutdown = (): void => {
    rl.close();
    process.exit(0);
  };

  rl.on("close", shutdown);
  process.stdin.on("end", shutdown);
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);
}

const serveIdx = process.argv.indexOf("--serve-tools-file");
if (serveIdx !== -1 && process.argv[serveIdx + 1]) {
  runStdioMcpServer(process.argv[serveIdx + 1]);
}
