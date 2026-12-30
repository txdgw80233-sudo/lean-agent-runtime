import { spawn } from "node:child_process";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { readFile, stat } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { DeepSeekOfficialDriver } from "../drivers/deepseek.js";
import { OpenCodeClaudeDriver } from "../drivers/anthropic.js";
import { OpenCodeMultiVendorDriver } from "../drivers/openai-compat.js";
import type { LlmDriver } from "../drivers/types.js";
import type { PricingOptions } from "../ir/pricing.js";
import {
  computeEquivalentCostUnits,
  type EffortLevel,
  type RuntimeEvent,
} from "../ir/types.js";
import {
  LeanAgentSession,
  type SessionMetricsSummary,
} from "../loop/agent-loop.js";
import {
  type ArtifactRecord,
  registerWorkspaceTools,
  resolveSafeWorkspacePath,
  scanWorkspaceArtifacts,
} from "../tools/workspace-tools.js";
import {
  buildEnterpriseDemoRegistry,
  StreamingDemoSandboxDriver,
} from "./demo-catalog.js";
import {
  McpZeroBloatBridge,
  type McpServerConfig,
  type McpServersFileConfig,
} from "../mcp/mcp-bridge.js";
import {
  fetchProviderModels,
  type RuntimeProviderKind,
} from "./model-discovery.js";
import { SessionStore } from "./session-store.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.resolve(__dirname, "../../public");
const WORKSPACE_DIR = path.resolve(__dirname, "../../workspace");
const DATA_DIR = path.resolve(__dirname, "../../.data");
const SESSIONS_DIR = path.join(DATA_DIR, "sessions");
const VISUAL_CHECKS_DIR = path.join(DATA_DIR, "visual-checks");
const MCP_CONFIG_PATH = path.join(DATA_DIR, "mcp-servers.json");
const SAMPLE_MCP_SCRIPT = path.resolve(
  __dirname,
  "../mcp/sample-stdio-server.ts"
);

export interface ProviderSelectionConfig {
  provider: "demo" | "deepseek" | "opencode-claude" | "opencode-other";
  apiKey?: string;
  baseUrl?: string;
  model?: string;
  protocol?: "chat-completions" | "responses";
  thinkingMode?: "turbo" | "balanced" | "deep";
  writeAndStop?: boolean;
  visualSelfCheck?: boolean;
  visualCheckMaxRounds?: number;
  synthesisEffort?: EffortLevel;
  interceptCritical?: boolean;
  enableDeepSeekOffPeak?: boolean;
  contextWindowTokens?: number;
  customPricing?: PricingOptions["customOverride"];
}

interface ManagedSession {
  sessionId: string;
  configKey: string;
  provider: string;
  model: string;
  providerLabel: string;
  createdAt: number;
  session: LeanAgentSession;
  userTurnsCompleted: number;
  rpcCallsTotal: number;
}

const sessions = new Map<string, ManagedSession>();
const sessionStore = new SessionStore(SESSIONS_DIR);
const artifactListeners = new Set<(artifact: ArtifactRecord) => void>();
const sharedRegistry = buildEnterpriseDemoRegistry();
registerWorkspaceTools(sharedRegistry, {
  workspaceRoot: WORKSPACE_DIR,
  onArtifactWritten: (artifact) => {
    for (const fn of artifactListeners) {
      fn(artifact);
    }
  },
});
const mcpBridge = new McpZeroBloatBridge(sharedRegistry, {
  configPath: MCP_CONFIG_PATH,
});

function buildConfigKey(cfg: ProviderSelectionConfig): string {
  return JSON.stringify({
    p: cfg.provider,
    b: cfg.baseUrl ?? "",
    m: cfg.model ?? "",
    pr: cfg.protocol ?? "",
    tm: cfg.thinkingMode ?? "balanced",
    ws: cfg.writeAndStop ?? true,
    se: cfg.synthesisEffort ?? "off",
    ic: cfg.interceptCritical ?? true,
    k: cfg.apiKey ? cfg.apiKey.slice(0, 6) + cfg.apiKey.length : "env",
  });
}

