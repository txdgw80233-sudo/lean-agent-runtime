/**
 * Zero-JSON-escaping streaming file tag protocol:
 *
 *   <lean_file path="dir/index.html" summary="Optional short note">
 *   <!DOCTYPE html>
 *   ...raw unescaped source code...
 *   </lean_file>
 *
 * Why this beats `call_tools({ args: { content: "..." } })` for large HTML/CSS/JS/Python files:
 * 1. Eliminates JSON escaping (`\"`, `\n`, `\t`, `\\`), saving ~15%-22% of the most expensive output tokens.
 * 2. Avoids malformed truncated JSON tool-call failures on huge files.
 * 3. Allows replacing written source bodies in conversation history with a 1-line stub immediately,
 *    keeping follow-up turns tiny while preserving full files on disk.
 */

export interface LeanFileBlock {
  path: string;
  summary?: string;
  content: string;
  rawBlockLength: number;
}

const LEAN_FILE_REGEX =
  /<lean_file\s+([^>]*?)>([\s\S]*?)<\/lean_file>/gi;

function parseAttributes(attrString: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  const attrRe = /([a-zA-Z_][\w-]*)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/g;
  let m: RegExpExecArray | null;
  while ((m = attrRe.exec(attrString)) !== null) {
    const key = m[1]!.toLowerCase();
    attrs[key] = m[2] ?? m[3] ?? m[4] ?? "";
  }
  return attrs;
}

/**
 * Extracts all complete `<lean_file path="...">...</lean_file>` blocks from model text output
 * and returns a clean summary-stubbed version of the text for lean history storage.
 */
export function extractLeanFileBlocks(text: string): {
  blocks: LeanFileBlock[];
  cleanedText: string;
} {
  if (!text || !text.includes("<lean_file")) {
    return { blocks: [], cleanedText: text };
  }

  const blocks: LeanFileBlock[] = [];
  const cleanedText = text
    .replace(LEAN_FILE_REGEX, (fullMatch, rawAttrs: string, rawBody: string) => {
      const attrs = parseAttributes(rawAttrs);
      const filePath = (attrs.path ?? "").trim();
      if (!filePath) return fullMatch;

      // Strip single leading/trailing newline added by pretty tag formatting, preserving exact file body
      let content = rawBody;
      if (content.startsWith("\r\n")) content = content.slice(2);
      else if (content.startsWith("\n")) content = content.slice(1);
      if (content.endsWith("\r\n")) content = content.slice(0, -2);
      else if (content.endsWith("\n")) content = content.slice(0, -1);

      const bytes = Buffer.byteLength(content, "utf8");
      blocks.push({
        path: filePath,
        summary: attrs.summary?.trim() || undefined,
        content,
        rawBlockLength: fullMatch.length,
      });

      return `[Saved ${filePath} (${bytes} B) via <lean_file>]`;
    })
    .trim();

  return { blocks, cleanedText };
}
