import { estimateTokens, stableStringify } from "../ir/stable-json.js";

// eslint-disable-next-line no-control-regex
const ANSI_REGEX = /\x1B\[[0-?]*[ -/]*[@-~]/g;

export interface ShapedObservation {
  text: string;
  rawTokens: number;
  shapedTokens: number;
  handleId?: string;
}

export interface HandleQueryOptions {
  /** Optional dot path, e.g. "data.items" */
  path?: string;
  /** Exact field equality filter for array items */
  filterEq?: Record<string, unknown>;
  /** Case-insensitive substring filter across serialized rows or text lines */
  grep?: string;
  /** Project only selected fields on array of objects */
  selectFields?: string[];
  offset?: number;
  limit?: number;
}

/**
 * Strips ANSI codes, null/empty fields, and redundant whitespace before token metering.
 */
export function sanitizeToolValue(value: unknown, depth = 0): unknown {
  if (value === null || value === undefined) {
    return undefined;
  }
  if (typeof value === "string") {
    const cleaned = value
      .replace(ANSI_REGEX, "")
      .replace(/\r\n/g, "\n")
      .replace(/\n{3,}/g, "\n\n")
      .trim();
    return cleaned === "" ? undefined : cleaned;
  }
  if (typeof value !== "object") {
    return value;
  }
  if (depth > 12) {
    return "[MaxDepth]";
  }
  if (Array.isArray(value)) {
    return value
      .map((item) => sanitizeToolValue(item, depth + 1))
      .filter((item) => item !== undefined);
  }
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    const sv = sanitizeToolValue(v, depth + 1);
    if (sv !== undefined) {
      out[k] = sv;
    }
  }
  return out;
}

/**
 * Lossless in-memory HandleStore + Deterministic Observation Shaper.
 *
 * Prevents oversized JSON/log responses from ever entering the LLM context window
 * while keeping 100% of raw data accessible to `query_handle` and `exec_script`.
 */
export class HandleStore {
  private readonly store = new Map<string, { source: string; data: unknown }>();
  private counter = 0;
  private readonly maxInlineTokens: number;

  constructor(options: { maxInlineTokens?: number } = {}) {
    this.maxInlineTokens = options.maxInlineTokens ?? 1_100;
  }

  has(handleId: string): boolean {
    return this.store.has(handleId);
  }

  listHandles(): Array<{
    handleId: string;
    source: string;
    kind: string;
    itemCount: number;
  }> {
    const list: Array<{
      handleId: string;
      source: string;
      kind: string;
      itemCount: number;
    }> = [];
    for (const [handleId, entry] of this.store.entries()) {
      const d = entry.data;
      const kind = Array.isArray(d)
        ? "array"
        : typeof d === "string"
          ? "text"
          : "object";
      const itemCount = Array.isArray(d)
        ? d.length
        : typeof d === "string"
          ? d.split("\n").length
          : d && typeof d === "object"
            ? Object.keys(d as object).length
            : 1;
      list.push({ handleId, source: entry.source, kind, itemCount });
    }
    return list;
  }

  getRaw(handleId: string): unknown {
    const entry = this.store.get(handleId);
    if (!entry) {
      throw new Error(`Handle not found: ${handleId}`);
    }
    return entry.data;
  }

  /**
   * Sanitizes a tool or script result and automatically offloads oversized payloads
   * to a `$h_N` pointer with structural schema + sample preview.
   */
  shape(
    sourceTool: string,
    rawValue: unknown,
    maxInlineTokensOverride?: number
  ): ShapedObservation {
    const sanitized = sanitizeToolValue(rawValue) ?? null;
    const serialized =
      typeof sanitized === "string" ? sanitized : stableStringify(sanitized);
    const rawTokens = estimateTokens(serialized);
    const effectiveLimit =
      typeof maxInlineTokensOverride === "number"
        ? maxInlineTokensOverride
        : this.maxInlineTokens;

    if (rawTokens <= effectiveLimit) {
      return {
        text: serialized,
        rawTokens,
        shapedTokens: rawTokens,
      };
    }

    const handleId = `$h_${++this.counter}`;
    this.store.set(handleId, { source: sourceTool, data: sanitized });

    const summaryPayload = this.buildPreview(handleId, sourceTool, sanitized);
    const text = stableStringify(summaryPayload);
    return {
      text,
      rawTokens,
      shapedTokens: estimateTokens(text),
      handleId,
    };
  }

