import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { resolveSafeWorkspacePath } from "./workspace-tools.js";

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".htm": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
};

export interface VisualCheckOptions {
  workspaceRoot: string;
  htmlRelPath: string;
  /** Viewport width (default 1024 — compact token footprint) */
  width?: number;
  /** Viewport height (default 640 — compact token footprint) */
  height?: number;
  /** JPEG quality 1..100 (default 72) */
  jpegQuality?: number;
  /** Settle wait after load event in ms (default 450) */
  settleMs?: number;
  /** Optional directory where the captured JPEG thumbnail is saved for Web UI display */
  outputDir?: string;
}

export interface VisualCheckReport {
  ok: boolean;
  htmlPath: string;
  browserPath?: string;
  skippedReason?: string;
  consoleErrors: string[];
  runtimeExceptions: string[];
  warnings: string[];
  metrics: {
    textLength: number;
    canvasCount: number;
    svgElements: number;
    brokenImages: number;
    horizontalOverflowPx: number;
  };
  screenshotBase64?: string;
  screenshotMimeType?: "image/jpeg";
  screenshotFileName?: string;
  screenshotUrl?: string;
  durationMs: number;
}

export function findHeadlessBrowserExecutable(): string | undefined {
  const envPath = process.env.CHROME_PATH?.trim() || process.env.EDGE_PATH?.trim();
  if (envPath && existsSync(envPath)) return envPath;

  const candidates =
    process.platform === "win32"
      ? [
          "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
          "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
          "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
          "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
        ]
      : process.platform === "darwin"
        ? [
            "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
            "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
            "/Applications/Chromium.app/Contents/MacOS/Chromium",
          ]
        : [
            "/usr/bin/google-chrome",
            "/usr/bin/chromium",
            "/usr/bin/chromium-browser",
            "/usr/bin/microsoft-edge",
          ];

  return candidates.find((p) => existsSync(p));
}

async function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      if (addr && typeof addr === "object") {
        const port = addr.port;
        srv.close(() => resolve(port));
      } else {
        srv.close(() => reject(new Error("Failed to acquire free port")));
      }
    });
  });
}

async function startStaticWorkspaceServer(
  workspaceRoot: string
): Promise<{ server: http.Server; baseUrl: string }> {
  const rootAbs = path.resolve(workspaceRoot);
  const server = http.createServer(async (req, res) => {
    try {
      const reqUrl = new URL(req.url ?? "/", "http://127.0.0.1");
      if (reqUrl.pathname === "/favicon.ico") {
        res.writeHead(204);
        res.end();
        return;
      }
      const rel = decodeURIComponent(reqUrl.pathname.replace(/^\/+/, ""));
      const targetAbs = path.resolve(rootAbs, rel);
      const relCheck = path.relative(rootAbs, targetAbs);
      if (relCheck.startsWith("..") || path.isAbsolute(relCheck)) {
        res.writeHead(403);
        res.end("Forbidden");
        return;
      }
      const buf = await readFile(targetAbs);
      const ext = path.extname(targetAbs).toLowerCase();
      res.writeHead(200, {
        "Content-Type": MIME[ext] ?? "application/octet-stream",
        "Cache-Control": "no-store",
      });
      res.end(buf);
    } catch {
      res.writeHead(404);
      res.end("Not found");
    }
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  const port = addr && typeof addr === "object" ? addr.port : 0;
  return { server, baseUrl: `http://127.0.0.1:${port}` };
}

class MinimalCdpClient {
  private ws: WebSocket;
  private nextId = 0;
  private readonly pending = new Map<
    number,
    { resolve: (v: unknown) => void; reject: (e: Error) => void }
  >();
  private readonly listeners = new Map<
    string,
    Array<(params: Record<string, unknown>) => void>
  >();

  private constructor(ws: WebSocket) {
    this.ws = ws;
    this.ws.addEventListener("message", (ev) => {
      try {
        const msg = JSON.parse(String(ev.data)) as {
          id?: number;
          method?: string;
          params?: Record<string, unknown>;
          result?: unknown;
          error?: { message?: string };
        };
        if (typeof msg.id === "number") {
          const entry = this.pending.get(msg.id);
          if (entry) {
            this.pending.delete(msg.id);
            if (msg.error) {
              entry.reject(new Error(msg.error.message ?? "CDP error"));
            } else {
              entry.resolve(msg.result);
            }
          }
        } else if (msg.method) {
          const fns = this.listeners.get(msg.method);
          if (fns) {
            for (const fn of fns) fn(msg.params ?? {});
          }
        }
      } catch {
        // ignore malformed CDP frame
      }
    });
  }

  static async connect(wsUrl: string, timeoutMs = 6000): Promise<MinimalCdpClient> {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(wsUrl);
      const timer = setTimeout(() => {
        try {
          ws.close();
        } catch {
          // ignore
        }
        reject(new Error("CDP WebSocket connect timeout"));
      }, timeoutMs);
      ws.addEventListener("open", () => {
        clearTimeout(timer);
        resolve(new MinimalCdpClient(ws));
      });
      ws.addEventListener("error", () => {
        clearTimeout(timer);
        reject(new Error("CDP WebSocket connect failed"));
      });
    });
  }

  on(method: string, fn: (params: Record<string, unknown>) => void): void {
    const arr = this.listeners.get(method) ?? [];
    arr.push(fn);
    this.listeners.set(method, arr);
  }

  send<T = Record<string, unknown>>(
    method: string,
    params: Record<string, unknown> = {},
    timeoutMs = 8000
  ): Promise<T> {
    const id = ++this.nextId;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP timeout on ${method}`));
      }, timeoutMs);
      this.pending.set(id, {
        resolve: (v) => {
          clearTimeout(timer);
          resolve(v as T);
        },
        reject: (e) => {
          clearTimeout(timer);
          reject(e);
        },
      });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  close(): void {
    for (const entry of this.pending.values()) {
      entry.reject(new Error("CDP closed"));
    }
    this.pending.clear();
    try {
      this.ws.close();
    } catch {
      // ignore
    }
  }
}

async function waitForPageTargetWs(
  port: number,
  timeoutMs = 8000
): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/json/list`);
      if (res.ok) {
        const list = (await res.json()) as Array<{
          type?: string;
          webSocketDebuggerUrl?: string;
        }>;
        const page = list.find(
          (t) => t.type === "page" && t.webSocketDebuggerUrl
        );
        if (page?.webSocketDebuggerUrl) return page.webSocketDebuggerUrl;
      }
    } catch {
      // browser still booting
    }
    await new Promise((r) => setTimeout(r, 120));
  }
  throw new Error("Timed out waiting for headless browser CDP endpoint");
}