function createDriver(cfg: ProviderSelectionConfig): LlmDriver {
  if (cfg.provider === "deepseek") {
    const key = cfg.apiKey?.trim() || process.env.DEEPSEEK_API_KEY || "";
    if (!key) {
      throw new Error(
        "未配置 DeepSeek API Key：请在右上角「API 渠道配置」填入 Key 或设置环境变量 DEEPSEEK_API_KEY"
      );
    }
    return new DeepSeekOfficialDriver({
      apiKey: key,
      baseUrl: cfg.baseUrl?.trim() || process.env.DEEPSEEK_BASE_URL || "https://api.deepseek.com/v1",
      model: cfg.model?.trim() || process.env.DEEPSEEK_MODEL || "deepseek-chat",
    });
  }

  if (cfg.provider === "opencode-claude") {
    const key = cfg.apiKey?.trim() || process.env.OPENCODE_API_KEY || "";
    if (!key) {
      throw new Error(
        "未配置 OpenCode API Key：请在右上角「API 渠道配置」填入 Key 或设置环境变量 OPENCODE_API_KEY"
      );
    }
    return new OpenCodeClaudeDriver({
      apiKey: key,
      baseUrl: cfg.baseUrl?.trim() || process.env.OPENCODE_BASE_URL || "https://opencode.ai/zen/v1",
      model: cfg.model?.trim() || process.env.OPENCODE_MODEL || "claude-sonnet-4-5",
    });
  }

  if (cfg.provider === "opencode-other") {
    const key = cfg.apiKey?.trim() || process.env.OPENCODE_API_KEY || "";
    if (!key) {
      throw new Error(
        "未配置 OpenCode API Key：请在右上角「API 渠道配置」填入 Key 或设置环境变量 OPENCODE_API_KEY"
      );
    }
    return new OpenCodeMultiVendorDriver({
      apiKey: key,
      baseUrl: cfg.baseUrl?.trim() || process.env.OPENCODE_BASE_URL || "https://opencode.ai/zen/v1",
      model: cfg.model?.trim() || "gpt-5",
      protocol: cfg.protocol ?? "chat-completions",
    });
  }

  return new StreamingDemoSandboxDriver();
}

async function persistManagedSession(managed: ManagedSession): Promise<void> {
  const snap = managed.session.exportSnapshot();
  if (snap.history.length === 0) return;
  await sessionStore.save({
    sessionId: managed.sessionId,
    title: "",
    provider: managed.provider,
    model: managed.model,
    createdAt: managed.createdAt,
    updatedAt: Date.now(),
    userTurnsCompleted: managed.userTurnsCompleted,
    rpcCallsTotal: managed.rpcCallsTotal,
    snapshot: snap,
  });
}

async function getOrCreateSession(
  sessionId: string,
  cfg: ProviderSelectionConfig
): Promise<ManagedSession> {
  const key = buildConfigKey(cfg);
  const existing = sessions.get(sessionId);
  const pricingOpts: PricingOptions = {
    enableDeepSeekOffPeak: cfg.enableDeepSeekOffPeak ?? false,
    customOverride: cfg.customPricing,
  };
  if (existing && existing.configKey === key) {
    existing.session.setPricingOptions(pricingOpts);
    existing.session.setThinkingMode(cfg.thinkingMode ?? "balanced");
    existing.session.setWriteAndStop(cfg.writeAndStop ?? true);
    existing.session.setVisualSelfCheck(
      cfg.visualSelfCheck ?? false,
      cfg.visualCheckMaxRounds ?? 1
    );
    if (cfg.contextWindowTokens) {
      existing.session.setContextWindowTokens(cfg.contextWindowTokens);
    }
    return existing;
  }

  // If switching provider/model mid-conversation OR cold-loading after server restart,
  // carry over existing conversation snapshot transparently!
  const priorSnap = existing
    ? existing.session.exportSnapshot()
    : (await sessionStore.load(sessionId))?.snapshot;
  const persistedMeta = !existing
    ? await sessionStore.load(sessionId)
    : undefined;

  const driver = createDriver(cfg);
  let managedRef: ManagedSession | null = null;
  const session = new LeanAgentSession({
    driver,
    registry: sharedRegistry,
    workspaceRoot: WORKSPACE_DIR,
    thinkingMode: cfg.thinkingMode ?? "balanced",
    writeAndStop: cfg.writeAndStop ?? true,
    visualSelfCheck: cfg.visualSelfCheck ?? false,
    visualCheckMaxRounds: cfg.visualCheckMaxRounds ?? 1,
    visualCheckOutputDir: VISUAL_CHECKS_DIR,
    synthesisEffort: cfg.synthesisEffort ?? "off",
    interceptCriticalSideEffects: cfg.interceptCritical ?? true,
    streamTokens: true,
    contextWindowTokens: cfg.contextWindowTokens,
    pricing: pricingOpts,
    subagentDriverFactory:
      cfg.provider === "demo"
        ? () => new StreamingDemoSandboxDriver()
        : undefined,
    onEvent: (ev) => {
      if (ev.type === "sandbox_rpc" && managedRef) {
        managedRef.rpcCallsTotal++;
      }
    },
  });

  if (priorSnap) {
    session.restoreSnapshot(priorSnap);
    if (cfg.contextWindowTokens) {
      session.setContextWindowTokens(cfg.contextWindowTokens);
    }
  }

  const managed: ManagedSession = {
    sessionId,
    configKey: key,
    provider: cfg.provider,
    model:
      cfg.model ||
      driver.name.split("/").slice(1).join("/") ||
      driver.name,
    providerLabel: driver.name,
    createdAt: existing?.createdAt ?? persistedMeta?.createdAt ?? Date.now(),
    session,
    userTurnsCompleted:
      existing?.userTurnsCompleted ?? persistedMeta?.userTurnsCompleted ?? 0,
    rpcCallsTotal:
      existing?.rpcCallsTotal ?? persistedMeta?.rpcCallsTotal ?? 0,
  };
  managedRef = managed;
  sessions.set(sessionId, managed);
  return managed;
}

