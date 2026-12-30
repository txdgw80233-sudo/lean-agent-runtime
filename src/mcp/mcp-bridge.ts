import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { parseSseStream } from "../drivers/sse.js";
import { estimateTokens, stableStringify } from "../ir/stable-json.js";
import type { BusinessToolRegistry, SideEffectMode } from "../tools/registry.js";

/**
 * Standard MCP `mcpServers` JSON entry (compatible with Claude Desktop / Cursor / Antigravity configs).
 */
export interface McpServerConfig {
  /** stdio transport: executable command (e.g. "npx", "node", "uvx", "python") */
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  cwd?: string;
  /** HTTP / Streamable-HTTP transport endpoint */
  url?: string;
  headers?: Record<string, string>;
  /** Optional explicit transport hint */
  transport?: "stdio" | "http";
  /** Override default side-effect heuristic for all tools from this server */
  readOnly?: boolean;
  /** Disabled servers stay saved in config without spawning */
  disabled?: boolean;
}

export interface McpServersFileConfig {
  mcpServers: Record<string, McpServerConfig>;
}

interface RawMcpTool {
  name: string;
  description?: string;
  inputSchema?: Record<string, unknown>;
}

export interface ConnectedMcpServerInfo {
  serverId: string;
  transport: "stdio" | "http";
  target: string;
  status: "connected" | "error" | "disabled";
  toolCount: number;
  toolIds: string[];
  rawSchemaTokens: number;
  compactSignatureTokens: number;
  topLevelPrefixDeltaTokens: 0;
  error?: string;
  connectedAt?: number;
}

interface McpClientHandle {
  serverId: string;
  transport: "stdio" | "http";
  callTool(name: string, args: Record<string, unknown>): Promise<unknown>;
  listTools(): Promise<RawMcpTool[]>;
  close(): Promise<void>;
}

function sanitizeSegment(raw: string): string {
  return raw.replace(/[^a-zA-Z0-9_]/g, "_").replace(/^_+|_+$/g, "") || "tool";
}

/**
 * Converts a standard JSON Schema (from MCP `tools/list`) into a terse 1-line TypeScript type.
 * Cuts MCP schema overhead by ~60%-75% AND moves it out of top-level `tools` into Turn-0 tail hints.
 */
export function jsonSchemaToCompactTs(
  schema: unknown,
  depth = 0
): string {
  if (!schema || typeof schema !== "object") return "unknown";
  if (depth > 4) return "unknown";

  const s = schema as Record<string, unknown>;

  if (Array.isArray(s.enum) && s.enum.length > 0) {
    return s.enum
      .slice(0, 12)
      .map((v) => JSON.stringify(v))
      .join(" | ");
  }

  if (Array.isArray(s.oneOf)) {
    return s.oneOf
      .slice(0, 6)
      .map((sub) => jsonSchemaToCompactTs(sub, depth + 1))
      .join(" | ");
  }
  if (Array.isArray(s.anyOf)) {
    return s.anyOf
      .slice(0, 6)
      .map((sub) => jsonSchemaToCompactTs(sub, depth + 1))
      .join(" | ");
  }

  const rawType = s.type;
  if (Array.isArray(rawType)) {
    return rawType
      .map((t) =>
        t === "null" ? "null" : jsonSchemaToCompactTs({ ...s, type: t }, depth + 1)
      )
      .join(" | ");
  }

  switch (rawType) {
    case "string":
      return "string";
    case "number":
    case "integer":
      return "number";
    case "boolean":
      return "boolean";
    case "null":
      return "null";
    case "array":
      return `Array<${jsonSchemaToCompactTs(s.items, depth + 1)}>`;
    case "object": {
      const props = s.properties;
      if (!props || typeof props !== "object") {
        if (s.additionalProperties && typeof s.additionalProperties === "object") {
          return `Record<string, ${jsonSchemaToCompactTs(s.additionalProperties, depth + 1)}>`;
        }
        return "Record<string, unknown>";
      }
      const required = new Set<string>(
        Array.isArray(s.required) ? s.required.map(String) : []
      );
      const entries = Object.entries(props as Record<string, unknown>);
      if (entries.length === 0) return "{}";
      const fields = entries.slice(0, 16).map(([k, v]) => {
        const opt = required.has(k) ? "" : "?";
        return `${k}${opt}: ${jsonSchemaToCompactTs(v, depth + 1)}`;
      });
      if (entries.length > 16) {
        fields.push(`/* +${entries.length - 16} more */`);
      }
      return `{ ${fields.join("; ")} }`;
    }
    default: {
      if (s.properties && typeof s.properties === "object") {
        return jsonSchemaToCompactTs({ ...s, type: "object" }, depth + 1);
      }
      return "unknown";
    }
  }
}

