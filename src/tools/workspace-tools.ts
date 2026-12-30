import {
  mkdir,
  readdir,
  readFile,
  stat,
  unlink,
  writeFile,
} from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { extractFileOutline } from "./code-outline.js";
import type { BusinessToolRegistry } from "./registry.js";

export interface ArtifactRecord {
  /** Normalized forward-slash path relative to workspace root, e.g. "hmcl/index.html" */
  path: string;
  absolutePath: string;
  bytes: number;
  isHtml: boolean;
  previewUrl: string;
  summary?: string;
  updatedAt: number;
  /** Optional edit delta hint for live hot-reload badges */
  action?: "create" | "patch";
}

export interface WorkspaceToolsOptions {
  workspaceRoot: string;
  onArtifactWritten?: (artifact: ArtifactRecord) => void;
}

/**
 * Resolves a user/model relative path strictly inside `workspaceRoot` (preventing `..` traversal).
 */
export function resolveSafeWorkspacePath(
  workspaceRoot: string,
  relPath: string
): { safeAbsolute: string; normalizedRelative: string } {
  const cleaned = relPath.replace(/\\/g, "/").replace(/^\/+/, "").trim();
  if (!cleaned) {
    throw new Error("File path must not be empty.");
  }
  const rootResolved = path.resolve(workspaceRoot);
  const targetResolved = path.resolve(rootResolved, cleaned);
  if (
    targetResolved !== rootResolved &&
    !targetResolved.startsWith(rootResolved + path.sep)
  ) {
    throw new Error(
      `Path "${relPath}" escapes workspace boundary and was blocked.`
    );
  }
  const normalizedRelative = path
    .relative(rootResolved, targetResolved)
    .replace(/\\/g, "/");
  return { safeAbsolute: targetResolved, normalizedRelative };
}

/**
 * Applies a single search/replace block.
 * First attempts exact substring match; if that misses due to minor indentation or CRLF differences,
 * falls back to trimmed line-by-line matching to save an entire failed LLM retry turn.
 */
function applySingleSearchReplace(
  content: string,
  search: string,
  replace: string
): { ok: boolean; updated: string; fuzzyMatched: boolean; linesDelta: number } {
  if (!search) {
    return { ok: false, updated: content, fuzzyMatched: false, linesDelta: 0 };
  }

  // 1. Exact match
  if (content.includes(search)) {
    const updated = content.replace(search, replace);
    const linesDelta =
      updated.split(/\r?\n/).length - content.split(/\r?\n/).length;
    return { ok: true, updated, fuzzyMatched: false, linesDelta };
  }

  // 2. Normalized line-endings + trimmed-line fallback
  const eol = content.includes("\r\n") ? "\r\n" : "\n";
  const srcLines = content.split(/\r?\n/);
  const needleLines = search.replace(/\r\n/g, "\n").split("\n");
  // Trim trailing blank line in needle if accidental
  if (needleLines.length > 1 && needleLines[needleLines.length - 1] === "") {
    needleLines.pop();
  }
  const trimmedNeedle = needleLines.map((l) => l.trim());

  for (let i = 0; i <= srcLines.length - trimmedNeedle.length; i++) {
    let matched = true;
    for (let j = 0; j < trimmedNeedle.length; j++) {
      if (srcLines[i + j]!.trim() !== trimmedNeedle[j]) {
        matched = false;
        break;
      }
    }
    if (matched) {
      const replaceLines = replace.replace(/\r\n/g, "\n").split("\n");
      const nextLines = [
        ...srcLines.slice(0, i),
        ...replaceLines,
        ...srcLines.slice(i + trimmedNeedle.length),
      ];
      const updated = nextLines.join(eol);
      return {
        ok: true,
        updated,
        fuzzyMatched: true,
        linesDelta: nextLines.length - srcLines.length,
      };
    }
  }

  return { ok: false, updated: content, fuzzyMatched: false, linesDelta: 0 };
}

/**
 * Scans existing workspace artifacts on disk so the UI shows all created files even across restarts.
 */