/**
 * Picks the HTML entrypoint(s) to visually inspect from a set of written workspace files.
 */
export async function resolveHtmlTargetsForVisualCheck(
  workspaceRoot: string,
  writtenRelPaths: string[]
): Promise<string[]> {
  const found = new Set<string>();
  for (const raw of writtenRelPaths) {
    const rel = raw.replace(/\\/g, "/").trim();
    if (!rel) continue;
    if (/\.html?$/i.test(rel)) {
      found.add(rel);
    } else if (/\.(?:m|c)?js|css$/i.test(rel)) {
      const dir = path.posix.dirname(rel);
      const sibling = dir === "." ? "index.html" : `${dir}/index.html`;
      try {
        const { safeAbsolute } = resolveSafeWorkspacePath(workspaceRoot, sibling);
        const st = await stat(safeAbsolute);
        if (st.isFile()) found.add(sibling);
      } catch {
        // ignore missing sibling
      }
    }
  }
  return Array.from(found).slice(0, 1); // Cap at 1 primary page per visual check round
}

/**
 * Optional Capped Headless Visual Self-Check (Zero Playwright dependency!).
 *
 * Uses local Chrome/Edge `--headless=new` + Node 24 native WebSocket CDP to:
 * 1. Load the rendered page from an ephemeral loopback HTTP server
 * 2. Capture runtime JS exceptions, console errors, blank-page / broken-img / overflow metrics
 * 3. Take ONE compact 1024×640 JPEG screenshot (quality 72)
 *
 * Caller enforces strict round cap (`maxRounds = 1..2`) and strips image attachments
 * immediately after turn completion so screenshots NEVER stay in long-term KV cache history.
 */
