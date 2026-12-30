import type {
  BusinessToolDefinition,
  BusinessToolRegistry,
} from "./registry.js";

/**
 * High-frequency stopwords (Chinese single chars / generic verbs + English function words)
 * filtered out during Turn-0 BM25 matching to prevent irrelevant business tool leaks
 * (e.g. "创建一个HTML...鹈鹕" must NOT match `payment.queryGatewayStatus`).
 */
const STOP_TOKENS = new Set<string>([
  // Chinese function words / generic request verbs
  "的", "了", "在", "是", "我", "你", "他", "她", "它", "们", "这", "那", "有",
  "和", "与", "或", "及", "把", "被", "让", "给", "对", "为", "以", "到", "从",
  "个", "一", "二", "三", "中", "上", "下", "里", "面", "后", "前", "之", "也",
  "就", "都", "要", "能", "会", "可", "请", "帮", "用", "做", "写", "画", "创",
  "建", "生", "成", "内", "容", "如", "果", "可", "想", "看", "查", "一", "下",
  "一下", "一个", "内容", "创建", "生成", "可以", "帮我", "使用", "如何", "怎么",
  "什么", "这个", "那个", "需要", "进行", "通过", "以及", "并且", "然后", "或者",
  // English stopwords / generic verbs
  "the", "and", "for", "with", "that", "this", "from", "into", "your", "are",
  "can", "will", "how", "what", "when", "where", "create", "make", "build",
  "write", "draw", "code", "file", "app", "web", "page", "use", "using", "new",
  "add", "run", "get", "set", "all", "one", "two", "its", "not", "but", "you",
]);

/**
 * Bilingual (Chinese bigram/filtered-unigram + English identifier split) tokenizer
 * for <1ms Turn-0 local BM25 tool routing with zero network or embedding latency.
 */
function tokenizeBilingual(text: string): string[] {
  const tokens: string[] = [];
  const lower = text
    // Split camelCase: listFailedOrders -> list Failed Orders
    .replace(/([a-z])([A-Z])/g, "$1 $2")
    .toLowerCase();

  // 1. Extract ASCII alphanumeric words
  const asciiMatches = lower.match(/[a-z0-9]+/g);
  if (asciiMatches) {
    for (const w of asciiMatches) {
      if (w.length >= 2 && !STOP_TOKENS.has(w)) {
        tokens.push(w);
      }
    }
  }

  // 2. Extract contiguous CJK sequences: prioritize bigrams (much higher precision than single chars!)
  const cjkRuns = lower.match(/[\u4e00-\u9fff]+/g);
  if (cjkRuns) {
    for (const run of cjkRuns) {
      if (run.length === 1) {
        if (!STOP_TOKENS.has(run)) tokens.push(run);
        continue;
      }
      for (let i = 0; i < run.length; i++) {
        const ch = run[i]!;
        if (i + 1 < run.length) {
          const bg = run.slice(i, i + 2);
          if (!STOP_TOKENS.has(bg)) tokens.push(bg);
        }
        // Only emit single chars if they are NOT common stopwords
        if (!STOP_TOKENS.has(ch) && run.length <= 4) {
          tokens.push(ch);
        }
      }
    }
  }

  return tokens;
}

interface IndexedDoc {
  tool: BusinessToolDefinition;
  termFreq: Map<string, number>;
  length: number;
}

const PINNED_WORKSPACE_TOOLS = [
  "workspace.writeFile",
  "workspace.multiEdit",
  "workspace.outline",
  "workspace.readFile",
  "workspace.listFiles",
] as const;

export class LocalToolRouter {
  private readonly registry: BusinessToolRegistry;

  constructor(registry: BusinessToolRegistry) {
    this.registry = registry;
  }

  /**
   * Ranks registered business tools against a user query or discovery keyword
   * using BM25 (k1 = 1.5, b = 0.75) with minimum relevance thresholding.
   */
  search(
    query: string,
    topK = 6,
    minScore = 1.0
  ): BusinessToolDefinition[] {
    const allTools = this.registry.listAll();
    if (allTools.length === 0) return [];
    if (!query.trim()) return allTools.slice(0, topK);

    const queryTerms = tokenizeBilingual(query);
    if (queryTerms.length === 0) return [];

    const docs: IndexedDoc[] = [];
    const docFreq = new Map<string, number>();
    let totalLen = 0;

    for (const tool of allTools) {
      const corpus = [
        tool.id,
        tool.id,
        ...(tool.tags ?? []),
        ...(tool.tags ?? []),
        tool.summary,
      ].join(" ");
      const terms = tokenizeBilingual(corpus);
      const tf = new Map<string, number>();
      for (const t of terms) {
        tf.set(t, (tf.get(t) ?? 0) + 1);
      }
      for (const uniqueTerm of tf.keys()) {
        docFreq.set(uniqueTerm, (docFreq.get(uniqueTerm) ?? 0) + 1);
      }
      docs.push({ tool, termFreq: tf, length: terms.length });
      totalLen += terms.length;
    }

    const avgLen = totalLen / docs.length || 1;
    const N = docs.length;
    const k1 = 1.5;
    const b = 0.75;

    const scored = docs.map((doc) => {
      let score = 0;
      for (const qTerm of queryTerms) {
        const tf = doc.termFreq.get(qTerm) ?? 0;
        if (tf === 0) continue;
        const df = docFreq.get(qTerm) ?? 0;
        const idf = Math.log(1 + (N - df + 0.5) / (df + 0.5));
        const normTf =
          (tf * (k1 + 1)) / (tf + k1 * (1 - b + b * (doc.length / avgLen)));
        score += idf * normTf;
      }
      return { tool: doc.tool, score };
    });

    return scored
      .filter((x) => x.score >= minScore)
      .sort((a, b) => b.score - a.score)
      .slice(0, topK)
      .map((x) => x.tool);
  }

  /**
   * Formats ultra-compact matched tools + pinned core workspace tools for Turn-0 tail injection.
   * Strict stopword filtering + minScore=1.2 keeps irrelevant enterprise APIs out of coding prompts!
   */
  buildTurnZeroHint(userQuery: string, topK = 6): {
    matchedIds: string[];
    hintBlock: string;
  } {
    const total = this.registry.listAll().length;
    const matched = this.search(userQuery, topK, 1.2);
    const matchedIdSet = new Set(matched.map((t) => t.id));

    for (const coreId of PINNED_WORKSPACE_TOOLS) {
      if (matchedIdSet.has(coreId)) continue;
      const coreTool = this.registry.get(coreId);
      if (coreTool) {
        matched.push(coreTool);
        matchedIdSet.add(coreId);
      }
    }

    // Ultra-terse 1-line signatures (trim verbose trailing summaries to keep Turn-0 overhead <220 tok)
    const lines = matched.map((t) => this.registry.formatCompactSignature(t));
    const unselected = Math.max(0, total - matched.length);
    if (unselected > 0) {
      lines.push(
        `// +${unselected} more tools; call discover_tools({ query }) if needed.`
      );
    }
    return {
      matchedIds: matched.map((t) => t.id),
      hintBlock: lines.join("\n"),
    };
  }
}