function inferSideEffect(
  toolName: string,
  description: string,
  forceReadOnly?: boolean
): SideEffectMode {
  if (forceReadOnly) return "read";
  const text = `${toolName} ${description}`.toLowerCase();
  if (
    /\b(delete|remove|drop|destroy|truncate|refund|transfer|pay|charge|exec_shell|shutdown|kill)\b/.test(
      text
    )
  ) {
    return "critical";
  }
  if (
    /\b(create|update|write|edit|patch|send|post|push|merge|comment|upload|modify|set|add|insert|run)\b/.test(
      text
    )
  ) {
    return "write";
  }
  return "read";
}

function unwrapMcpCallResult(raw: unknown): unknown {
  if (!raw || typeof raw !== "object") return raw;
  const res = raw as Record<string, unknown>;
  if (res.isError) {
    const content = Array.isArray(res.content) ? res.content : [];
    const msg = content
      .map((c) =>
        c && typeof c === "object" && "text" in c ? String((c as { text: unknown }).text) : stableStringify(c)
      )
      .join("\n");
    throw new Error(msg || "MCP tool returned isError=true");
  }
  if (res.structuredContent !== undefined) {
    return res.structuredContent;
  }
  if (Array.isArray(res.content)) {
    const texts = res.content
      .filter(
        (c): c is { type: "text"; text: string } =>
          Boolean(c) &&
          typeof c === "object" &&
          (c as Record<string, unknown>).type === "text" &&
          typeof (c as Record<string, unknown>).text === "string"
      )
      .map((c) => c.text);
    if (texts.length === 1) {
      const t = texts[0]!;
      try {
        return JSON.parse(t);
      } catch {
        return t;
      }
    }
    if (texts.length > 1) return texts.join("\n");
    return res.content;
  }
  return raw;
}

class StdioMcpClient implements McpClientHandle {
  readonly transport = "stdio" as const;
  private readonly proc: ChildProcessWithoutNullStreams;
  private nextId = 1;
  private stdoutBuf = "";
  private readonly pending = new Map<
    number,
    { resolve: (val: unknown) => void; reject: (err: Error) => void; timer: NodeJS.Timeout }
  >();
  private closed = false;

  constructor(
    readonly serverId: string,
    cfg: McpServerConfig
  ) {
    if (!cfg.command) {
      throw new Error(`MCP server "${serverId}" missing stdio "command".`);
    }
    const isWinBatch =
      process.platform === "win32" && /\.(cmd|bat)$/i.test(cfg.command);
    const useShell =
      process.platform === "win32" &&
      (isWinBatch || !path.isAbsolute(cfg.command));
    this.proc = spawn(cfg.command, cfg.args ?? [], {
      cwd: cfg.cwd,
      env: { ...process.env, ...(cfg.env ?? {}) },
      stdio: ["pipe", "pipe", "pipe"],
      shell: useShell,
    });

    this.proc.stdout.setEncoding("utf8");
    this.proc.stdout.on("data", (chunk: string) => this.handleStdout(chunk));
    this.proc.stderr.setEncoding("utf8");
    this.proc.stderr.on("data", () => {
      // Suppress noisy MCP server stderr banner logs from crashing host stdout
    });
    this.proc.on("error", (err) => {
      this.rejectAll(
        new Error(`MCP stdio spawn failed for "${serverId}": ${err.message}`)
      );
    });
    this.proc.on("exit", (code) => {
      if (!this.closed) {
        this.rejectAll(
          new Error(`MCP server "${serverId}" exited unexpectedly (code=${code ?? "null"})`)
        );
      }
    });
  }

