import { execFile } from "node:child_process";
import { readFile, stat } from "node:fs/promises";
import path from "node:path";
import vm from "node:vm";
import { promisify } from "node:util";
import { resolveSafeWorkspacePath } from "./workspace-tools.js";

const execFileAsync = promisify(execFile);

export type StaticCheckIssueKind =
  | "js_syntax"
  | "missing_asset"
  | "unbound_control";

export interface StaticCheckIssue {
  kind: StaticCheckIssueKind;
  file: string;
  message: string;
}

export interface StaticCheckResult {
  checkedFiles: string[];
  issues: StaticCheckIssue[];
  durationMs: number;
}

function isRemoteOrSpecialUrl(raw: string): boolean {
  const s = raw.trim().toLowerCase();
  return (
    !s ||
    s.startsWith("http://") ||
    s.startsWith("https://") ||
    s.startsWith("//") ||
    s.startsWith("data:") ||
    s.startsWith("blob:") ||
    s.startsWith("mailto:") ||
    s.startsWith("#") ||
    s.startsWith("javascript:")
  );
}

function stripUrlQueryAndHash(raw: string): string {
  return raw.split(/[?#]/, 1)[0]!.trim();
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function stripJsComments(code: string): string {
  return code
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/(^|[^:\\])\/\/[^\n]*/g, "$1");
}

async function checkJsSyntax(
  absPath: string,
  relPath: string,
  code: string
): Promise<StaticCheckIssue | null> {
  // Fast in-process syntax check (~1ms, zero subprocess overhead)
  try {
    new vm.Script(code, { filename: relPath });
    return null;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    const looksLikeEsm =
      /Cannot use import statement outside a module|Unexpected token 'export'|await is only valid in async/i.test(
        msg
      );
    if (!looksLikeEsm) {
      const stackFirst =
        err instanceof Error && err.stack
          ? err.stack.split("\n").slice(0, 2).join(" ")
          : msg;
      return {
        kind: "js_syntax",
        file: relPath,
        message: `JS syntax error: ${stackFirst.slice(0, 220)}`,
      };
    }
  }

  // Fallback for ES modules (`import` / `export`): run `node --check`
  try {
    await execFileAsync(process.execPath, ["--check", absPath], {
      timeout: 2500,
      windowsHide: true,
    });
    return null;
  } catch (err) {
    const stderr =
      (err as { stderr?: string; message?: string }).stderr?.trim() ||
      (err instanceof Error ? err.message : String(err));
    const firstLines = stderr.split(/\r?\n/).slice(0, 3).join(" ");
    return {
      kind: "js_syntax",
      file: relPath,
      message: `JS module syntax error: ${firstLines.slice(0, 220)}`,
    };
  }
}

interface HtmlInteractiveControl {
  id: string;
  tag: string;
  hasInlineHandler: boolean;
}

function extractHtmlInfo(html: string): {
  localAssets: string[];
  inlineScripts: string[];
  interactiveControls: HtmlInteractiveControl[];
  scriptSrcs: string[];
} {
  const localAssets: string[] = [];
  const scriptSrcs: string[] = [];
  const inlineScripts: string[] = [];
  const interactiveControls: HtmlInteractiveControl[] = [];

  // <script ...>...</script>
  const scriptRe = /<script\b([^>]*)>([\s\S]*?)<\/script>/gi;
  let m: RegExpExecArray | null;
  while ((m = scriptRe.exec(html)) !== null) {
    const attrs = m[1] ?? "";
    const body = m[2] ?? "";
    const srcMatch = attrs.match(/\bsrc\s*=\s*["']([^"']+)["']/i);
    if (srcMatch && srcMatch[1]) {
      if (!isRemoteOrSpecialUrl(srcMatch[1])) {
        const clean = stripUrlQueryAndHash(srcMatch[1]);
        if (clean) {
          localAssets.push(clean);
          scriptSrcs.push(clean);
        }
      }
    } else if (
      body.trim() &&
      !/\btype\s*=\s*["'](?:application\/(?:ld\+)?json|importmap)["']/i.test(
        attrs
      )
    ) {
      inlineScripts.push(body);
    }
  }

  // <link rel="stylesheet" href="...">
  const linkRe = /<link\b([^>]*)>/gi;
  while ((m = linkRe.exec(html)) !== null) {
    const attrs = m[1] ?? "";
    if (!/\brel\s*=\s*["'][^"']*stylesheet[^"']*["']/i.test(attrs)) continue;
    const hrefMatch = attrs.match(/\bhref\s*=\s*["']([^"']+)["']/i);
    if (hrefMatch && hrefMatch[1] && !isRemoteOrSpecialUrl(hrefMatch[1])) {
      const clean = stripUrlQueryAndHash(hrefMatch[1]);
      if (clean) localAssets.push(clean);
    }
  }

  // Interactive controls with explicit id="..."
  const tagRe = /<(button|input|select|textarea|[a-z0-9-]+)\b([^>]*?)>/gi;
  while ((m = tagRe.exec(html)) !== null) {
    const tag = (m[1] ?? "").toLowerCase();
    const attrs = m[2] ?? "";
    const idMatch = attrs.match(/\bid\s*=\s*["']([^"']+)["']/i);
    if (!idMatch || !idMatch[1]) continue;

    const isNativeControl =
      tag === "button" ||
      tag === "input" ||
      tag === "select" ||
      tag === "textarea";
    const isRoleControl =
      /\brole\s*=\s*["'](?:button|switch|slider|tab|checkbox|radio)["']/i.test(
        attrs
      );
    if (!isNativeControl && !isRoleControl) continue;

    // Skip hidden/disabled controls
    if (/\bdisabled\b/i.test(attrs)) continue;
    const hasInlineHandler = /\bon[a-z]+\s*=/i.test(attrs);
    interactiveControls.push({ id: idMatch[1], tag, hasInlineHandler });
  }

  return { localAssets, inlineScripts, interactiveControls, scriptSrcs };
}

function findUnboundInteractiveControls(
  controls: HtmlInteractiveControl[],
  combinedJsRaw: string,
  htmlRelPath: string
): StaticCheckIssue[] {
  const issues: StaticCheckIssue[] = [];
  const js = stripJsComments(combinedJsRaw);

  for (const ctrl of controls) {
    if (ctrl.hasInlineHandler) continue;
    const idEsc = escapeRegExp(ctrl.id);

    // Direct event listener via getElementById/querySelector without storing a variable
    const directBindRe = new RegExp(
      `(?:getElementById\\(\\s*['"]${idEsc}['"]\\s*\\)|querySelector\\(\\s*['"]#${idEsc}['"]\\s*\\))\\s*\\??\\.\\s*(?:addEventListener|on[a-z]+)\\b`
    );
    if (directBindRe.test(js)) continue;

    // Variable assigned from getElementById('id') or querySelector('#id') (must hold the element itself, not `.value`/`.checked`/etc.)
    const assignRe = new RegExp(
      `(?:const|let|var)\\s+([A-Za-z_$][\\w$]*)\\s*=\\s*document\\.(?:getElementById\\(\\s*['"]${idEsc}['"]\\s*\\)|querySelector\\(\\s*['"]#${idEsc}['"]\\s*\\))(?!\\s*\\??\\.)`
    );
    const assignMatch = js.match(assignRe);
    if (!assignMatch || !assignMatch[1]) continue;

    const varName = assignMatch[1];
    const vEsc = escapeRegExp(varName);

    // Value-reading form controls (`input`/`select`/`textarea`) read via `var.value` / `var.checked` on submit are valid
    if (
      (ctrl.tag === "input" || ctrl.tag === "select" || ctrl.tag === "textarea") &&
      new RegExp(`\\b${vEsc}\\s*\\??\\.\\s*(?:value|checked|files|selectedIndex|valueAsNumber)\\b`).test(js)
    ) {
      continue;
    }

    // Has standard event binding (`var.addEventListener(` or `var.onclick =`)?
    const boundRe = new RegExp(
      `\\b${vEsc}\\s*\\??\\.\\s*(?:addEventListener\\s*\\(|on(?:click|change|input|submit|pointerdown|pointerup|pointermove|mousedown|mouseup|keydown|keyup|touchstart|focus|blur)\\s*=)`
    );
    if (boundRe.test(js)) continue;

    // Passed into a helper function (e.g. `wireToggle(swFollow)`) or collected into an array (`[swA, swB]`)?
    const passedAsArgRe = new RegExp(
      `(?:\\(|,)\\s*${vEsc}\\s*(?:,|\\))|\\[[^\\]]*\\b${vEsc}\\b[^\\]]*\\]`
    );
    if (passedAsArgRe.test(js)) continue;

    // Ignore read-only <input type="range"> only? No, sliders MUST bind input/change!
    // Exclude `.focus()` / `.blur()` only edge cases? Wait, those aren't event handlers.
    // Flag cleanly as unbound interactive control:
    issues.push({
      kind: "unbound_control",
      file: htmlRelPath,
      message: `Unbound interactive control #${ctrl.id} (<${ctrl.tag}>): "${varName}" is queried in JS but has no addEventListener / on* event handler.`,
    });
  }

  return issues;
}

/**
 * Zero-Token Local Static Self-Check.
 *
 * Runs strictly in local Node.js (~5–20ms, 0 LLM tokens) after workspace file writes:
 * 1. JS syntax validation (`vm.Script`, fallback `node --check` for ESM)
 * 2. HTML local asset existence (`<script src>`, `<link rel="stylesheet" href>`)
 * 3. Interactive DOM event-binding check (catches queried `#id` buttons/inputs/sliders with no handler)
 */
export async function runStaticSelfCheck(
  workspaceRoot: string,
  writtenRelPaths: string[]
): Promise<StaticCheckResult> {
  const started = Date.now();
  const checkedFiles: string[] = [];
  const issues: StaticCheckIssue[] = [];
  const seenIssueKeys = new Set<string>();
  const addIssue = (issue: StaticCheckIssue) => {
    const k = `${issue.kind}|${issue.file}|${issue.message}`;
    if (seenIssueKeys.has(k)) return;
    seenIssueKeys.add(k);
    issues.push(issue);
  };

  const uniquePaths = Array.from(
    new Set(writtenRelPaths.map((p) => p.replace(/\\/g, "/").trim()).filter(Boolean))
  );
  const htmlPathsToCheck = new Set<string>();
  const jsPathsToCheck = new Set<string>();

  for (const rel of uniquePaths) {
    if (/\.html?$/i.test(rel)) {
      htmlPathsToCheck.add(rel);
    } else if (/\.(?:m|c)?js$/i.test(rel)) {
      jsPathsToCheck.add(rel);
      // Pair modified JS file with sibling index.html when present so unbound-control checks run too
      const dir = path.posix.dirname(rel);
      const siblingHtml = dir === "." ? "index.html" : `${dir}/index.html`;
      try {
        const { safeAbsolute } = resolveSafeWorkspacePath(
          workspaceRoot,
          siblingHtml
        );
        const st = await stat(safeAbsolute);
        if (st.isFile()) htmlPathsToCheck.add(siblingHtml);
      } catch {
        // No sibling index.html; syntax check still runs
      }
    }
  }

  // 1. Check JS files directly
  for (const rel of jsPathsToCheck) {
    try {
      const { safeAbsolute, normalizedRelative } = resolveSafeWorkspacePath(
        workspaceRoot,
        rel
      );
      const code = await readFile(safeAbsolute, "utf8");
      checkedFiles.push(normalizedRelative);
      const err = await checkJsSyntax(safeAbsolute, normalizedRelative, code);
      if (err) addIssue(err);
    } catch {
      // Missing or unsafe path handled elsewhere
    }
  }

  // 2. Check HTML files + referenced local assets + inline scripts + interactive bindings
  for (const rel of htmlPathsToCheck) {
    let html = "";
    let safeHtmlAbs = "";
    let normHtml = rel;
    try {
      const resolved = resolveSafeWorkspacePath(workspaceRoot, rel);
      safeHtmlAbs = resolved.safeAbsolute;
      normHtml = resolved.normalizedRelative;
      html = await readFile(safeHtmlAbs, "utf8");
      checkedFiles.push(normHtml);
    } catch {
      continue;
    }

    const htmlDir = path.dirname(safeHtmlAbs);
    const info = extractHtmlInfo(html);

    // 2a. Asset existence check
    for (const ref of info.localAssets) {
      const candidateAbs = path.resolve(htmlDir, ref);
      const relFromWs = path
        .relative(path.resolve(workspaceRoot), candidateAbs)
        .replace(/\\/g, "/");
      if (relFromWs.startsWith("..") || path.isAbsolute(relFromWs)) {
        addIssue({
          kind: "missing_asset",
          file: normHtml,
          message: `Referenced asset "${ref}" escapes workspace root.`,
        });
        continue;
      }
      try {
        const st = await stat(candidateAbs);
        if (!st.isFile()) throw new Error("Not a file");
      } catch {
        addIssue({
          kind: "missing_asset",
          file: normHtml,
          message: `Referenced local file "${ref}" does not exist yet (workspace/${relFromWs}).`,
        });
      }
    }

    // 2b. Inline script syntax check + collect JS text for DOM binding audit
    const jsChunks: string[] = [...info.inlineScripts];
    for (let i = 0; i < info.inlineScripts.length; i++) {
      const inlineCode = info.inlineScripts[i]!;
      const err = await checkJsSyntax(
        safeHtmlAbs,
        `${normHtml}#inline-script-${i + 1}`,
        inlineCode
      );
      if (err) addIssue(err);
    }

    for (const ref of info.scriptSrcs) {
      const candidateAbs = path.resolve(htmlDir, ref);
      const relFromWs = path
        .relative(path.resolve(workspaceRoot), candidateAbs)
        .replace(/\\/g, "/");
      if (relFromWs.startsWith("..") || path.isAbsolute(relFromWs)) continue;
      try {
        const code = await readFile(candidateAbs, "utf8");
        jsChunks.push(code);
        if (!jsPathsToCheck.has(relFromWs) && /\.(?:m|c)?js$/i.test(ref)) {
          checkedFiles.push(relFromWs);
          const err = await checkJsSyntax(candidateAbs, relFromWs, code);
          if (err) addIssue(err);
        }
      } catch {
        // Already reported in missing_asset
      }
    }

    // 2c. Interactive control binding audit (only when JS exists so we don't duplicate missing_asset noise)
    if (jsChunks.length > 0 && info.interactiveControls.length > 0) {
      const unbound = findUnboundInteractiveControls(
        info.interactiveControls,
        jsChunks.join("\n"),
        normHtml
      );
      for (const issue of unbound) addIssue(issue);
    }
  }

  return {
    checkedFiles: Array.from(new Set(checkedFiles)),
    issues,
    durationMs: Date.now() - started,
  };
}

export function formatStaticCheckFeedback(issues: StaticCheckIssue[]): string {
  return [
    "[STATIC_CHECK] Local zero-token verification detected issue(s):",
    ...issues.slice(0, 8).map((i) => `- (${i.file}) ${i.message}`),
    "Fix only the listed issue(s) cleanly (create missing referenced files, fix syntax errors, or wire missing event handlers), then finish.",
  ].join("\n");
}