export async function scanWorkspaceArtifacts(
  workspaceRoot: string
): Promise<ArtifactRecord[]> {
  const results: ArtifactRecord[] = [];
  await mkdir(workspaceRoot, { recursive: true });

  async function walk(currentDir: string): Promise<void> {
    const entries = await readdir(currentDir, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.name.startsWith(".") || entry.name === "node_modules") continue;
      const full = path.join(currentDir, entry.name);
      if (entry.isDirectory()) {
        await walk(full);
      } else if (entry.isFile()) {
        const st = await stat(full);
        const rel = path.relative(workspaceRoot, full).replace(/\\/g, "/");
        results.push({
          path: rel,
          absolutePath: full,
          bytes: st.size,
          isHtml: /\.html?$/i.test(rel),
          previewUrl: `/workspace/${encodeURI(rel)}`,
          updatedAt: Math.round(st.mtimeMs),
        });
      }
    }
  }

  await walk(workspaceRoot);
  return results.sort((a, b) => b.updatedAt - a.updatedAt);
}

/**
 * Registers real, sandboxed Workspace & Artifact creation/editing tools into `BusinessToolRegistry`.
 *
 * Designed for extreme speed & token savings on webpage/project creation & iteration:
 * - `workspace.outline`: extract skeleton + line numbers (~80 tok vs reading 6,000 tok full file)
 * - `workspace.readFile`: targeted line-range slice
 * - `workspace.multiEdit`: atomic multi-patch edit with fuzzy whitespace match (zero retry turns)
 * - `workspace.writeFiles`: parallel multi-file creation in a single round-trip
 * - `workspace.writeFile` / `workspace.editFile` / `workspace.listFiles` / `workspace.deleteFile`
 */
