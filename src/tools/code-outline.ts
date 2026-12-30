import path from "node:path";

export interface OutlineSymbol {
  line: number;
  kind: string;
  label: string;
}

export interface FileOutlineResult {
  path: string;
  ext: string;
  totalLines: number;
  bytes: number;
  symbols: OutlineSymbol[];
  compactText: string;
}

/**
 * Deterministic, zero-dependency, zero-LLM structural skeleton extractor.
 * Lets agents locate exact line ranges in large HTML / CSS / JS / TS / Python / Markdown files
 * for ~50-150 tokens instead of reading thousands of lines into billed context.
 */
export function extractFileOutline(
  relPath: string,
  content: string,
  maxSymbols = 80
): FileOutlineResult {
  const ext = path.extname(relPath).toLowerCase();
  const lines = content.split(/\r?\n/);
  const bytes = Buffer.byteLength(content, "utf8");
  const symbols: OutlineSymbol[] = [];

  const push = (line: number, kind: string, raw: string) => {
    if (symbols.length >= maxSymbols) return;
    const cleaned = raw.replace(/\s+/g, " ").trim().slice(0, 96);
    if (cleaned) {
      symbols.push({ line, kind, label: cleaned });
    }
  };

  if (ext === ".html" || ext === ".htm") {
    let inStyle = false;
    let inScript = false;
    for (let i = 0; i < lines.length; i++) {
      const ln = i + 1;
      const t = lines[i]!.trim();
      if (!t) continue;

      if (/<style\b/i.test(t)) {
        inStyle = true;
        push(ln, "style", "<style> block start");
        continue;
      }
      if (/<\/style>/i.test(t)) {
        inStyle = false;
        push(ln, "style-end", "</style>");
        continue;
      }
      if (/<script\b/i.test(t)) {
        inScript = true;
        push(ln, "script", t.slice(0, 60));
        continue;
      }
      if (/<\/script>/i.test(t)) {
        inScript = false;
        push(ln, "script-end", "</script>");
        continue;
      }

      if (inStyle) {
        const cssMatch = t.match(/^([.#@:a-zA-Z0-9_\-[\]="'\s,>*+~]+)\s*\{/);
        if (cssMatch && !t.startsWith("/*")) {
          push(ln, "css", cssMatch[1]!);
        }
      } else if (inScript) {
        const fn =
          t.match(/^(?:async\s+)?function\s+([a-zA-Z_$][\w$]*)\s*\(/) ??
          t.match(
            /^(?:const|let|var)\s+([a-zA-Z_$][\w$]*)\s*=\s*(?:async\s*)?(?:\([^)]*\)|[a-zA-Z_$][\w$]*)\s*=>/
          ) ??
          t.match(/^class\s+([a-zA-Z_$][\w$]*)/);
        if (fn) {
          push(ln, "fn", t);
        }
      } else {
        // HTML structural landmarks and elements with id attributes
        if (
          /<(?:title|header|nav|main|section|article|aside|footer|canvas|svg|form|dialog|h[1-3])\b/i.test(
            t
          ) ||
          /\bid\s*=\s*["'][^"']+["']/i.test(t)
        ) {
          push(ln, "dom", t);
        }
      }
    }
  } else if (ext === ".css" || ext === ".scss") {
    for (let i = 0; i < lines.length; i++) {
      const ln = i + 1;
      const t = lines[i]!.trim();
      if (!t || t.startsWith("/*") || t.startsWith("*")) continue;
      if (t.startsWith("@media") || t.startsWith("@keyframes") || t.startsWith(":root")) {
        push(ln, "rule", t);
      } else if (/^[.#a-zA-Z][^{]*\{/.test(t)) {
        push(ln, "selector", t.slice(0, t.indexOf("{")));
      }
    }
  } else if (
    ext === ".ts" ||
    ext === ".tsx" ||
    ext === ".js" ||
    ext === ".jsx" ||
    ext === ".mjs"
  ) {
    for (let i = 0; i < lines.length; i++) {
      const ln = i + 1;
      const t = lines[i]!.trim();
      if (!t || t.startsWith("//") || t.startsWith("*")) continue;
      if (
        /^(?:export\s+)?(?:default\s+)?(?:async\s+)?function\b/.test(t) ||
        /^(?:export\s+)?(?:abstract\s+)?class\b/.test(t) ||
        /^(?:export\s+)?(?:interface|type|enum)\s+[A-Z]/.test(t) ||
        /^(?:export\s+)?(?:const|let)\s+[a-zA-Z_$][\w$]*\s*=\s*(?:async\s*)?(?:\([^)]*\)|[a-zA-Z_$][\w$]*)\s*=>/.test(
          t
        )
      ) {
        push(ln, "sym", t);
      }
    }
  } else if (ext === ".py") {
    for (let i = 0; i < lines.length; i++) {
      const ln = i + 1;
      const t = lines[i]!.trim();
      if (/^(?:async\s+)?def\s+/.test(t) || /^class\s+/.test(t)) {
        push(ln, "py", t);
      }
    }
  } else if (ext === ".md") {
    for (let i = 0; i < lines.length; i++) {
      const ln = i + 1;
      const t = lines[i]!.trim();
      if (/^#{1,4}\s+/.test(t)) {
        push(ln, "h", t);
      }
    }
  } else if (ext === ".json") {
    try {
      const parsed = JSON.parse(content) as unknown;
      if (Array.isArray(parsed)) {
        push(1, "json", `Array(${parsed.length})`);
      } else if (parsed && typeof parsed === "object") {
        for (const k of Object.keys(parsed as object).slice(0, maxSymbols)) {
          push(1, "key", k);
        }
      }
    } catch {
      push(1, "json", "Unparsed JSON");
    }
  } else {
    // Fallback: emit top-level non-empty section hints every ~50 lines
    for (let i = 0; i < lines.length && symbols.length < maxSymbols; i += 50) {
      push(i + 1, "line", lines[i]!.trim() || "(blank)");
    }
  }

  const header = `# ${relPath} (${lines.length} lines, ${bytes} B, ${symbols.length} symbols)`;
  const body = symbols.map((s) => `L${s.line} [${s.kind}] ${s.label}`);
  const compactText =
    body.length > 0
      ? [header, ...body].join("\n")
      : `${header}\n(no major structural symbols found; read with workspace.readFile)`;

  return {
    path: relPath,
    ext,
    totalLines: lines.length,
    bytes,
    symbols,
    compactText,
  };
}