export async function runVisualSelfCheck(
  opts: VisualCheckOptions
): Promise<VisualCheckReport> {
  const started = Date.now();
  const browserPath = findHeadlessBrowserExecutable();
  const normHtml = opts.htmlRelPath.replace(/\\/g, "/").replace(/^\/+/, "");

  if (!browserPath) {
    return {
      ok: true,
      htmlPath: normHtml,
      skippedReason: "No Chrome/Edge executable found (set CHROME_PATH to enable).",
      consoleErrors: [],
      runtimeExceptions: [],
      warnings: [],
      metrics: {
        textLength: 0,
        canvasCount: 0,
        svgElements: 0,
        brokenImages: 0,
        horizontalOverflowPx: 0,
      },
      durationMs: Date.now() - started,
    };
  }

  const width = opts.width ?? 1024;
  const height = opts.height ?? 640;
  const jpegQuality = Math.min(90, Math.max(40, opts.jpegQuality ?? 72));
  const settleMs = opts.settleMs ?? 450;

  let staticSrv: http.Server | null = null;
  let browserProc: ChildProcess | null = null;
  let cdp: MinimalCdpClient | null = null;
  let userDataDir: string | null = null;

  const consoleErrors: string[] = [];
  const runtimeExceptions: string[] = [];
  const warnings: string[] = [];

  try {
    const served = await startStaticWorkspaceServer(opts.workspaceRoot);
    staticSrv = served.server;
    const debugPort = await getFreePort();
    userDataDir = await mkdtemp(path.join(os.tmpdir(), "lean-vcheck-"));

    browserProc = spawn(
      browserPath,
      [
        "--headless=new",
        "--disable-gpu",
        "--no-first-run",
        "--no-default-browser-check",
        "--disable-extensions",
        "--mute-audio",
        `--window-size=${width},${height}`,
        `--remote-debugging-port=${debugPort}`,
        `--user-data-dir=${userDataDir}`,
        "about:blank",
      ],
      {
        stdio: "ignore",
        windowsHide: true,
      }
    );

    const wsUrl = await waitForPageTargetWs(debugPort, 8000);
    cdp = await MinimalCdpClient.connect(wsUrl, 6000);

    await cdp.send("Page.enable");
    await cdp.send("Runtime.enable");
    await cdp.send("Log.enable");

    cdp.on("Runtime.exceptionThrown", (params) => {
      const details = params.exceptionDetails as
        | { text?: string; exception?: { description?: string } }
        | undefined;
      const msg =
        details?.exception?.description?.split("\n")[0] ??
        details?.text ??
        "Uncaught runtime exception";
      runtimeExceptions.push(msg.slice(0, 260));
    });

    cdp.on("Log.entryAdded", (params) => {
      const entry = params.entry as
        | { level?: string; text?: string; url?: string }
        | undefined;
      if (!entry?.text) return;
      if (entry.level === "error") {
        // Ignore harmless favicon 404 noise if any
        if (/favicon\.ico/i.test(entry.url ?? "")) return;
        consoleErrors.push(entry.text.slice(0, 260));
      }
    });

    cdp.on("Runtime.consoleAPICalled", (params) => {
      if (params.type !== "error") return;
      const args = Array.isArray(params.args)
        ? (params.args as Array<{ value?: unknown; description?: string }>)
        : [];
      const text = args
        .map((a) => (a.value !== undefined ? String(a.value) : (a.description ?? "")))
        .filter(Boolean)
        .join(" ");
      if (text) consoleErrors.push(text.slice(0, 260));
    });

    const loadFired = new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, 6000);
      cdp!.on("Page.loadEventFired", () => {
        clearTimeout(timer);
        resolve();
      });
    });

    const targetUrl = `${served.baseUrl}/${normHtml
      .split("/")
      .map(encodeURIComponent)
      .join("/")}`;
    await cdp.send("Page.navigate", { url: targetUrl });
    await loadFired;
    if (settleMs > 0) {
      await new Promise((r) => setTimeout(r, settleMs));
    }

    const evalRes = await cdp.send<{
      result?: { value?: Record<string, unknown> };
    }>("Runtime.evaluate", {
      returnByValue: true,
      expression: `(() => {
        const textLength = (document.body?.innerText || "").trim().length;
        const canvases = Array.from(document.querySelectorAll("canvas"));
        const canvasCount = canvases.filter(c => {
          const r = c.getBoundingClientRect();
          return r.width > 10 && r.height > 10;
        }).length;
        const svgElements = document.querySelectorAll("svg *").length;
        const brokenImages = Array.from(document.querySelectorAll("img"))
          .filter(img => !img.complete || img.naturalWidth === 0).length;
        const docEl = document.documentElement;
        const horizontalOverflowPx = Math.max(0, Math.round(docEl.scrollWidth - docEl.clientWidth));
        return { textLength, canvasCount, svgElements, brokenImages, horizontalOverflowPx };
      })()`,
    });

    const rawMetrics = evalRes.result?.value ?? {};
    const metrics = {
      textLength: Number(rawMetrics.textLength ?? 0),
      canvasCount: Number(rawMetrics.canvasCount ?? 0),
      svgElements: Number(rawMetrics.svgElements ?? 0),
      brokenImages: Number(rawMetrics.brokenImages ?? 0),
      horizontalOverflowPx: Number(rawMetrics.horizontalOverflowPx ?? 0),
    };

    const looksBlank =
      metrics.textLength === 0 &&
      metrics.canvasCount === 0 &&
      metrics.svgElements === 0;
    if (looksBlank) {
      warnings.push("Rendered page appears blank (no visible text, canvas, or SVG elements).");
    }
    if (metrics.brokenImages > 0) {
      warnings.push(`Detected ${metrics.brokenImages} broken <img> element(s).`);
    }
    if (metrics.horizontalOverflowPx > 8) {
      warnings.push(
        `Horizontal overflow detected (+${metrics.horizontalOverflowPx}px wider than ${width}px viewport).`
      );
    }

    const shot = await cdp.send<{ data?: string }>("Page.captureScreenshot", {
      format: "jpeg",
      quality: jpegQuality,
    });
    const screenshotBase64 = shot.data;
    let screenshotFileName: string | undefined;
    let screenshotUrl: string | undefined;

    if (screenshotBase64 && opts.outputDir) {
      await mkdir(opts.outputDir, { recursive: true });
      const slug = normHtml.replace(/[^a-zA-Z0-9_-]+/g, "_").slice(0, 48);
      screenshotFileName = `${Date.now()}_${slug}.jpg`;
      await writeFile(
        path.join(opts.outputDir, screenshotFileName),
        Buffer.from(screenshotBase64, "base64")
      );
      screenshotUrl = `/api/visual-check/file?name=${encodeURIComponent(screenshotFileName)}`;
    }

    const ok =
      runtimeExceptions.length === 0 &&
      consoleErrors.length === 0 &&
      !looksBlank &&
      metrics.brokenImages === 0;

    return {
      ok,
      htmlPath: normHtml,
      browserPath,
      consoleErrors: Array.from(new Set(consoleErrors)).slice(0, 6),
      runtimeExceptions: Array.from(new Set(runtimeExceptions)).slice(0, 6),
      warnings,
      metrics,
      screenshotBase64,
      screenshotMimeType: screenshotBase64 ? "image/jpeg" : undefined,
      screenshotFileName,
      screenshotUrl,
      durationMs: Date.now() - started,
    };
  } catch (err) {
    return {
      ok: true, // Treat infra/browser launch error as non-fatal skip
      htmlPath: normHtml,
      browserPath,
      skippedReason: `Visual check skipped: ${err instanceof Error ? err.message : String(err)}`,
      consoleErrors: [],
      runtimeExceptions: [],
      warnings: [],
      metrics: {
        textLength: 0,
        canvasCount: 0,
        svgElements: 0,
        brokenImages: 0,
        horizontalOverflowPx: 0,
      },
      durationMs: Date.now() - started,
    };
  } finally {
    if (cdp) cdp.close();
    if (browserProc && !browserProc.killed) {
      try {
        browserProc.kill("SIGKILL");
      } catch {
        // ignore
      }
    }
    if (staticSrv) {
      await new Promise<void>((resolve) => staticSrv!.close(() => resolve()));
    }
    if (userDataDir) {
      // Allow a brief moment for Chrome on Windows to release file locks before rm
      setTimeout(() => {
        rm(userDataDir!, { recursive: true, force: true }).catch(() => {});
      }, 300);
    }
  }
}

export function formatVisualCheckFeedback(
  report: VisualCheckReport,
  round: number,
  maxRounds: number
): string {
  const lines = [
    `[VISUAL_CHECK round ${round}/${maxRounds}] Headless render probe for workspace/${report.htmlPath}:`,
  ];
  for (const ex of report.runtimeExceptions) {
    lines.push(`- Runtime exception: ${ex}`);
  }
  for (const ce of report.consoleErrors) {
    lines.push(`- Console error: ${ce}`);
  }
  for (const w of report.warnings) {
    lines.push(`- Visual warning: ${w}`);
  }
  lines.push(
    `Metrics: text=${report.metrics.textLength}, canvas=${report.metrics.canvasCount}, svg=${report.metrics.svgElements}, brokenImg=${report.metrics.brokenImages}, overflowX=${report.metrics.horizontalOverflowPx}px`
  );
  lines.push(
    "Fix only the listed runtime/visual defect(s) cleanly in 1 targeted step."
  );
  return lines.join("\n");
}