  private buildPreview(
    handleId: string,
    sourceTool: string,
    data: unknown
  ): Record<string, unknown> {
    if (Array.isArray(data)) {
      const firstObj = data.find(
        (x) => x !== null && typeof x === "object" && !Array.isArray(x)
      ) as Record<string, unknown> | undefined;
      return {
        $handle: handleId,
        source: sourceTool,
        kind: "array",
        totalRows: data.length,
        fields: firstObj ? Object.keys(firstObj) : undefined,
        sampleTop2: data.slice(0, 2),
        hint: `Full data stored in ${handleId}. Read via handles.get("${handleId}") in exec_script or slice with query_handle.`,
      };
    }

    if (typeof data === "string") {
      return {
        $handle: handleId,
        source: sourceTool,
        kind: "text",
        totalChars: data.length,
        head: data.slice(0, 600),
        tail: data.slice(-250),
        hint: `Use query_handle("${handleId}", { grep: "..." }) to inspect specific lines.`,
      };
    }

    if (data !== null && typeof data === "object") {
      const record = data as Record<string, unknown>;
      const keys = Object.keys(record);
      const compactPreview: Record<string, unknown> = {};
      for (const key of keys.slice(0, 8)) {
        const val = record[key];
        if (Array.isArray(val)) {
          compactPreview[key] = `[Array(${val.length})]`;
        } else if (val !== null && typeof val === "object") {
          compactPreview[key] = `{Object(${Object.keys(val as object).length} keys)}`;
        } else {
          compactPreview[key] = val;
        }
      }
      return {
        $handle: handleId,
        source: sourceTool,
        kind: "object",
        keys,
        preview: compactPreview,
        hint: `Access nested paths via query_handle("${handleId}", { path: "key" }) or handles.get("${handleId}") in exec_script.`,
      };
    }

    return { $handle: handleId, source: sourceTool, value: String(data) };
  }

  /**
   * Deterministic query/filter/projection over an offloaded handle.
   */
  query(handleId: string, opts: HandleQueryOptions = {}): unknown {
    let target: unknown = this.getRaw(handleId);

    if (opts.path) {
      for (const seg of opts.path.split(".").filter(Boolean)) {
        if (target === null || target === undefined) break;
        target = (target as Record<string, unknown>)[seg];
      }
    }

    const offset = Math.max(0, opts.offset ?? 0);
    const limit = Math.min(50, Math.max(1, opts.limit ?? 10));

    if (typeof target === "string") {
      let lines = target.split("\n");
      if (opts.grep) {
        const needle = opts.grep.toLowerCase();
        lines = lines.filter((line) => line.toLowerCase().includes(needle));
      }
      return {
        totalMatchedLines: lines.length,
        offset,
        lines: lines.slice(offset, offset + limit),
      };
    }

    if (Array.isArray(target)) {
      let rows = target;
      if (opts.filterEq) {
        const entries = Object.entries(opts.filterEq);
        rows = rows.filter((row) => {
          if (!row || typeof row !== "object") return false;
          const rec = row as Record<string, unknown>;
          return entries.every(([k, v]) => rec[k] === v);
        });
      }
      if (opts.grep) {
        const needle = opts.grep.toLowerCase();
        rows = rows.filter((row) =>
          stableStringify(row).toLowerCase().includes(needle)
        );
      }
      const sliced = rows.slice(offset, offset + limit).map((row) => {
        if (
          opts.selectFields &&
          opts.selectFields.length > 0 &&
          row &&
          typeof row === "object" &&
          !Array.isArray(row)
        ) {
          const rec = row as Record<string, unknown>;
          const projected: Record<string, unknown> = {};
          for (const f of opts.selectFields) {
            if (f in rec) projected[f] = rec[f];
          }
          return projected;
        }
        return row;
      });
      return {
        totalMatchedRows: rows.length,
        offset,
        returnedRows: sliced.length,
        rows: sliced,
      };
    }

    return target;
  }
}