export function registerWorkspaceTools(
  registry: BusinessToolRegistry,
  opts: WorkspaceToolsOptions
): void {
  const { workspaceRoot, onArtifactWritten } = opts;

  const emitWrite = (
    normalizedRelative: string,
    safeAbsolute: string,
    bytes: number,
    action: "create" | "patch",
    summary?: string
  ): ArtifactRecord => {
    const record: ArtifactRecord = {
      path: normalizedRelative,
      absolutePath: safeAbsolute,
      bytes,
      isHtml: /\.html?$/i.test(normalizedRelative),
      previewUrl: `/workspace/${encodeURI(normalizedRelative)}`,
      summary,
      updatedAt: Date.now(),
      action,
    };
    onArtifactWritten?.(record);
    return record;
  };

  registry
    .register({
      id: "workspace.outline",
      summary:
        "极速提取 HTML/CSS/JS/TS/Python/MD 文件结构大纲与行号索引（约80 tok，替代全文读取）",
      tags: [
        "大纲",
        "结构",
        "行号",
        "定位",
        "修改",
        "微调",
        "outline",
        "symbols",
        "skeleton",
        "toc",
        "index",
      ],
      sideEffect: "read",
      returnTypeHint: "string",
      inputSchema: z.object({
        path: z.string(),
        maxSymbols: z.number().optional(),
      }),
      execute: async ({ path: relPath, maxSymbols }) => {
        const { safeAbsolute, normalizedRelative } = resolveSafeWorkspacePath(
          workspaceRoot,
          relPath
        );
        const content = await readFile(safeAbsolute, "utf8");
        const outline = extractFileOutline(
          normalizedRelative,
          content,
          Math.min(120, Math.max(10, maxSymbols ?? 80))
        );
        return outline.compactText;
      },
    })
    .register({
      id: "workspace.writeFile",
      summary:
        "在工作区创建或覆写单个代码/网页/文档产物文件，支持在线预览与下载",
      tags: [
        "文件",
        "写",
        "创建",
        "生成",
        "开发",
        "构建",
        "做",
        "代码",
        "网页",
        "界面",
        "应用",
        "项目",
        "产物",
        "启动器",
        "write",
        "file",
        "create",
        "html",
        "code",
        "app",
        "artifact",
      ],
      sideEffect: "write",
      returnTypeHint:
        "{ ok: true; path: string; bytes: number; previewUrl: string }",
      inputSchema: z.object({
        path: z.string(),
        content: z.string(),
        summary: z.string().optional(),
      }),
      execute: async ({ path: relPath, content, summary }) => {
        const { safeAbsolute, normalizedRelative } = resolveSafeWorkspacePath(
          workspaceRoot,
          relPath
        );
        await mkdir(path.dirname(safeAbsolute), { recursive: true });
        await writeFile(safeAbsolute, content, "utf8");
        const bytes = Buffer.byteLength(content, "utf8");
        const record = emitWrite(
          normalizedRelative,
          safeAbsolute,
          bytes,
          "create",
          summary
        );
        return {
          ok: true,
          path: normalizedRelative,
          bytes,
          previewUrl: record.previewUrl,
        };
      },
    })
    .register({
      id: "workspace.writeFiles",
      summary:
        "单轮并发批量写入多个项目文件（如 index.html + styles.css + app.js），极速落盘",
      tags: [
        "批量",
        "多文件",
        "项目",
        "前端",
        "网页",
        "创建",
        "writeFiles",
        "batch",
        "scaffold",
      ],
      sideEffect: "write",
      returnTypeHint:
        "{ ok: true; count: number; files: Array<{ path: string; bytes: number; previewUrl: string }> }",
      inputSchema: z.object({
        files: z.array(
          z.object({
            path: z.string(),
            content: z.string(),
            summary: z.string().optional(),
          })
        ),
      }),
      execute: async ({ files }) => {
        const written = await Promise.all(
          files.map(async (f) => {
            const { safeAbsolute, normalizedRelative } =
              resolveSafeWorkspacePath(workspaceRoot, f.path);
            await mkdir(path.dirname(safeAbsolute), { recursive: true });
            await writeFile(safeAbsolute, f.content, "utf8");
            const bytes = Buffer.byteLength(f.content, "utf8");
            const rec = emitWrite(
              normalizedRelative,
              safeAbsolute,
              bytes,
              "create",
              f.summary
            );
            return {
              path: normalizedRelative,
              bytes,
              previewUrl: rec.previewUrl,
            };
          })
        );
        return { ok: true, count: written.length, files: written };
      },
    })
    .register({
      id: "workspace.multiEdit",
      summary:
        "原子应用多处 SEARCH/REPLACE 局部补丁（支持容错缩进匹配，二轮改网页省 85%+ 输出）",
      tags: [
        "修改",
        "微调",
        "补丁",
        "局部",
        "多处",
        "替换",
        "编辑",
        "multiEdit",
        "patch",
        "edit",
      ],
      sideEffect: "write",
      returnTypeHint:
        "{ ok: true; path: string; applied: number; fuzzyMatches: number; linesDelta: number; bytes: number; previewUrl: string }",
      inputSchema: z.object({
        path: z.string(),
        edits: z.array(
          z.object({
            search: z.string(),
            replace: z.string(),
          })
        ),
        summary: z.string().optional(),
      }),
      execute: async ({ path: relPath, edits, summary }) => {
        const { safeAbsolute, normalizedRelative } = resolveSafeWorkspacePath(
          workspaceRoot,
          relPath
        );
        let working = await readFile(safeAbsolute, "utf8");
        const beforeBytes = Buffer.byteLength(working, "utf8");
        let fuzzyMatches = 0;
        let totalLinesDelta = 0;

        for (let i = 0; i < edits.length; i++) {
          const e = edits[i]!;
          const res = applySingleSearchReplace(working, e.search, e.replace);
          if (!res.ok) {
            throw new Error(
              `Edit #${i + 1} failed: target snippet not found in "${normalizedRelative}". No changes written (atomic rollback). Call workspace.outline + workspace.readFile for exact lines.`
            );
          }
          working = res.updated;
          if (res.fuzzyMatched) fuzzyMatches++;
          totalLinesDelta += res.linesDelta;
        }

        await writeFile(safeAbsolute, working, "utf8");
        const afterBytes = Buffer.byteLength(working, "utf8");
        const rec = emitWrite(
          normalizedRelative,
          safeAbsolute,
          afterBytes,
          "patch",
          summary ?? `局部补丁 ×${edits.length} (${afterBytes - beforeBytes >= 0 ? "+" : ""}${afterBytes - beforeBytes} B)`
        );
        return {
          ok: true,
          path: normalizedRelative,
          applied: edits.length,
          fuzzyMatches,
          linesDelta: totalLinesDelta,
          bytes: afterBytes,
          previewUrl: rec.previewUrl,
        };
      },
    })
    .register({
      id: "workspace.editFile",
      summary: "对工作区已有文件执行单处 SEARCH/REPLACE 局部修改（支持容错缩进匹配）",
      tags: ["修改", "编辑", "替换", "补丁", "edit", "patch", "replace", "file"],
      sideEffect: "write",
      returnTypeHint: "{ ok: true; path: string; bytes: number; previewUrl: string }",
      inputSchema: z.object({
        path: z.string(),
        search: z.string(),
        replace: z.string(),
      }),
      execute: async ({ path: relPath, search, replace }) => {
        const { safeAbsolute, normalizedRelative } = resolveSafeWorkspacePath(
          workspaceRoot,
          relPath
        );
        const existing = await readFile(safeAbsolute, "utf8");
        const res = applySingleSearchReplace(existing, search, replace);
        if (!res.ok) {
          throw new Error(
            `Target search string not found in "${normalizedRelative}". Call workspace.outline + workspace.readFile to verify exact lines.`
          );
        }
        await writeFile(safeAbsolute, res.updated, "utf8");
        const bytes = Buffer.byteLength(res.updated, "utf8");
        const rec = emitWrite(
          normalizedRelative,
          safeAbsolute,
          bytes,
          "patch",
          "单处局部补丁更新"
        );
        return {
          ok: true,
          path: normalizedRelative,
          bytes,
          previewUrl: rec.previewUrl,
        };
      },
    })
    .register({
      id: "workspace.readFile",
      summary: "按行范围精准读取工作区文件片段（默认最多返回 180 行，建议先调用 outline）",
      tags: ["读取", "查看", "文件", "源码", "read", "file", "cat"],
      sideEffect: "read",
      returnTypeHint:
        "{ path: string; totalLines: number; startLine: number; endLine: number; content: string }",
      inputSchema: z.object({
        path: z.string(),
        startLine: z.number().optional(),
        endLine: z.number().optional(),
      }),
      execute: async ({ path: relPath, startLine, endLine }) => {
        const { safeAbsolute, normalizedRelative } = resolveSafeWorkspacePath(
          workspaceRoot,
          relPath
        );
        const text = await readFile(safeAbsolute, "utf8");
        const lines = text.split(/\r?\n/);
        const s = Math.max(1, startLine ?? 1);
        const e = Math.min(lines.length, endLine ?? s + 179);
        const slice = lines
          .slice(s - 1, e)
          .map((l, idx) => `${s + idx}: ${l}`)
          .join("\n");
        return {
          path: normalizedRelative,
          totalLines: lines.length,
          startLine: s,
          endLine: e,
          content: slice,
        };
      },
    })
    .register({
      id: "workspace.listFiles",
      summary: "列出工作区目录中的所有已创建产物文件及大小",
      tags: ["目录", "列表", "文件", "产物", "list", "ls", "dir", "workspace"],
      sideEffect: "read",
      returnTypeHint: "Array<{ path: string; bytes: number; previewUrl: string }>",
      inputSchema: z.object({
        subDir: z.string().optional(),
      }),
      execute: async ({ subDir }) => {
        const targetRoot = subDir
          ? resolveSafeWorkspacePath(workspaceRoot, subDir).safeAbsolute
          : workspaceRoot;
        await mkdir(targetRoot, { recursive: true });
        const all = await scanWorkspaceArtifacts(workspaceRoot);
        const prefix = subDir
          ? subDir.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "") + "/"
          : "";
        return all
          .filter((a) => !prefix || a.path.startsWith(prefix))
          .map((a) => ({
            path: a.path,
            bytes: a.bytes,
            isHtml: a.isHtml,
            previewUrl: a.previewUrl,
          }));
      },
    })
    .register({
      id: "workspace.deleteFile",
      summary: "删除工作区指定文件（高危操作需确认）",
      tags: ["删除", "清理", "文件", "delete", "rm"],
      sideEffect: "critical",
      returnTypeHint: "{ deleted: string }",
      inputSchema: z.object({
        path: z.string(),
      }),
      execute: async ({ path: relPath }) => {
        const { safeAbsolute, normalizedRelative } = resolveSafeWorkspacePath(
          workspaceRoot,
          relPath
        );
        await unlink(safeAbsolute);
        return { deleted: normalizedRelative };
      },
    });
}