  private handleStdout(chunk: string): void {
    this.stdoutBuf += chunk;
    let nl: number;
    while ((nl = this.stdoutBuf.indexOf("\n")) !== -1) {
      const line = this.stdoutBuf.slice(0, nl).trim();
      this.stdoutBuf = this.stdoutBuf.slice(nl + 1);
      if (!line) continue;
      let msg: Record<string, unknown>;
      try {
        msg = JSON.parse(line) as Record<string, unknown>;
      } catch {
        continue;
      }
      if (typeof msg.id === "number") {
        const entry = this.pending.get(msg.id);
        if (!entry) continue;
        this.pending.delete(msg.id);
        clearTimeout(entry.timer);
        if (msg.error && typeof msg.error === "object") {
          const e = msg.error as Record<string, unknown>;
          entry.reject(
            new Error(String(e.message ?? stableStringify(msg.error)))
          );
        } else {
          entry.resolve(msg.result);
        }
      }
    }
  }

  private rejectAll(err: Error): void {
    for (const [id, entry] of this.pending.entries()) {
      clearTimeout(entry.timer);
      entry.reject(err);
      this.pending.delete(id);
    }
  }

  private rpc(
    method: string,
    params?: Record<string, unknown>,
    timeoutMs = 15_000
  ): Promise<unknown> {
    if (this.closed) {
      return Promise.reject(new Error(`MCP server "${this.serverId}" is closed.`));
    }
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`MCP "${this.serverId}" ${method} timed out (${timeoutMs}ms)`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      const line = JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n";
      this.proc.stdin.write(line, "utf8", (err) => {
        if (err) {
          clearTimeout(timer);
          this.pending.delete(id);
          reject(err);
        }
      });
    });
  }

  private notify(method: string, params?: Record<string, unknown>): void {
    if (this.closed) return;
    this.proc.stdin.write(
      JSON.stringify({ jsonrpc: "2.0", method, params }) + "\n",
      "utf8"
    );
  }

  async initialize(): Promise<void> {
    await this.rpc("initialize", {
      protocolVersion: "2024-11-05",
      capabilities: {},
      clientInfo: { name: "lean-agent-runtime", version: "0.1.0" },
    });
    this.notify("notifications/initialized");
  }

  async listTools(): Promise<RawMcpTool[]> {
    const all: RawMcpTool[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < 10; page++) {
      const res = (await this.rpc(
        "tools/list",
        cursor ? { cursor } : undefined
      )) as Record<string, unknown>;
      const tools = Array.isArray(res?.tools) ? (res.tools as RawMcpTool[]) : [];
      all.push(...tools);
      cursor = typeof res?.nextCursor === "string" ? res.nextCursor : undefined;
      if (!cursor) break;
    }
    return all;
  }

  async callTool(name: string, args: Record<string, unknown>): Promise<unknown> {
    const raw = await this.rpc("tools/call", { name, arguments: args }, 30_000);
    return unwrapMcpCallResult(raw);
  }

  async close(): Promise<void> {
    this.closed = true;
    this.rejectAll(new Error(`MCP server "${this.serverId}" disconnected.`));
    try {
      this.proc.kill();
    } catch {
      // ignore
    }
  }
}

