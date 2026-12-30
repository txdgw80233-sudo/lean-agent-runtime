/**
 * Deterministic JSON serialization & lightweight token estimation.
 *
 * Byte-exact prefix stability is mandatory for DeepSeek's 64-token Disk KV Cache
 * and Anthropic's byte-exact Prompt Caching breakpoints.
 */

export function sortValueKeys(value: unknown): unknown {
  if (value === null || typeof value !== "object") {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map(sortValueKeys);
  }
  const record = value as Record<string, unknown>;
  const sorted: Record<string, unknown> = {};
  for (const key of Object.keys(record).sort()) {
    const v = record[key];
    if (v !== undefined) {
      sorted[key] = sortValueKeys(v);
    }
  }
  return sorted;
}

export function stableStringify(value: unknown, pretty = false): string {
  return JSON.stringify(sortValueKeys(value), null, pretty ? 2 : undefined);
}

/**
 * Fast, dependency-free token estimator calibrated for mixed Chinese + JSON/Code payloads.
 * - CJK ideographs & full-width punctuation: ~0.85 tokens/char on modern BPE (DeepSeek / Claude)
 * - ASCII / JSON / code: ~1 token per 3.6 chars
 */
export function estimateTokens(text: string): number {
  if (!text) return 0;
  let cjkCount = 0;
  let asciiCount = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code >= 0x2e80 && code <= 0xfffd) {
      cjkCount++;
    } else {
      asciiCount++;
    }
  }
  return Math.ceil(cjkCount * 0.85 + asciiCount / 3.6);
}