/**
 * Dynamically estimates what a traditional 35-JSON-schema ReAct agent would consume
 * for the exact number of user turns, RPC sub-calls, and off-context bytes processed so far.
 */
function estimateTraditionalBaseline(
  lean: SessionMetricsSummary,
  managed: ManagedSession
) {
  if (lean.llmCalls === 0) {
    return {
      estimatedLlmCalls: 0,
      estimatedInputTokens: 0,
      estimatedReasoningTokens: 0,
      estimatedEquivalentUnits: 0,
    };
  }
  const fullSchemaPrefix = sharedRegistry.listAll().length * 290 + 1350; // ~11,500 tokens per step
  const extraPingPongSteps = Math.max(
    1,
    Math.ceil(managed.rpcCallsTotal / 8) + managed.userTurnsCompleted
  );
  const tradCalls = lean.llmCalls + extraPingPongSteps;
  const rawPayloadTokens = Math.round(
    lean.sandboxIntermediateBytesKeptOffContext / 3.4
  );

  let runningCtx = fullSchemaPrefix;
  let totalIn = 0;
  let eqUnits = 0;
  const reasonPerStep = 580;

  for (let i = 0; i < tradCalls; i++) {
    const cacheHit = i === 0 ? 0 : Math.floor(runningCtx * 0.72);
    runningCtx += Math.round(rawPayloadTokens / tradCalls) + 520;
    totalIn += runningCtx;
    eqUnits += computeEquivalentCostUnits({
      inputTokens: runningCtx,
      cachedInputTokens: cacheHit,
      cacheWriteInputTokens: 0,
      outputTokens: 210,
      reasoningOutputTokens: reasonPerStep,
      latencyMs: 2500,
    });
  }

  return {
    estimatedLlmCalls: tradCalls,
    estimatedInputTokens: totalIn,
    estimatedReasoningTokens: tradCalls * reasonPerStep,
    estimatedEquivalentUnits: eqUnits,
  };
}