class HttpMcpClient implements McpClientHandle {
  readonly transport = "http" as const;
  private readonly url: string;
  private readonly headers: Record<string, string>;
  private sessionId?: string;
  private nextId = 1;

  constructor(
    readonly serverId: string,
    cfg: McpServerConfig
  ) {
    if (!cfg.url) {
      throw new Error(`MCP server "${serverId}" missing HTTP "url".`);
    }
    this.url = cfg.url;
    this.headers = { ...(cfg.headers ?? {}) };
  }

  private async rpc(
    method: string,
    params?: Record<string, unknown>,
    timeoutMs = 20_000
  ): Promise<unknown> {
    const id = this.nextId++;
    const res = await fetch(this.url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        ...(this.sessionId ? { "Mcp-Session-Id": this.sessionId } : {}),
        ...this.headers,
      },
      body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
      signal: AbortSignal.timeout(timeoutMs),
    });

    const sid = res.headers.get("mcp-session-id");
    if (sid) this.sessionId = sid;

    if (!res.ok) {
      throw new Error(
        `MCP HTTP "${this.serverId}" error (${res.status}): ${(await res.text()).slice(0, 240)}`
      );
    }

    const ct = (res.headers.get("content-type") ?? "").toLowerCase();
    let payload: Record<string, unknown> | undefined;

    if (ct.includes("text/event-stream") && res.body) {
      for await (const frame of parseSseStream(res.body)) {
        if (frame.data === "[DONE]") break;
        try {
          const parsed = JSON.parse(frame.data) as Record<string, unknown>;
          if (parsed.id === id || parsed.result !== undefined || parsed.error !== undefined) {
            payload = parsed;
            break;
          }
        } catch {
          continue;
        }
      }
    } else {
      payload = (await res.json()) as Record<string, unknown>;
    }

    if (!payload) {
      throw new Error(`MCP HTTP "${this.serverId}" returned empty response for ${method}`);
    }
    if (payload.error && typeof payload.error === "object") {
      const e = payload.error as Record<string, unknown>;
      throw new Error(String(e.message ?? stableStringify(payload.error)));
    }
    return payload.result;
  }

  async initialize(): Promise<void> {
    await this.rpc("initialize", {
      protocolVersion: "2024-11-05",
      capabilities: {},
      clientInfo: { name: "lean-agent-runtime", version: "0.1.0" },
    });
    // Best-effort initialized notification
    fetch(this.url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...(this.sessionId ? { "Mcp-Session-Id": this.sessionId } : {}),
        ...this.headers,
      },
      body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
    }).catch(() => {});
  }

  async listTools(): Promise<RawMcpTool[]> {
    const res = (await this.rpc("tools/list")) as Record<string, unknown>;
    return Array.isArray(res?.tools) ? (res.tools as RawMcpTool[]) : [];
  }

  async callTool(name: string, args: Record<string, unknown>): Promise<unknown> {
    const raw = await this.rpc("tools/call", { name, arguments: args }, 30_000);
    return unwrapMcpCallResult(raw);
  }

  async close(): Promise<void> {
    // Stateless HTTP client; no persistent socket to tear down
  }
}

/**
 * MCP Zero-Bloat Bridge.
 *
 * Connects to any number of external stdio or Streamable-HTTP MCP servers, converts verbose
 * JSON Schemas into 1-line compact TypeScript signatures, and registers them inside
 * `BusinessToolRegistry` (`mcp.<serverId>.<toolName>`).
 *
 * KEY INVARIANT:
 * Top-level `FROZEN_META_TOOLS` NEVER grows — adding 10 MCP servers with 200 tools adds
 * EXACTLY **0 tokens** to the frozen LLM prompt prefix!
 */
export class McpZeroBloatBridge {
  private readonly registry: BusinessToolRegistry;
  private readonly configPath?: string;
  private configs: Record<string, McpServerConfig> = {};
  private readonly clients = new Map<string, McpClientHandle>();
  private readonly infos = new Map<string, ConnectedMcpServerInfo>();