async function buildStatePayload(managed: ManagedSession) {
  const metrics = managed.session.getMetricsSummary();
  const billing = managed.session.getBillingSummary();
  const contextOccupancy = managed.session.getContextOccupancy();
  const artifacts = await scanWorkspaceArtifacts(WORKSPACE_DIR);
  const persistedSessions = await sessionStore.list();
  const mcpStatus = mcpBridge.getStatusSnapshot();
  return {
    sessionId: managed.sessionId,
    providerLabel: managed.providerLabel,
    workspaceRoot: WORKSPACE_DIR,
    envKeysDetected: {
      deepseek: Boolean(process.env.DEEPSEEK_API_KEY),
      opencode: Boolean(process.env.OPENCODE_API_KEY),
    },
    metrics,
    billing,
    contextOccupancy,
    artifacts,
    persistedSessions,
    mcp: mcpStatus,
    history: managed.session.getHistory(),
    traditionalBaseline: estimateTraditionalBaseline(metrics, managed),
    handles: managed.session.getHandleStore().listHandles(),
    wireView: managed.session.getWireViewSnapshot(),
    catalog: sharedRegistry.listAll().map((t) => ({
      id: t.id,
      summary: t.summary,
      sideEffect: t.sideEffect,
      tags: t.tags ?? [],
      source: t.source ?? "builtin",
      rawSchemaTokens: t.rawSchemaTokenEstimate ?? 0,
      compactSignature: sharedRegistry.formatCompactSignature(t),
    })),
  };
}

async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  const raw = Buffer.concat(chunks).toString("utf8");
  return raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
}

function sendJson(res: ServerResponse, status: number, data: unknown): void {
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
  });
  res.end(JSON.stringify(data));
}

const MIME_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".htm": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".ts": "text/plain; charset=utf-8",
  ".py": "text/plain; charset=utf-8",
  ".java": "text/plain; charset=utf-8",
  ".md": "text/plain; charset=utf-8",
  ".txt": "text/plain; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
};

export function startWebServer(port = Number(process.env.PORT ?? 3210)) {
  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "localhost"}`);

      // 1. GET /api/state
      if (req.method === "GET" && url.pathname === "/api/state") {
        const sessionId = url.searchParams.get("sessionId") ?? "default";
        const defaultProvider: ProviderSelectionConfig["provider"] =
          process.env.DEEPSEEK_API_KEY
            ? "deepseek"
            : process.env.OPENCODE_API_KEY
              ? "opencode-claude"
              : "demo";
        const existing =
          sessions.get(sessionId) ??
          (await getOrCreateSession(sessionId, { provider: defaultProvider }));
        sendJson(res, 200, await buildStatePayload(existing));
        return;
      }

      // 1d. Session Persistence Management APIs
      if (req.method === "GET" && url.pathname === "/api/sessions") {
        sendJson(res, 200, { sessions: await sessionStore.list() });
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/sessions/fork") {
        const body = await readJsonBody(req);
        const sourceId = String(body.sourceSessionId ?? "");
        const newId =
          typeof body.newSessionId === "string" && body.newSessionId.trim()
            ? body.newSessionId.trim()
            : `web_${Math.random().toString(36).slice(2, 10)}`;
        const keepTaskCount =
          typeof body.keepTaskCount === "number"
            ? body.keepTaskCount
            : undefined;
        const srcMem = sessions.get(sourceId);
        if (srcMem) {
          await persistManagedSession(srcMem);
        }
        const forked = await sessionStore.fork(sourceId, newId, keepTaskCount);
        if (!forked) {
          sendJson(res, 404, { error: "Source session not found on disk" });
          return;
        }
        const cfg = (body.providerConfig as ProviderSelectionConfig | undefined) ?? {
          provider: "demo",
        };
        const loaded = await getOrCreateSession(newId, cfg);
        sendJson(res, 200, await buildStatePayload(loaded));
        return;
      }

      if (req.method === "DELETE" && url.pathname === "/api/sessions") {
        const sessionId = url.searchParams.get("sessionId") ?? "";
        sessions.delete(sessionId);
        const deleted = await sessionStore.delete(sessionId);
        sendJson(res, 200, {
          deleted,
          sessions: await sessionStore.list(),
        });
        return;
      }

      // 1e. MCP Zero-Bloat Bridge Management APIs
      if (req.method === "GET" && url.pathname === "/api/mcp/status") {
        sendJson(res, 200, {
          ...mcpBridge.getStatusSnapshot(),
          config: { mcpServers: mcpBridge.getConfigs() },
        });
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/mcp/apply") {
        const body = await readJsonBody(req);
        const rawConfig =
          typeof body.configJson === "string"
            ? (JSON.parse(body.configJson) as
                | McpServersFileConfig
                | Record<string, McpServerConfig>)
            : ((body.mcpServers
                ? { mcpServers: body.mcpServers }
                : body) as McpServersFileConfig | Record<string, McpServerConfig>);

        const results = await mcpBridge.applyServersJson(rawConfig);
        sendJson(res, 200, {
          results,
          status: mcpBridge.getStatusSnapshot(),
          config: { mcpServers: mcpBridge.getConfigs() },
          catalogCount: sharedRegistry.listAll().length,
        });
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/mcp/connect-sample") {
        const info = await mcpBridge.connectServer("sample_utils", {
          command: process.execPath,
          args: ["--import", "tsx", SAMPLE_MCP_SCRIPT],
          cwd: path.resolve(__dirname, "../.."),
          transport: "stdio",
        });
        sendJson(res, 200, {
          info,
          status: mcpBridge.getStatusSnapshot(),
          config: { mcpServers: mcpBridge.getConfigs() },
          catalogCount: sharedRegistry.listAll().length,
        });
        return;
      }

      if (req.method === "DELETE" && url.pathname === "/api/mcp/server") {
        const id = url.searchParams.get("id") ?? "";
        await mcpBridge.removeServer(id);
        sendJson(res, 200, {
          status: mcpBridge.getStatusSnapshot(),
          config: { mcpServers: mcpBridge.getConfigs() },
          catalogCount: sharedRegistry.listAll().length,
        });
        return;
      }

      // 1b. GET /api/workspace/source (Read raw UTF-8 source of generated artifact)
      if (req.method === "GET" && url.pathname === "/api/workspace/source") {
        const relPath = url.searchParams.get("path") ?? "";
        const { safeAbsolute, normalizedRelative } = resolveSafeWorkspacePath(
          WORKSPACE_DIR,
          relPath
        );
        const content = await readFile(safeAbsolute, "utf8");
        sendJson(res, 200, { path: normalizedRelative, content });
        return;
      }

      // 1b2. POST /api/workspace/reveal (Open file location in OS File Explorer / Finder)
      if (req.method === "POST" && url.pathname === "/api/workspace/reveal") {
        const body = await readJsonBody(req);
        const relPath =
          typeof body.path === "string" ? body.path.trim() : "";

        let targetAbs = path.resolve(WORKSPACE_DIR);
        let normalizedRelative = "";
        let isFile = false;

        if (relPath) {
          const resolved = resolveSafeWorkspacePath(WORKSPACE_DIR, relPath);
          targetAbs = resolved.safeAbsolute;
          normalizedRelative = resolved.normalizedRelative;
          try {
            const st = await stat(targetAbs);
            isFile = st.isFile();
          } catch {
            // If exact file was removed, fall back to its existing parent dir inside workspace
            targetAbs = path.dirname(targetAbs);
            try {
              await stat(targetAbs);
            } catch {
              targetAbs = path.resolve(WORKSPACE_DIR);
            }
          }
        }

        if (process.platform === "win32") {
          const winPath = targetAbs.replace(/\//g, "\\");
          // Use PowerShell Start-Process + env var so Chinese chars, spaces, and Explorer foreground focus
          // work reliably with zero command-injection risk (detached explorer.exe /select,"..." often no-ops).
          const psScript = isFile
            ? `Start-Process -FilePath 'explorer.exe' -ArgumentList ('/select,"' + $env:TARGET_REVEAL_PATH + '"')`
            : `Start-Process -FilePath 'explorer.exe' -ArgumentList ('"' + $env:TARGET_REVEAL_PATH + '"')`;
          await new Promise<void>((resolve, reject) => {
            const child = spawn(
              "powershell.exe",
              [
                "-NoProfile",
                "-NonInteractive",
                "-WindowStyle",
                "Hidden",
                "-Command",
                psScript,
              ],
              {
                env: { ...process.env, TARGET_REVEAL_PATH: winPath },
                stdio: "ignore",
                windowsHide: true,
              }
            );
            child.once("error", reject);
            child.once("close", (code) => {
              if (code === 0 || code === null) resolve();
              else reject(new Error(`Explorer launch exited with code ${code}`));
            });
          });
        } else if (process.platform === "darwin") {
          const args = isFile ? ["-R", targetAbs] : [targetAbs];
          const child = spawn("open", args, {
            detached: true,
            stdio: "ignore",
          });
          child.unref();
        } else {
          const dirToOpen = isFile ? path.dirname(targetAbs) : targetAbs;
          const child = spawn("xdg-open", [dirToOpen], {
            detached: true,
            stdio: "ignore",
          });
          child.unref();
        }

        sendJson(res, 200, {
          ok: true,
          path: normalizedRelative || ".",
          openedPath: targetAbs,
          highlightedFile: isFile,
        });
        return;
      }

      // 1c. GET /api/visual-check/file?name=... (Serve ephemeral visual-check JPEG thumbnails safely)
      if (req.method === "GET" && url.pathname === "/api/visual-check/file") {
        const rawName = (url.searchParams.get("name") ?? "").trim();
        const safeName = path.basename(rawName);
        if (!safeName || !/\.(?:jpe?g|png|webp)$/i.test(safeName)) {
          sendJson(res, 400, { error: "Invalid screenshot filename" });
          return;
        }
        const imgAbs = path.join(VISUAL_CHECKS_DIR, safeName);
        try {
          const buf = await readFile(imgAbs);
          res.writeHead(200, {
            "Content-Type": "image/jpeg",
            "Cache-Control": "no-cache",
          });
          res.end(buf);
        } catch {
          sendJson(res, 404, { error: "Screenshot not found" });
        }
        return;
      }

      // 1d. GET /workspace/* (Serve generated HTML/JS/CSS/project artifacts directly for live preview & download)
      if (req.method === "GET" && url.pathname.startsWith("/workspace/")) {
        const relPath = decodeURIComponent(
          url.pathname.slice("/workspace/".length)
        );
        const { safeAbsolute } = resolveSafeWorkspacePath(
          WORKSPACE_DIR,
          relPath
        );
        const content = await readFile(safeAbsolute);
        const ext = path.extname(safeAbsolute).toLowerCase();
        const isDownload = url.searchParams.get("download") === "1";
        res.writeHead(200, {
          "Content-Type": MIME_TYPES[ext] ?? "text/plain; charset=utf-8",
          "Cache-Control": "no-cache",
          ...(isDownload
            ? {
                "Content-Disposition": `attachment; filename="${path.basename(safeAbsolute)}"`,
              }
            : {}),
        });
        res.end(content);
        return;
      }

      // 2. GET /api/handle
      if (req.method === "GET" && url.pathname === "/api/handle") {
        const sessionId = url.searchParams.get("sessionId") ?? "default";
        const handleId = url.searchParams.get("handleId") ?? "";
        const grep = url.searchParams.get("grep") ?? undefined;
        const limit = Number(url.searchParams.get("limit") ?? 25);
        const managed = sessions.get(sessionId);
        if (!managed) {
          sendJson(res, 404, { error: "Session not found" });
          return;
        }
        const data = managed.session.getHandleStore().query(handleId, {
          grep: grep || undefined,
          limit,
        });
        sendJson(res, 200, { handleId, data });
        return;
      }

      // 3. POST /api/models (Live Model Discovery for DeepSeek & OpenCode)
      if (req.method === "POST" && url.pathname === "/api/models") {
        const body = await readJsonBody(req);
        const provider = (body.provider as RuntimeProviderKind | undefined) ?? "demo";
        const apiKey =
          typeof body.apiKey === "string" ? body.apiKey : undefined;
        const baseUrl =
          typeof body.baseUrl === "string" ? body.baseUrl : undefined;

        try {
          const result = await fetchProviderModels({
            provider,
            apiKey,
            baseUrl,
          });
          sendJson(res, 200, result);
        } catch (err) {
          sendJson(res, 400, {
            error: err instanceof Error ? err.message : String(err),
          });
        }
        return;
      }

      // 4. POST /api/session/context-window (Instant Context Window Resize)
      if (req.method === "POST" && url.pathname === "/api/session/context-window") {
        const body = await readJsonBody(req);
        const sessionId = String(body.sessionId ?? "default");
        const windowTokens = Number(body.contextWindowTokens ?? 131_072);
        const cfg = (body.providerConfig as ProviderSelectionConfig | undefined) ?? {
          provider: "demo",
        };
        const managed = await getOrCreateSession(sessionId, {
          ...cfg,
          contextWindowTokens: windowTokens,
        });
        managed.session.setContextWindowTokens(windowTokens);
        await persistManagedSession(managed);
        sendJson(res, 200, await buildStatePayload(managed));
        return;
      }

      // 5. POST /api/session/reset
      if (req.method === "POST" && url.pathname === "/api/session/reset") {
        const body = await readJsonBody(req);
        const sessionId = String(body.sessionId ?? "default");
        sessions.delete(sessionId);
        await sessionStore.delete(sessionId);
        const cfg = (body.providerConfig as ProviderSelectionConfig | undefined) ?? {
          provider: "demo",
        };
        const fresh = await getOrCreateSession(sessionId, cfg);
        sendJson(res, 200, await buildStatePayload(fresh));
        return;
      }

      // 4. POST /api/chat/stream (Server-Sent Events)
      if (req.method === "POST" && url.pathname === "/api/chat/stream") {
        const body = await readJsonBody(req);
        const sessionId = String(body.sessionId ?? "default");
        const message = String(body.message ?? "").trim();
        const approveToolId =
          typeof body.approveToolId === "string" ? body.approveToolId : undefined;
        const cfg = (body.providerConfig as ProviderSelectionConfig | undefined) ?? {
          provider: "demo",
        };

        res.writeHead(200, {
          "Content-Type": "text/event-stream; charset=utf-8",
          "Cache-Control": "no-cache, no-transform",
          Connection: "keep-alive",
          "X-Accel-Buffering": "no",
        });

        const writeSse = (event: string, payload: unknown) => {
          if (res.writableEnded) return;
          res.write(`event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`);
        };

        const abortController = new AbortController();
        res.on("close", () => {
          if (!res.writableEnded) {
            abortController.abort();
          }
        });

        try {
          const managed = await getOrCreateSession(sessionId, cfg);
          if (approveToolId) {
            managed.session.approveCriticalTool(approveToolId);
          }

          const unsubscribe = managed.session.subscribe((ev) => {
            writeSse("runtime_event", ev);
          });
          const onArtifact = (artifact: ArtifactRecord) => {
            const ev: RuntimeEvent = {
              type: "artifact_written",
              path: artifact.path,
              bytes: artifact.bytes,
              previewUrl: artifact.previewUrl,
              isHtml: artifact.isHtml,
              summary: artifact.summary,
              action: artifact.action,
            };
            writeSse("runtime_event", ev);
          };
          artifactListeners.add(onArtifact);

          try {
            const turnResult = await managed.session.runTurn(
              message,
              abortController.signal
            );
            managed.userTurnsCompleted++;
            await persistManagedSession(managed);
            writeSse("turn_done", {
              result: turnResult,
              state: await buildStatePayload(managed),
            });
          } finally {
            artifactListeners.delete(onArtifact);
            unsubscribe();
          }
        } catch (err) {
          const errMsg = err instanceof Error ? err.message : String(err);
          writeSse("turn_error", { error: errMsg });
        } finally {
          res.end();
        }
        return;
      }

      // 5. Static Web UI assets from public/
      const cleanPath =
        url.pathname === "/" ? "/index.html" : url.pathname;
      const resolvedPath = path.resolve(PUBLIC_DIR, `.${cleanPath}`);
      if (!resolvedPath.startsWith(PUBLIC_DIR)) {
        sendJson(res, 403, { error: "Forbidden" });
        return;
      }

      const content = await readFile(resolvedPath);
      const ext = path.extname(resolvedPath).toLowerCase();
      res.writeHead(200, {
        "Content-Type": MIME_TYPES[ext] ?? "application/octet-stream",
        "Cache-Control": "no-cache",
      });
      res.end(content);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === "ENOENT") {
        sendJson(res, 404, { error: "Not found" });
        return;
      }
      sendJson(res, 500, {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  });

  server.listen(port, () => {
    console.log(
      `\n🚀 Lean Agent Runtime Web UI + SSE Server listening at http://localhost:${port}\n`
    );
    // Restore persisted MCP servers in background without blocking HTTP listen
    mcpBridge.loadPersistedConfigsAndConnect().catch((e) => {
      console.error("[MCP] Failed loading persisted config:", e);
    });
  });

  const cleanup = () => {
    mcpBridge.closeAll().catch(() => {});
  };
  process.once("SIGINT", cleanup);
  process.once("SIGTERM", cleanup);

  return server;
}

// Auto-start when executed directly via `npm run web`
if (
  process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  startWebServer();
}