  constructor(
    registry: BusinessToolRegistry,
    options: { configPath?: string } = {}
  ) {
    this.registry = registry;
    this.configPath = options.configPath;
  }

  getConfigs(): Record<string, McpServerConfig> {
    return { ...this.configs };
  }

  getStatusSnapshot(): {
    servers: ConnectedMcpServerInfo[];
    totalMcpTools: number;
    totalRawSchemaTokens: number;
    totalCompactSignatureTokens: number;
    topLevelPrefixDeltaTokens: 0;
  } {
    const servers = Array.from(this.infos.values()).sort((a, b) =>
      a.serverId.localeCompare(b.serverId)
    );
    return {
      servers,
      totalMcpTools: servers.reduce((s, x) => s + x.toolCount, 0),
      totalRawSchemaTokens: servers.reduce((s, x) => s + x.rawSchemaTokens, 0),
      totalCompactSignatureTokens: servers.reduce(
        (s, x) => s + x.compactSignatureTokens,
        0
      ),
      topLevelPrefixDeltaTokens: 0,
    };
  }

  async loadPersistedConfigsAndConnect(): Promise<void> {
    if (!this.configPath) return;
    try {
      const raw = await readFile(this.configPath, "utf8");
      const parsed = JSON.parse(raw) as McpServersFileConfig;
      if (parsed && parsed.mcpServers && typeof parsed.mcpServers === "object") {
        this.configs = parsed.mcpServers;
        await Promise.all(
          Object.entries(this.configs).map(([id, cfg]) =>
            this.connectServer(id, cfg, { persist: false })
          )
        );
      }
    } catch {
      // No saved config yet
    }
  }

  private async saveConfigs(): Promise<void> {
    if (!this.configPath) return;
    await mkdir(path.dirname(this.configPath), { recursive: true });
    const data: McpServersFileConfig = { mcpServers: this.configs };
    await writeFile(this.configPath, JSON.stringify(data, null, 2), "utf8");
  }

  async applyServersJson(
    input: McpServersFileConfig | Record<string, McpServerConfig>
  ): Promise<ConnectedMcpServerInfo[]> {
    const serversMap =
      "mcpServers" in input && input.mcpServers && typeof input.mcpServers === "object"
        ? (input.mcpServers as Record<string, McpServerConfig>)
        : (input as Record<string, McpServerConfig>);

    // Disconnect servers removed from the new map
    for (const oldId of Array.from(this.infos.keys())) {
      if (!(oldId in serversMap)) {
        await this.removeServer(oldId, { persist: false });
      }
    }

    const results: ConnectedMcpServerInfo[] = [];
    for (const [rawId, cfg] of Object.entries(serversMap)) {
      const cleanId = sanitizeSegment(rawId);
      const info = await this.connectServer(cleanId, cfg, { persist: false });
      results.push(info);
    }
    await this.saveConfigs();
    return results;
  }

  async connectServer(
    rawServerId: string,
    cfg: McpServerConfig,
    opts: { persist?: boolean } = {}
  ): Promise<ConnectedMcpServerInfo> {
    const serverId = sanitizeSegment(rawServerId);
    await this.disconnectServer(serverId);
    this.configs[serverId] = cfg;

    const transport: "stdio" | "http" =
      cfg.transport ?? (cfg.url ? "http" : "stdio");
    const target =
      transport === "http"
        ? String(cfg.url ?? "")
        : [cfg.command ?? "", ...(cfg.args ?? [])].join(" ").trim();

    if (cfg.disabled) {
      const disabledInfo: ConnectedMcpServerInfo = {
        serverId,
        transport,
        target,
        status: "disabled",
        toolCount: 0,
        toolIds: [],
        rawSchemaTokens: 0,
        compactSignatureTokens: 0,
        topLevelPrefixDeltaTokens: 0,
      };
      this.infos.set(serverId, disabledInfo);
      if (opts.persist !== false) await this.saveConfigs();
      return disabledInfo;
    }

    try {
      const client: McpClientHandle =
        transport === "http"
          ? await (async () => {
              const c = new HttpMcpClient(serverId, cfg);
              await c.initialize();
              return c;
            })()
          : await (async () => {
              const c = new StdioMcpClient(serverId, cfg);
              await c.initialize();
              return c;
            })();

      const tools = await client.listTools();
      this.clients.set(serverId, client);

      const registeredIds: string[] = [];
      let rawSchemaTokens = 0;
      let compactSignatureTokens = 0;

      for (const tool of tools) {
        const cleanToolName = sanitizeSegment(tool.name);
        const fullId = `mcp.${serverId}.${cleanToolName}`;
        const desc = (tool.description ?? `MCP tool ${tool.name}`)
          .replace(/\s+/g, " ")
          .trim()
          .slice(0, 120);
        const compactParamTs = jsonSchemaToCompactTs(tool.inputSchema ?? {});
        const rawTok = estimateTokens(
          stableStringify({
            name: tool.name,
            description: tool.description ?? "",
            inputSchema: tool.inputSchema ?? {},
          })
        );
        const sideEffect = inferSideEffect(tool.name, desc, cfg.readOnly);

        const def = {
          id: fullId,
          summary: desc,
          tags: [
            "mcp",
            serverId,
            tool.name,
            ...tool.name.split(/[_\-.]+/).filter((x) => x.length >= 2),
          ],
          sideEffect,
          inputSchema: z.record(z.unknown()),
          compactParamTsOverride: compactParamTs,
          rawSchemaTokenEstimate: rawTok,
          source: `mcp:${serverId}`,
          execute: async (args: Record<string, unknown>) =>
            client.callTool(tool.name, args),
        };

        this.registry.register(def);
        registeredIds.push(fullId);
        rawSchemaTokens += rawTok;
        compactSignatureTokens += estimateTokens(
          this.registry.formatCompactSignature(def)
        );
      }

      const info: ConnectedMcpServerInfo = {
        serverId,
        transport,
        target,
        status: "connected",
        toolCount: registeredIds.length,
        toolIds: registeredIds,
        rawSchemaTokens,
        compactSignatureTokens,
        topLevelPrefixDeltaTokens: 0,
        connectedAt: Date.now(),
      };
      this.infos.set(serverId, info);
      if (opts.persist !== false) await this.saveConfigs();
      return info;
    } catch (err) {
      const errorMsg = err instanceof Error ? err.message : String(err);
      const errInfo: ConnectedMcpServerInfo = {
        serverId,
        transport,
        target,
        status: "error",
        toolCount: 0,
        toolIds: [],
        rawSchemaTokens: 0,
        compactSignatureTokens: 0,
        topLevelPrefixDeltaTokens: 0,
        error: errorMsg,
      };
      this.infos.set(serverId, errInfo);
      if (opts.persist !== false) await this.saveConfigs();
      return errInfo;
    }
  }

  async disconnectServer(serverId: string): Promise<void> {
    const cleanId = sanitizeSegment(serverId);
    const existingClient = this.clients.get(cleanId);
    if (existingClient) {
      this.clients.delete(cleanId);
      await existingClient.close();
    }
    this.registry.unregisterByPrefix(`mcp.${cleanId}.`);
  }

  async removeServer(
    serverId: string,
    opts: { persist?: boolean } = {}
  ): Promise<void> {
    const cleanId = sanitizeSegment(serverId);
    await this.disconnectServer(cleanId);
    this.infos.delete(cleanId);
    delete this.configs[cleanId];
    if (opts.persist !== false) await this.saveConfigs();
  }

  async closeAll(): Promise<void> {
    for (const id of Array.from(this.clients.keys())) {
      await this.disconnectServer(id);
    }
  }
}
