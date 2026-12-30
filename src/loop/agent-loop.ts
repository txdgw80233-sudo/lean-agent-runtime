import type { LlmDriver } from "../drivers/types.js";
import {
  addBreakdowns,
  calculateUsageCost,
  createEmptyBreakdown,
  type ModelRateCard,
  type PricingOptions,
  resolveModelRateCard,
  type TokenAndCostBreakdown,
} from "../ir/pricing.js";
import {
  commitActiveTurn,
  DEFAULT_WATERMARK_CONFIG,
  enforceWindowOnProjected,
  maybeFoldWatermark,
  projectToLlmMessages,
  type WatermarkConfig,
} from "../ir/projection.js";
import { estimateTokens, stableStringify } from "../ir/stable-json.js";
import {
  type AgentMessage,
  type CanonicalToolCall,
  computeEquivalentCostUnits,
  type EffortLevel,
  type RuntimeEvent,
  type TurnUsageMetrics,
} from "../ir/types.js";
import { QuickJSSandboxRunner } from "../sandbox/quickjs-runner.js";
import {
  type HandleQueryOptions,
  HandleStore,
} from "../shaper/handle-store.js";
import {
  FROZEN_META_TOOLS,
  FROZEN_SYSTEM_PROMPT,
} from "../tools/meta-tools.js";
import { extractLeanFileBlocks } from "../tools/lean-file-stream.js";
import {
  formatStaticCheckFeedback,
  runStaticSelfCheck,
} from "../tools/static-check.js";
import {
  formatVisualCheckFeedback,
  resolveHtmlTargetsForVisualCheck,
  runVisualSelfCheck,
} from "../tools/visual-check.js";
import {
  type BusinessToolRegistry,
  SideEffectApprovalRequiredError,
} from "../tools/registry.js";
import { LocalToolRouter } from "../tools/router.js";

export interface LeanAgentSessionConfig {
  driver: LlmDriver;
  registry: BusinessToolRegistry;
  /** Custom domain instructions appended once to the static frozen system prompt at session creation */
  staticDomainPrompt?: string;
  /** Number of compact TS tool signatures pre-injected at Turn 0 (default 6) */
  turnZeroTopK?: number;
  /** Max inline tokens per tool observation before HandleStore offloading (default 1100) */
  maxInlineObservationTokens?: number;
  /** Max tool steps within a single user request (default 10) */
  maxStepsPerTurn?: number;
  /** Effort used on final result synthesis step after successful tool execution (default "off") */
  synthesisEffort?: EffortLevel;
  /**
   * Step-0 thinking policy (saves massive latency & output tokens on creative/single-file tasks):
   * - "turbo":    effort="off" (no CoT -> fastest & cheapest, ~1/6 of pi on SVG/webpages)
   * - "balanced": effort="low" (default; concise thinking cap, escalates to "high" on errors)
   * - "deep":     effort="high" (full max_tokens for hard debugging/architecture)
   */
  thinkingMode?: "turbo" | "balanced" | "deep";
  /**
   * Automatically finish the turn immediately after a pure successful file write
   * (`workspace.writeFile`/`writeFiles`/`editFile`/`multiEdit` or `<lean_file>`),
   * eliminating the wasteful post-write LLM summary round-trip (~33k repeated input tokens!).
   */
  writeAndStop?: boolean;
  /** Optional workspace root directory enabling zero-token local static self-checks on written HTML/JS files */
  workspaceRoot?: string;
  /** Enable zero-token local static self-check (JS syntax, missing assets, unbound controls) before writeAndStop (default true when workspaceRoot is set) */
  staticSelfCheck?: boolean;
  /** Optional capped headless visual self-check using local Chrome/Edge CDP (default false) */
  visualSelfCheck?: boolean;
  /** Max visual self-check fix rounds per turn (default 1, hard-capped at 2) */
  visualCheckMaxRounds?: number;
  /** Directory where captured JPEG thumbnails are saved for Web UI preview */
  visualCheckOutputDir?: string;
  /** Intercept `critical` side-effect tools for human confirmation (default true) */
  interceptCriticalSideEffects?: boolean;
  /** Enable real-time token streaming from upstream LLM drivers (default false unless subscribed) */
  streamTokens?: boolean;
  /** Selected context window size in tokens (default: 200,000 for Anthropic, 131,072 for DeepSeek/others) */
  contextWindowTokens?: number;
  /** Pricing options (off-peak discount toggle, exchange rate, or custom unit rate override) */
  pricing?: PricingOptions;
  /** Maximum subagent recursion depth (default 1; subagents run with 0 to prevent fork bombs) */
  maxSubagentDepth?: number;
  /** Optional factory for spawning isolated drivers per parallel subagent (defaults to reusing `driver`) */
  subagentDriverFactory?: (subagentId: string, role: string) => LlmDriver;
  watermark?: Partial<WatermarkConfig>;
  onEvent?: (event: RuntimeEvent) => void;
}

export interface ContextOccupancySnapshot {
  /** Selected maximum context window capacity in tokens */
  contextWindowTokens: number;
  /** Current active context occupancy in tokens (what sits in the live window right now) */
  currentTokens: number;
  /** Occupancy percentage (0 - 100) */
  occupancyPercent: number;
  /** Remaining available tokens in the selected window */
  remainingTokens: number;
  /** Peak single-call input tokens observed during this session (includes transient in-loop CoT before tail strip) */
  peakTokens: number;
  peakPercent: number;
  /** Active economic observation-folding watermark (auto-scales with selected context window) */
  autoFoldWatermarkTokens: number;
  /** Number of old messages trimmed due to tight window cap (if any) */
  windowTrimmedMessages: number;
  /** Segment-by-segment breakdown of currentTokens */
  segments: {
    frozenPrefixTokens: number;
    userAndHintsTokens: number;
    assistantTokens: number;
    toolObservationTokens: number;
  };
}

export interface TaskBillingRecord {
  taskIndex: number;
  promptPreview: string;
  model: string;
  steps: number;
  rpcCalls: number;
  offContextBytes: number;
  latencyMs: number;
  timestamp: number;
  /** Number of subagents spawned during this task */
  subagentCount?: number;
  /** Total scratchpad tokens discarded upon subagent completion (kept off parent context) */
  subagentScratchpadDiscardedTokens?: number;
  /** Wall-clock latency saved via parallel subagent execution */
  parallelSavedMs?: number;
  rateCard: ModelRateCard;
  lean: TokenAndCostBreakdown;
  traditionalBaseline: {
    estimatedSteps: number;
    totalTokens: number;
    costCny: number;
    costUsd: number;
  };
  savedTokens: number;
  savedCostCny: number;
  savedCostUsd: number;
  savedCostPercent: number;
}

export interface SessionBillingSummary {
  activeRateCard: ModelRateCard;
  taskCount: number;
  latestTask: TaskBillingRecord | null;
  tasks: readonly TaskBillingRecord[];
  sessionTotal: TokenAndCostBreakdown;
  traditionalSessionTotal: {
    totalTokens: number;
    costCny: number;
    costUsd: number;
  };
  totalSavedTokens: number;
  totalSavedCostCny: number;
  totalSavedCostUsd: number;
  totalSavedCostPercent: number;
}

export interface PendingCriticalAction {
  toolId: string;
  args: unknown;
}

export interface RunTurnResult {
  answer: string;
  steps: number;
  turnUsage: TurnUsageMetrics;
  taskBilling: TaskBillingRecord;
  pendingApproval?: PendingCriticalAction;
}

export interface SessionSnapshot {
  version: 1;
  history: AgentMessage[];
  msgSeq: number;
  totalStrippedThinkingTokens: number;
  totalSandboxOffContextBytes: number;
  totalSubagentCount: number;
  totalSubagentScratchpadDiscardedTokens: number;
  totalParallelSavedMs: number;
  stepUsages: TurnUsageMetrics[];
  taskBillings: TaskBillingRecord[];
  approvedCriticalTools: string[];
  lastResolvedModelId: string;
  peakPromptTokens: number;
  contextWindowTokens: number;
}

export interface SessionMetricsSummary {
  llmCalls: number;
  totalInputTokens: number;
  cachedInputTokens: number;
  cacheWriteInputTokens: number;
  cacheHitRatePercent: number;
  visibleOutputTokens: number;
  reasoningOutputTokens: number;
  strippedTailThinkingTokens: number;
  sandboxIntermediateBytesKeptOffContext: number;
  subagentCount: number;
  subagentScratchpadDiscardedTokens: number;
  parallelSavedMs: number;
  equivalentCostUnits: number;
}

/**
 * Core LeanAgentSession Runtime.
 *
 * Unifies:
 * 1. Immutable `system` + 4 `FROZEN_META_TOOLS` prefix (90%-95% KV cache hit rate)
 * 2. Turn-0 `<1ms` local BM25 compact TS signature tail injection
 * 3. `QuickJSSandboxRunner` programmatic multi-tool orchestration (`exec_script`)
 * 4. `HandleStore` zero-loss pointer offloading (`$h_1`)
 * 5. Adaptive per-step Thinking Effort (`high` on planning/errors -> `off`/`low` on synthesis)
 * 6. Tail-Boundary CoT Commit Stripping + Stepwise Watermark Observation Masking
 */
export class LeanAgentSession {
  private readonly driver: LlmDriver;
  private readonly registry: BusinessToolRegistry;
  private readonly router: LocalToolRouter;
  private readonly handles: HandleStore;
  private readonly sandbox: QuickJSSandboxRunner;
  private readonly frozenSystemPrompt: string;
  private readonly turnZeroTopK: number;
  private readonly maxStepsPerTurn: number;
  private readonly synthesisEffort: EffortLevel;
  private thinkingMode: "turbo" | "balanced" | "deep";
  private writeAndStop: boolean;
  private readonly workspaceRoot?: string;
  private readonly staticSelfCheck: boolean;
  private visualSelfCheck: boolean;
  private visualCheckMaxRounds: number;
  private readonly visualCheckOutputDir?: string;
  private readonly interceptCritical: boolean;
  private readonly streamTokens: boolean;
  private contextWindowTokens: number;
  private readonly frozenPrefixTokenCount: number;
  private readonly explicitWatermarkOverride?: number;
  private readonly maxSubagentDepth: number;
  private readonly subagentDriverFactory?: (
    subagentId: string,
    role: string
  ) => LlmDriver;
  private pricingOpts: PricingOptions;
  private watermarkCfg: WatermarkConfig;
  private readonly onEvent?: (event: RuntimeEvent) => void;
  private readonly listeners = new Set<(event: RuntimeEvent) => void>();

  /** Append-only audit history (never loses raw shaped content or audit metadata) */
  private readonly history: AgentMessage[] = [];
  /** Append-only runtime telemetry ledger */
  private readonly eventLedger: RuntimeEvent[] = [];
  private readonly approvedCriticalTools = new Set<string>();

  private msgSeq = 0;
  private totalStrippedThinkingTokens = 0;
  private totalSandboxOffContextBytes = 0;
  private totalSubagentCount = 0;
  private totalSubagentScratchpadDiscardedTokens = 0;
  private totalParallelSavedMs = 0;
  private readonly stepUsages: TurnUsageMetrics[] = [];
  private readonly taskBillings: TaskBillingRecord[] = [];
  private lastResolvedModelId: string;
  private peakPromptTokens = 0;
  private lastWindowTrimmedCount = 0;

  constructor(cfg: LeanAgentSessionConfig) {
    this.driver = cfg.driver;
    this.registry = cfg.registry;
    this.router = new LocalToolRouter(cfg.registry);
    this.handles = new HandleStore({
      maxInlineTokens: cfg.maxInlineObservationTokens ?? 1_100,
    });
    this.sandbox = new QuickJSSandboxRunner(this.registry, this.handles);
    this.frozenSystemPrompt = cfg.staticDomainPrompt
      ? `${FROZEN_SYSTEM_PROMPT}\n\n${cfg.staticDomainPrompt.trim()}`
      : FROZEN_SYSTEM_PROMPT;
    this.frozenPrefixTokenCount =
      estimateTokens(this.frozenSystemPrompt) +
      estimateTokens(stableStringify(FROZEN_META_TOOLS));
    this.turnZeroTopK = cfg.turnZeroTopK ?? 6;
    this.maxStepsPerTurn = cfg.maxStepsPerTurn ?? 10;
    this.synthesisEffort = cfg.synthesisEffort ?? "off";
    this.thinkingMode = cfg.thinkingMode ?? "balanced";
    this.writeAndStop = cfg.writeAndStop ?? true;
    this.workspaceRoot = cfg.workspaceRoot;
    this.staticSelfCheck = cfg.staticSelfCheck ?? Boolean(cfg.workspaceRoot);
    this.visualSelfCheck = cfg.visualSelfCheck ?? false;
    this.visualCheckMaxRounds = Math.min(
      2,
      Math.max(1, cfg.visualCheckMaxRounds ?? 1)
    );
    this.visualCheckOutputDir = cfg.visualCheckOutputDir;
    this.interceptCritical = cfg.interceptCriticalSideEffects ?? true;
    this.streamTokens = cfg.streamTokens ?? false;
    this.pricingOpts = cfg.pricing ?? {};
    this.maxSubagentDepth = cfg.maxSubagentDepth ?? 1;
    this.subagentDriverFactory = cfg.subagentDriverFactory;
    this.lastResolvedModelId =
      cfg.driver.name.split("/").slice(1).join("/") || cfg.driver.name;
    const defaultWin =
      cfg.driver.vendor === "anthropic" ? 200_000 : 131_072;
    this.contextWindowTokens = Math.max(
      4_096,
      cfg.contextWindowTokens ?? defaultWin
    );
    this.explicitWatermarkOverride =
      cfg.watermark?.staleObservationWatermarkTokens;
    this.watermarkCfg = {
      ...DEFAULT_WATERMARK_CONFIG,
      ...cfg.watermark,
      staleObservationWatermarkTokens:
        this.explicitWatermarkOverride ??
        this.computeScaledWatermark(this.contextWindowTokens),
    };
    this.peakPromptTokens = this.frozenPrefixTokenCount;
    this.onEvent = cfg.onEvent;
  }

  getHistory(): readonly AgentMessage[] {
    return this.history;
  }

  getEvents(): readonly RuntimeEvent[] {
    return this.eventLedger;
  }

  getHandleStore(): HandleStore {
    return this.handles;
  }

  private computeScaledWatermark(windowTokens: number): number {
    // Scale observation-folding watermark to ~28% of selected window, capped at 24k (min 2,400)
    return Math.max(2_400, Math.min(24_000, Math.floor(windowTokens * 0.28)));
  }

  /**
   * Dynamically updates the active context window capacity (e.g. 16K / 32K / 64K / 128K / 200K / 1M),
   * rescales the observation-folding watermark, and folds stale tool outputs immediately if needed.
   */
  setContextWindowTokens(windowTokens: number): ContextOccupancySnapshot {
    this.contextWindowTokens = Math.max(4_096, Math.round(windowTokens));
    if (this.explicitWatermarkOverride === undefined) {
      this.watermarkCfg = {
        ...this.watermarkCfg,
        staleObservationWatermarkTokens: this.computeScaledWatermark(
          this.contextWindowTokens
        ),
      };
    }
    const foldStats = maybeFoldWatermark(this.history, this.watermarkCfg);
    if (foldStats.foldedCount > 0) {
      this.emit({
        type: "watermark_folded",
        foldedCount: foldStats.foldedCount,
        savedTokens: foldStats.savedTokens,
      });
    }
    return this.getContextOccupancy();
  }

  getContextOccupancy(): ContextOccupancySnapshot {
    const rawProjected = projectToLlmMessages(this.history);
    const reservedOutputBudget = Math.min(
      4_096,
      Math.floor(this.contextWindowTokens * 0.15)
    );
    const maxPromptBudget = Math.max(
      2_048,
      this.contextWindowTokens - reservedOutputBudget
    );
    const enforced = enforceWindowOnProjected(
      rawProjected,
      this.frozenPrefixTokenCount,
      maxPromptBudget
    );

    let userAndHintsTokens = 0;
    let assistantTokens = 0;
    let toolObservationTokens = 0;

    for (const m of enforced.messages) {
      if (m.role === "user") {
        userAndHintsTokens += estimateTokens(m.content) + 4;
      } else if (m.role === "tool") {
        toolObservationTokens += estimateTokens(m.content) + 4;
      } else if (m.role === "assistant") {
        const tcTok =
          m.toolCalls.length > 0
            ? estimateTokens(stableStringify(m.toolCalls))
            : 0;
        const thTok =
          m.thinking?.vendor === "deepseek"
            ? estimateTokens(m.thinking.reasoningContent)
            : m.thinking?.vendor === "anthropic"
              ? estimateTokens(m.thinking.thinking)
              : 0;
        assistantTokens += estimateTokens(m.text) + tcTok + thTok + 6;
      }
    }

    const currentTokens =
      this.frozenPrefixTokenCount +
      userAndHintsTokens +
      assistantTokens +
      toolObservationTokens;

    const peak = Math.max(this.peakPromptTokens, currentTokens);
    const pct = (val: number) =>
      Math.round((val / this.contextWindowTokens) * 10_000) / 100;

    return {
      contextWindowTokens: this.contextWindowTokens,
      currentTokens,
      occupancyPercent: pct(currentTokens),
      remainingTokens: Math.max(0, this.contextWindowTokens - currentTokens),
      peakTokens: peak,
      peakPercent: pct(peak),
      autoFoldWatermarkTokens:
        this.watermarkCfg.staleObservationWatermarkTokens,
      windowTrimmedMessages: enforced.droppedMessages,
      segments: {
        frozenPrefixTokens: this.frozenPrefixTokenCount,
        userAndHintsTokens,
        assistantTokens,
        toolObservationTokens,
      },
    };
  }

  setPricingOptions(opts: PricingOptions): void {
    this.pricingOpts = opts;
  }

  setThinkingMode(mode: "turbo" | "balanced" | "deep"): void {
    this.thinkingMode = mode;
  }

  setWriteAndStop(enabled: boolean): void {
    this.writeAndStop = enabled;
  }

  setVisualSelfCheck(enabled: boolean, maxRounds?: number): void {
    this.visualSelfCheck = enabled;
    if (typeof maxRounds === "number" && !Number.isNaN(maxRounds)) {
      this.visualCheckMaxRounds = Math.min(2, Math.max(1, Math.round(maxRounds)));
    }
  }

  getActiveRateCard(modelOverride?: string): ModelRateCard {
    return resolveModelRateCard(
      modelOverride ?? this.lastResolvedModelId,
      this.driver.vendor,
      this.pricingOpts
    );
  }

  getBillingSummary(): SessionBillingSummary {
    let sessionTotal = createEmptyBreakdown();
    let tradTokens = 0;
    let tradCny = 0;
    let tradUsd = 0;

    for (const t of this.taskBillings) {
      sessionTotal = addBreakdowns(sessionTotal, t.lean);
      tradTokens += t.traditionalBaseline.totalTokens;
      tradCny += t.traditionalBaseline.costCny;
      tradUsd += t.traditionalBaseline.costUsd;
    }

    const savedCostCny = Math.max(0, tradCny - sessionTotal.costCny);
    const savedCostUsd = Math.max(0, tradUsd - sessionTotal.costUsd);
    const savedCostPercent =
      tradCny > 0 ? Math.round((savedCostCny / tradCny) * 1000) / 10 : 0;

    return {
      activeRateCard: this.getActiveRateCard(),
      taskCount: this.taskBillings.length,
      latestTask:
        this.taskBillings.length > 0
          ? this.taskBillings[this.taskBillings.length - 1]!
          : null,
      tasks: this.taskBillings,
      sessionTotal,
      traditionalSessionTotal: {
        totalTokens: tradTokens,
        costCny: tradCny,
        costUsd: tradUsd,
      },
      totalSavedTokens: Math.max(0, tradTokens - sessionTotal.totalTokens),
      totalSavedCostCny: savedCostCny,
      totalSavedCostUsd: savedCostUsd,
      totalSavedCostPercent: savedCostPercent,
    };
  }

  approveCriticalTool(toolId: string): void {
    const cleanId = toolId.startsWith("api.") ? toolId.slice(4) : toolId;
    this.approvedCriticalTools.add(cleanId);
  }

  subscribe(listener: (event: RuntimeEvent) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  getWireViewSnapshot() {
    return {
      driver: this.driver.name,
      frozenSystemPrompt: this.frozenSystemPrompt,
      frozenMetaTools: FROZEN_META_TOOLS,
      projectedMessages: projectToLlmMessages(this.history),
    };
  }

  /**
   * Exports a clean, JSON-serializable snapshot of the entire session (no API keys included).
   */
  exportSnapshot(): SessionSnapshot {
    return {
      version: 1,
      history: structuredClone(this.history),
      msgSeq: this.msgSeq,
      totalStrippedThinkingTokens: this.totalStrippedThinkingTokens,
      totalSandboxOffContextBytes: this.totalSandboxOffContextBytes,
      totalSubagentCount: this.totalSubagentCount,
      totalSubagentScratchpadDiscardedTokens:
        this.totalSubagentScratchpadDiscardedTokens,
      totalParallelSavedMs: this.totalParallelSavedMs,
      stepUsages: structuredClone(this.stepUsages),
      taskBillings: structuredClone(this.taskBillings),
      approvedCriticalTools: Array.from(this.approvedCriticalTools),
      lastResolvedModelId: this.lastResolvedModelId,
      peakPromptTokens: this.peakPromptTokens,
      contextWindowTokens: this.contextWindowTokens,
    };
  }

  /**
   * Restores a previously exported snapshot so conversations, per-task billing, and context meter
   * survive server restarts & browser refreshes identically.
   */
  restoreSnapshot(snap: SessionSnapshot): void {
    this.history.length = 0;
    this.history.push(...structuredClone(snap.history ?? []));
    this.msgSeq = Number(snap.msgSeq ?? this.history.length);
    this.totalStrippedThinkingTokens = Number(
      snap.totalStrippedThinkingTokens ?? 0
    );
    this.totalSandboxOffContextBytes = Number(
      snap.totalSandboxOffContextBytes ?? 0
    );
    this.totalSubagentCount = Number(snap.totalSubagentCount ?? 0);
    this.totalSubagentScratchpadDiscardedTokens = Number(
      snap.totalSubagentScratchpadDiscardedTokens ?? 0
    );
    this.totalParallelSavedMs = Number(snap.totalParallelSavedMs ?? 0);
    this.stepUsages.length = 0;
    this.stepUsages.push(...structuredClone(snap.stepUsages ?? []));
    this.taskBillings.length = 0;
    this.taskBillings.push(...structuredClone(snap.taskBillings ?? []));
    this.approvedCriticalTools.clear();
    for (const id of snap.approvedCriticalTools ?? []) {
      this.approvedCriticalTools.add(id);
    }
    if (snap.lastResolvedModelId) {
      this.lastResolvedModelId = snap.lastResolvedModelId;
    }
    this.peakPromptTokens = Math.max(
      this.frozenPrefixTokenCount,
      Number(snap.peakPromptTokens ?? 0)
    );
    if (snap.contextWindowTokens) {
      this.setContextWindowTokens(snap.contextWindowTokens);
    }
  }

  /**
   * Executes one full user request turn (including 0..N internal meta-tool steps).
   */
  async runTurn(
    userText: string,
    signal?: AbortSignal
  ): Promise<RunTurnResult> {
    // 1. Check economic watermark BEFORE starting new turn (clean cache re-anchor boundary)
    const foldStats = maybeFoldWatermark(this.history, this.watermarkCfg);
    if (foldStats.foldedCount > 0) {
      this.emit({
        type: "watermark_folded",
        foldedCount: foldStats.foldedCount,
        savedTokens: foldStats.savedTokens,
      });
    }

    // 2. Turn-0 <1ms local BM25 speculative tool signature matching
    const { matchedIds, hintBlock } = this.router.buildTurnZeroHint(
      userText,
      this.turnZeroTopK
    );
    this.emit({
      type: "turn_start",
      userText,
      preRoutedTools: matchedIds,
      injectedSignatures: hintBlock,
    });

    this.history.push({
      id: `msg_${++this.msgSeq}`,
      role: "user",
      text: userText,
      injectedToolSignatures: hintBlock || undefined,
      timestamp: Date.now(),
    });

    const aggUsage: TurnUsageMetrics = {
      inputTokens: 0,
      cachedInputTokens: 0,
      cacheWriteInputTokens: 0,
      outputTokens: 0,
      reasoningOutputTokens: 0,
      latencyMs: 0,
    };

    let lastStepHadError = false;
    let hadErrorInTurn = false;
    let lastStepExecutedDataTools = false;
    let hasWrittenArtifactThisTurn = false;
    let staticCheckRetries = 0;
    let visualCheckRounds = 0;
    let pendingApproval: PendingCriticalAction | undefined;
    let finalAnswer = "";
    let stepsRun = 0;
    const turnStartOffContextBytes = this.totalSandboxOffContextBytes;
    const turnStartSubagentCount = this.totalSubagentCount;
    const turnStartDiscardedTokens = this.totalSubagentScratchpadDiscardedTokens;
    const turnStartParallelSavedMs = this.totalParallelSavedMs;
    const turnStartEventIdx = this.eventLedger.length;
    const turnT0 = performance.now();

    try {
      for (let step = 0; step < this.maxStepsPerTurn; step++) {
        stepsRun++;
        const effort = this.decideStepEffort({
          step,
          lastStepHadError,
          lastStepExecutedDataTools,
          hasWrittenArtifactThisTurn,
          userText,
        });

        this.emit({ type: "llm_call_start", step, effort });
        const rawProjected = projectToLlmMessages(this.history);
        const reservedOut = Math.min(
          4_096,
          Math.floor(this.contextWindowTokens * 0.15)
        );
        const enforced = enforceWindowOnProjected(
          rawProjected,
          this.frozenPrefixTokenCount,
          Math.max(2_048, this.contextWindowTokens - reservedOut)
        );
        this.lastWindowTrimmedCount = enforced.droppedMessages;
        const projected = enforced.messages;

        const shouldStream = this.streamTokens || this.listeners.size > 0;
        const resp = await this.driver.generate({
          systemPrompt: this.frozenSystemPrompt,
          frozenTools: FROZEN_META_TOOLS,
          messages: projected,
          effort,
          signal,
          onStreamDelta: shouldStream
            ? (delta) =>
                this.emit({
                  type: "llm_stream_delta",
                  step,
                  delta,
                })
            : undefined,
        });

        if (resp.rawModel) {
          this.lastResolvedModelId = resp.rawModel.includes("/")
            ? resp.rawModel.split("/")[1]!
            : resp.rawModel;
        }
        if (resp.usage.inputTokens > this.peakPromptTokens) {
          this.peakPromptTokens = resp.usage.inputTokens;
        }
        this.accumulateUsage(aggUsage, resp.usage);
        this.stepUsages.push(resp.usage);
        this.emit({
          type: "llm_call_end",
          step,
          effort,
          usage: resp.usage,
          toolCallCount: resp.toolCalls.length,
        });

        // Intercept raw zero-JSON-escape `<lean_file path="...">...</lean_file>` blocks!
        const leanFileExtract = extractLeanFileBlocks(resp.text);
        const writtenViaLeanTag: Array<{
          path: string;
          bytes: number;
          previewUrl: string;
        }> = [];
        for (const blk of leanFileExtract.blocks) {
          try {
            const execRes = await this.registry.validateAndExecute(
              "workspace.writeFile",
              {
                path: blk.path,
                content: blk.content,
                summary: blk.summary,
              },
              {
                interceptCritical: this.interceptCritical,
                approvedCriticalTools: this.approvedCriticalTools,
              }
            );
            const r = execRes.result as {
              path: string;
              bytes: number;
              previewUrl: string;
            };
            writtenViaLeanTag.push(r);
          } catch (err) {
            const errMsg = err instanceof Error ? err.message : String(err);
            leanFileExtract.cleanedText += `\n[ERROR writing ${blk.path}: ${errMsg}]`;
            lastStepHadError = true;
            hadErrorInTurn = true;
          }
        }

        const storedAssistantText =
          leanFileExtract.blocks.length > 0
            ? leanFileExtract.cleanedText
            : resp.text;

        this.history.push({
          id: `msg_${++this.msgSeq}`,
          role: "assistant",
          committed: false,
          thinking: resp.thinking,
          text: storedAssistantText,
          toolCalls: resp.toolCalls,
          timestamp: Date.now(),
        });

        // If no tool calls, the turn is complete!
        if (resp.toolCalls.length === 0) {
          if (writtenViaLeanTag.length > 0) {
            if (
              this.staticSelfCheck &&
              this.workspaceRoot &&
              staticCheckRetries < 2
            ) {
              const checkRes = await runStaticSelfCheck(
                this.workspaceRoot,
                writtenViaLeanTag.map((f) => f.path)
              );
              if (checkRes.issues.length > 0) {
                staticCheckRetries++;
                lastStepHadError = true;
                const feedback = formatStaticCheckFeedback(checkRes.issues);
                this.history.push({
                  id: `msg_${++this.msgSeq}`,
                  role: "user",
                  text: feedback,
                  timestamp: Date.now(),
                });
                continue;
              }
            }
            if (
              this.visualSelfCheck &&
              this.workspaceRoot &&
              visualCheckRounds < this.visualCheckMaxRounds
            ) {
              const vFeedback = await this.maybeRunVisualCheck(
                writtenViaLeanTag.map((f) => f.path),
                visualCheckRounds + 1
              );
              visualCheckRounds++;
              if (vFeedback) {
                lastStepHadError = true;
                this.history.push({
                  id: `msg_${++this.msgSeq}`,
                  role: "user",
                  text: vFeedback.text,
                  ...(vFeedback.image ? { images: [vFeedback.image] } : {}),
                  timestamp: Date.now(),
                });
                continue;
              }
            }
            hasWrittenArtifactThisTurn = true;
            const summaryLines = writtenViaLeanTag.map(
              (f) => `- \`workspace/${f.path}\`（\`${f.bytes} B\`，零转义直写完成）`
            );
            finalAnswer = storedAssistantText
              ? `${storedAssistantText}\n\n${summaryLines.join("\n")}`
              : `✅ **文件已生成并落盘（跳过多余汇总轮次）**：\n${summaryLines.join("\n")}`;
          } else if (!resp.text.trim() && resp.finishReason === "length") {
            finalAnswer =
              `⚠️ 模型单步输出达到了 max_tokens 上限（当前模式：${this.thinkingMode.toUpperCase()}，思维链占满了输出配额）。请切换为 **⚡ Turbo**（关闭思考）或将任务拆分为多模块/并行子 Agent 生成。`;
          } else {
            finalAnswer = resp.text;
          }
          break;
        }

        // Execute all requested meta-tools concurrently
        lastStepHadError = false;
        lastStepExecutedDataTools = false;

        const toolOutcomes = await Promise.all(
          resp.toolCalls.map(async (tc) => {
            this.emit({
              type: "meta_tool_start",
              toolCallId: tc.id,
              toolName: tc.name,
              args: tc.args,
            });
            const out = await this.executeMetaToolCall(tc, aggUsage, signal);
            this.emit({
              type: "meta_tool_end",
              toolCallId: out.toolCallId,
              toolName: out.toolName,
              shapedPreview: out.content.slice(0, 600),
              shapedTokens: out.shapedTokens,
              handleRefs: out.handleRefs,
              isError: out.isError,
            });
            return out;
          })
        );

        for (const outcome of toolOutcomes) {
          if (outcome.isError) {
            lastStepHadError = true;
            hadErrorInTurn = true;
          }
          if (outcome.didFetchBusinessData) lastStepExecutedDataTools = true;
          if (outcome.pendingApproval) {
            pendingApproval = outcome.pendingApproval;
          }

          this.history.push({
            id: `msg_${++this.msgSeq}`,
            role: "tool",
            toolCallId: outcome.toolCallId,
            toolName: outcome.toolName,
            content: outcome.content,
            tokenEstimate: outcome.shapedTokens,
            handleRefs: outcome.handleRefs,
            isError: outcome.isError,
            timestamp: Date.now(),
          });
        }

        // If a critical action requires user approval, let the LLM summarize or pause immediately
        if (pendingApproval) {
          finalAnswer =
            resp.text ||
            `[Paused for critical action approval] Tool "${pendingApproval.toolId}" requires confirmation with args: ${stableStringify(pendingApproval.args)}`;
          break;
        }

        // WRITE-AND-STOP SHORT-CIRCUIT:
        // If EVERY tool call in this step was a successful pure workspace artifact write
        // (including `exec_script` returning `{ ok: true, path, bytes, previewUrl }`),
        // stop immediately without burning a giant LLM round-trip just to repeat "File saved!".
        if (
          this.writeAndStop &&
          !lastStepHadError &&
          !hadErrorInTurn &&
          toolOutcomes.length > 0 &&
          this.isPureArtifactWriteStep(resp.toolCalls, toolOutcomes)
        ) {
          if (
            this.staticSelfCheck &&
            this.workspaceRoot &&
            staticCheckRetries < 2
          ) {
            const writtenPaths = this.extractWrittenPaths(toolOutcomes);
            const checkRes = await runStaticSelfCheck(
              this.workspaceRoot,
              writtenPaths
            );
            if (checkRes.issues.length > 0) {
              staticCheckRetries++;
              lastStepHadError = true;
              const feedback = formatStaticCheckFeedback(checkRes.issues);
              const lastToolMsg = this.history[this.history.length - 1];
              if (lastToolMsg && lastToolMsg.role === "tool") {
                lastToolMsg.content = `${lastToolMsg.content}\n\n${feedback}`;
                lastToolMsg.tokenEstimate = estimateTokens(lastToolMsg.content);
              }
              continue;
            }
          }
          if (
            this.visualSelfCheck &&
            this.workspaceRoot &&
            visualCheckRounds < this.visualCheckMaxRounds
          ) {
            const writtenPaths = this.extractWrittenPaths(toolOutcomes);
            const vFeedback = await this.maybeRunVisualCheck(
              writtenPaths,
              visualCheckRounds + 1
            );
            visualCheckRounds++;
            if (vFeedback) {
              lastStepHadError = true;
              // Keep strict assistant -> tool -> user alternation when attaching a visual fix prompt
              this.history.push({
                id: `msg_${++this.msgSeq}`,
                role: "user",
                text: vFeedback.text,
                ...(vFeedback.image ? { images: [vFeedback.image] } : {}),
                timestamp: Date.now(),
              });
              continue;
            }
          }
          hasWrittenArtifactThisTurn = true;
          const writtenSummary = this.formatWrittenFilesReceipt(toolOutcomes);
          finalAnswer = writtenSummary
            ? `✅ **产物已写入工作区（已启用写完即止，跳过多余汇总轮次）**\n${writtenSummary}`
            : `✅ **产物已写入工作区，点击产物卡片即可预览。**`;
          break;
        }
      }
    } finally {
      // 3. Tail-Boundary CoT Commit Stripping:
      // Strip this turn's thinking payload while it sits at the tail so all future turns
      // lock in a lean KV-cached prefix without losing any prior turn's cache hits.
      const stripped = commitActiveTurn(this.history);
      if (stripped.strippedTokens > 0) {
        this.totalStrippedThinkingTokens += stripped.strippedTokens;
        this.emit({
          type: "cot_tail_stripped",
          strippedTokens: stripped.strippedTokens,
        });
      }
    }

    const turnOffContextBytes =
      this.totalSandboxOffContextBytes - turnStartOffContextBytes;
    const turnSubagentCount = this.totalSubagentCount - turnStartSubagentCount;
    const turnDiscardedTokens =
      this.totalSubagentScratchpadDiscardedTokens - turnStartDiscardedTokens;
    const turnParallelSavedMs =
      this.totalParallelSavedMs - turnStartParallelSavedMs;
    let turnRpcCalls = 0;
    for (let i = turnStartEventIdx; i < this.eventLedger.length; i++) {
      if (this.eventLedger[i]!.type === "sandbox_rpc") turnRpcCalls++;
    }

    const rateCard = this.getActiveRateCard();
    const leanBreakdown = calculateUsageCost(aggUsage, rateCard);
    const tradEst = this.estimateTaskTraditionalBaseline(
      stepsRun,
      turnRpcCalls,
      turnOffContextBytes + Math.round(turnDiscardedTokens * 3.4),
      rateCard,
      leanBreakdown.visibleOutputTokens,
      leanBreakdown.reasoningOutputTokens
    );

    const savedCostCny = Math.max(0, tradEst.costCny - leanBreakdown.costCny);
    const savedCostUsd = Math.max(0, tradEst.costUsd - leanBreakdown.costUsd);
    const savedCostPercent =
      tradEst.costCny > 0
        ? Math.round((savedCostCny / tradEst.costCny) * 1000) / 10
        : 0;

    const taskBilling: TaskBillingRecord = {
      taskIndex: this.taskBillings.length + 1,
      promptPreview:
        userText.length > 48 ? `${userText.slice(0, 48)}...` : userText,
      model: this.lastResolvedModelId,
      steps: stepsRun,
      rpcCalls: turnRpcCalls,
      offContextBytes: turnOffContextBytes,
      latencyMs: Math.round(performance.now() - turnT0),
      timestamp: Date.now(),
      subagentCount: turnSubagentCount,
      subagentScratchpadDiscardedTokens: turnDiscardedTokens,
      parallelSavedMs: turnParallelSavedMs,
      rateCard,
      lean: leanBreakdown,
      traditionalBaseline: tradEst,
      savedTokens: Math.max(0, tradEst.totalTokens - leanBreakdown.totalTokens),
      savedCostCny,
      savedCostUsd,
      savedCostPercent,
    };
    this.taskBillings.push(taskBilling);

    return {
      answer: finalAnswer,
      steps: stepsRun,
      turnUsage: aggUsage,
      taskBilling,
      pendingApproval,
    };
  }

  private estimateTaskTraditionalBaseline(
    leanSteps: number,
    rpcCalls: number,
    offContextBytes: number,
    rateCard: ModelRateCard,
    actualVisibleOutputTokens = 0,
    actualReasoningOutputTokens = 0
  ): {
    estimatedSteps: number;
    totalTokens: number;
    costCny: number;
    costUsd: number;
  } {
    const fullCatalogSchemasTokens =
      Math.max(10, this.registry.listAll().length) * 290 + 1350;
    const extraSteps = Math.max(1, Math.ceil(rpcCalls / 8) + 1);
    const estimatedSteps = Math.max(2, leanSteps + extraSteps);
    const rawPayloadTokens = Math.round(offContextBytes / 3.4);

    // Fair output calibration: a traditional multi-tool harness still emits at least the same code volume
    // (plus ~15% JSON escaping / extra narration) and at least 560+ reasoning tokens per step!
    const perStepOut = Math.max(
      200,
      Math.round((actualVisibleOutputTokens * 1.15) / estimatedSteps)
    );
    const perStepReason = Math.max(
      560,
      Math.round(actualReasoningOutputTokens / Math.max(1, leanSteps))
    );

    let runningCtx = fullCatalogSchemasTokens;
    let totalTokens = 0;
    let costCny = 0;
    let costUsd = 0;

    for (let i = 0; i < estimatedSteps; i++) {
      const cacheHit = i === 0 ? 0 : Math.floor(runningCtx * 0.72);
      runningCtx += Math.round(rawPayloadTokens / estimatedSteps) + 520;
      const stepCost = calculateUsageCost(
        {
          inputTokens: runningCtx,
          cachedInputTokens: cacheHit,
          cacheWriteInputTokens: 0,
          outputTokens: perStepOut,
          reasoningOutputTokens: perStepReason,
          latencyMs: 2500,
        },
        rateCard
      );
      totalTokens += stepCost.totalTokens;
      costCny += stepCost.costCny;
      costUsd += stepCost.costUsd;
      runningCtx += perStepOut + Math.round(perStepReason * 0.6);
    }

    return {
      estimatedSteps,
      totalTokens,
      costCny,
      costUsd,
    };
  }

  getMetricsSummary(): SessionMetricsSummary {
    let totalIn = 0;
    let cachedIn = 0;
    let cacheWriteIn = 0;
    let outTok = 0;
    let reasonTok = 0;
    let eqUnits = 0;

    const cacheWriteMult = this.driver.vendor === "anthropic" ? 1.25 : 1.0;

    for (const u of this.stepUsages) {
      totalIn += u.inputTokens;
      cachedIn += u.cachedInputTokens;
      cacheWriteIn += u.cacheWriteInputTokens;
      outTok += u.outputTokens;
      reasonTok += u.reasoningOutputTokens;
      eqUnits += computeEquivalentCostUnits(u, {
        cacheWriteMultiplier: cacheWriteMult,
      });
    }

    return {
      llmCalls: this.stepUsages.length,
      totalInputTokens: totalIn,
      cachedInputTokens: cachedIn,
      cacheWriteInputTokens: cacheWriteIn,
      cacheHitRatePercent:
        totalIn > 0 ? Math.round((cachedIn / totalIn) * 1000) / 10 : 0,
      visibleOutputTokens: outTok,
      reasoningOutputTokens: reasonTok,
      strippedTailThinkingTokens: this.totalStrippedThinkingTokens,
      sandboxIntermediateBytesKeptOffContext: this.totalSandboxOffContextBytes,
      subagentCount: this.totalSubagentCount,
      subagentScratchpadDiscardedTokens:
        this.totalSubagentScratchpadDiscardedTokens,
      parallelSavedMs: this.totalParallelSavedMs,
      equivalentCostUnits: eqUnits,
    };
  }

  private isPureArtifactWriteStep(
    toolCalls: CanonicalToolCall[],
    toolOutcomes: Array<{ content: string; isError: boolean }>
  ): boolean {
    const writeIds = new Set([
      "workspace.writeFile",
      "workspace.writeFiles",
      "workspace.editFile",
      "workspace.multiEdit",
    ]);

    for (let i = 0; i < toolCalls.length; i++) {
      const tc = toolCalls[i]!;
      const outcome = toolOutcomes[i];
      if (!outcome || outcome.isError) return false;

      if (tc.name === "call_tools") {
        const subCalls = Array.isArray(tc.args.calls)
          ? (tc.args.calls as Array<{ tool?: string }>)
          : [];
        if (subCalls.length === 0) return false;
        for (const sc of subCalls) {
          const clean = this.resolveSubCallToolId(sc).replace(/^api\./, "");
          if (!writeIds.has(clean)) return false;
        }
      } else if (tc.name === "exec_script") {
        // Also short-circuit `exec_script` when its return payload is a pure workspace artifact write receipt
        // (real DeepSeek traces often emit `return await api.workspace.writeFile(...)` inside `exec_script`!)
        try {
          const parsed = JSON.parse(outcome.content) as Record<string, unknown>;
          const isSingleWrite =
            parsed?.ok === true &&
            typeof parsed.path === "string" &&
            typeof parsed.previewUrl === "string";
          const isMultiWrite =
            parsed?.ok === true &&
            typeof parsed.count === "number" &&
            Array.isArray(parsed.files);
          if (!isSingleWrite && !isMultiWrite) return false;
        } catch {
          return false;
        }
      } else {
        const clean = tc.name.replace(/^api\./, "");
        if (
          clean === "lean_file" ||
          clean === "write_file" ||
          clean === "writeFile"
        ) {
          continue;
        }
        if (!writeIds.has(clean)) return false;
      }
    }
    return true;
  }

  private async maybeRunVisualCheck(
    writtenPaths: string[],
    round: number
  ): Promise<
    | {
        text: string;
        image?: { mimeType: string; dataBase64: string; label?: string };
      }
    | undefined
  > {
    if (!this.workspaceRoot) return undefined;
    const htmlTargets = await resolveHtmlTargetsForVisualCheck(
      this.workspaceRoot,
      writtenPaths
    );
    if (htmlTargets.length === 0) return undefined;

    const target = htmlTargets[0]!;
    const report = await runVisualSelfCheck({
      workspaceRoot: this.workspaceRoot,
      htmlRelPath: target,
      outputDir: this.visualCheckOutputDir,
    });

    const allErrors = [...report.runtimeExceptions, ...report.consoleErrors];
    const driverSupportsVision =
      this.driver.vendor === "anthropic" || this.driver.vendor === "openai";
    const imageAttached =
      !report.ok &&
      driverSupportsVision &&
      Boolean(report.screenshotBase64 && report.screenshotMimeType);

    this.emit({
      type: "visual_check",
      path: report.htmlPath,
      round,
      maxRounds: this.visualCheckMaxRounds,
      ok: report.ok,
      errors: allErrors,
      warnings: report.warnings,
      skippedReason: report.skippedReason,
      screenshotUrl: report.screenshotUrl,
      imageAttached,
      durationMs: report.durationMs,
    });

    if (report.ok) return undefined;
    return {
      text: formatVisualCheckFeedback(report, round, this.visualCheckMaxRounds),
      image: imageAttached
        ? {
            mimeType: report.screenshotMimeType!,
            dataBase64: report.screenshotBase64!,
            label: report.htmlPath,
          }
        : undefined,
    };
  }

  private extractWrittenPaths(outcomes: Array<{ content: string }>): string[] {
    const paths: string[] = [];
    for (const o of outcomes) {
      try {
        const parsed = JSON.parse(o.content) as Record<string, unknown>;
        const items = Array.isArray(parsed)
          ? (parsed as Array<Record<string, unknown>>)
          : [parsed];
        for (const item of items) {
          const rec =
            item.result && typeof item.result === "object"
              ? (item.result as Record<string, unknown>)
              : item;
          if (Array.isArray(rec.files)) {
            for (const f of rec.files as Array<Record<string, unknown>>) {
              if (typeof f.path === "string") paths.push(f.path);
            }
          } else if (typeof rec.path === "string") {
            paths.push(rec.path);
          }
        }
      } catch {
        // ignore unparseable preview
      }
    }
    return paths;
  }

  private formatWrittenFilesReceipt(
    outcomes: Array<{ content: string }>
  ): string {
    const lines: string[] = [];
    for (const o of outcomes) {
      try {
        const parsed = JSON.parse(o.content) as Record<string, unknown>;
        const items = Array.isArray(parsed)
          ? (parsed as Array<Record<string, unknown>>)
          : [parsed];
        for (const item of items) {
          const rec =
            item.result && typeof item.result === "object"
              ? (item.result as Record<string, unknown>)
              : item;
          if (Array.isArray(rec.files)) {
            for (const f of rec.files as Array<Record<string, unknown>>) {
              if (typeof f.path === "string") {
                lines.push(`- \`workspace/${f.path}\`（\`${String(f.bytes ?? 0)} B\`）`);
              }
            }
          } else if (typeof rec.path === "string") {
            const extra =
              typeof rec.applied === "number"
                ? `，原子补丁 ×${rec.applied}`
                : "";
            lines.push(
              `- \`workspace/${rec.path}\`（\`${String(rec.bytes ?? 0)} B\`${extra}）`
            );
          }
        }
      } catch {
        // ignore unparseable preview
      }
    }
    return lines.join("\n");
  }

  private decideStepEffort(ctx: {
    step: number;
    lastStepHadError: boolean;
    lastStepExecutedDataTools: boolean;
    hasWrittenArtifactThisTurn: boolean;
    userText: string;
  }): EffortLevel {
    if (ctx.lastStepHadError) {
      return this.thinkingMode === "turbo" ? "low" : "high";
    }
    if (ctx.step === 0) {
      if (this.thinkingMode === "turbo") return "off";
      if (this.thinkingMode === "balanced") return "low";
      return "high";
    }
    // CRITICAL ACCURACY GUARD:
    // If the user asked to build/draw a file (e.g. SVG animation / app / code) and Step 0 only ran a
    // pre-computation `exec_script` (no artifact written yet!), DO NOT turn thinking OFF for Step 1 —
    // turning thinking OFF caused beak/eye SVG layering errors in real DeepSeek traces!
    const isBuildPrompt =
      /(创建|做|写|画|生成|构建|开发|修改|html|svg|canvas|app|page|动画|启动器|网页)/i.test(
        ctx.userText
      );
    if (
      isBuildPrompt &&
      !ctx.hasWrittenArtifactThisTurn &&
      this.thinkingMode !== "turbo"
    ) {
      return this.thinkingMode === "deep" ? "high" : "low";
    }
    if (ctx.lastStepExecutedDataTools) return this.synthesisEffort;
    return this.thinkingMode === "turbo" ? "off" : "low";
  }

  private async executeMetaToolCall(
    tc: CanonicalToolCall,
    parentAggUsage?: TurnUsageMetrics,
    signal?: AbortSignal
  ): Promise<{
    toolCallId: string;
    toolName: string;
    content: string;
    shapedTokens: number;
    handleRefs: string[];
    isError: boolean;
    didFetchBusinessData: boolean;
    pendingApproval?: PendingCriticalAction;
  }> {
    try {
      if (typeof tc.args._parseError === "string") {
        throw new Error(tc.args._parseError);
      }

      if (tc.name === "discover_tools") {
        const query = String(tc.args.query ?? "");
        const limit = Math.min(20, Math.max(1, Number(tc.args.limit ?? 8)));
        const found = this.router.search(query, limit);
        const signatures =
          found.length > 0
            ? found
                .map((t) => this.registry.formatCompactSignature(t))
                .join("\n")
            : `No tools matched "${query}". Available categories: ${this.registry
                .listAll()
                .map((t) => t.id)
                .slice(0, 15)
                .join(", ")}`;
        const shaped = this.handles.shape("discover_tools", signatures);
        return {
          toolCallId: tc.id,
          toolName: tc.name,
          content: shaped.text,
          shapedTokens: shaped.shapedTokens,
          handleRefs: shaped.handleId ? [shaped.handleId] : [],
          isError: false,
          didFetchBusinessData: false,
        };
      }

      if (tc.name === "call_tools") {
        const calls = Array.isArray(tc.args.calls)
          ? (tc.args.calls as Array<Record<string, unknown>>)
          : [];
        const results = await Promise.all(
          calls.map(async (c) => {
            const resolvedToolId = this.resolveSubCallToolId(c);
            const { result } = await this.registry.validateAndExecute(
              resolvedToolId,
              c.args ?? {},
              {
                interceptCritical: this.interceptCritical,
                approvedCriticalTools: this.approvedCriticalTools,
              }
            );
            return { tool: resolvedToolId, result };
          })
        );

        // Single call: preserve per-tool inline budget (so targeted `workspace.readFile`
        // / `workspace.outline` slices don't get truncated into opaque `$h_N` handles).
        if (results.length === 1) {
          const single = results[0]!;
          const limit = this.getInlineTokenLimitForTool(single.tool);
          const shaped = this.handles.shape(single.tool, single.result, limit);
          if (shaped.handleId) {
            this.emit({
              type: "handle_created",
              handleId: shaped.handleId,
              sourceTool: single.tool || "call_tools",
              rawTokens: shaped.rawTokens,
              previewTokens: shaped.shapedTokens,
            });
          }
          return {
            toolCallId: tc.id,
            toolName: tc.name,
            content: shaped.text,
            shapedTokens: shaped.shapedTokens,
            handleRefs: shaped.handleId ? [shaped.handleId] : [],
            isError: false,
            didFetchBusinessData: true,
          };
        }

        // Batched calls: shape each item independently so one oversized payload
        // NEVER hides sibling `readFile`/`outline` outputs via `sampleTop2` truncation.
        const handleRefs: string[] = [];
        let codeReadBudgetRemaining = 6_000;
        const shapedBatch: Array<{ tool: string; result: unknown }> = [];

        for (const item of results) {
          const isCodeRead = this.isCodeInspectionTool(item.tool);
          const limit = isCodeRead
            ? Math.min(3_600, Math.max(0, codeReadBudgetRemaining))
            : undefined;
          const shaped = this.handles.shape(item.tool, item.result, limit);
          if (isCodeRead) {
            codeReadBudgetRemaining = Math.max(
              0,
              codeReadBudgetRemaining - shaped.shapedTokens
            );
          }
          if (shaped.handleId) {
            handleRefs.push(shaped.handleId);
            this.emit({
              type: "handle_created",
              handleId: shaped.handleId,
              sourceTool: item.tool || "call_tools",
              rawTokens: shaped.rawTokens,
              previewTokens: shaped.shapedTokens,
            });
          }
          let parsedItem: unknown = shaped.text;
          if (shaped.text.startsWith("{") || shaped.text.startsWith("[")) {
            try {
              parsedItem = JSON.parse(shaped.text);
            } catch {
              parsedItem = shaped.text;
            }
          }
          shapedBatch.push({ tool: item.tool, result: parsedItem });
        }

        const batchText = stableStringify(shapedBatch);
        return {
          toolCallId: tc.id,
          toolName: tc.name,
          content: batchText,
          shapedTokens: estimateTokens(batchText),
          handleRefs,
          isError: false,
          didFetchBusinessData: true,
        };
      }

      if (tc.name === "exec_script") {
        const code = String(tc.args.code ?? "");
        const execRes = await this.sandbox.runScript(code, {
          interceptCritical: this.interceptCritical,
          approvedCriticalTools: this.approvedCriticalTools,
          onEvent: (e) => this.emit(e),
        });
        this.totalSandboxOffContextBytes += execRes.totalRawIntermediateBytes;

        const outputObj =
          execRes.logs.length > 0
            ? { result: execRes.returnValue, logs: execRes.logs }
            : execRes.returnValue;
        const shaped = this.handles.shape("exec_script", outputObj);
        if (shaped.handleId) {
          this.emit({
            type: "handle_created",
            handleId: shaped.handleId,
            sourceTool: "exec_script",
            rawTokens: shaped.rawTokens,
            previewTokens: shaped.shapedTokens,
          });
        }
        return {
          toolCallId: tc.id,
          toolName: tc.name,
          content: shaped.text,
          shapedTokens: shaped.shapedTokens,
          handleRefs: shaped.handleId ? [shaped.handleId] : [],
          isError: false,
          didFetchBusinessData: true,
        };
      }

      if (tc.name === "query_handle") {
        const handleId = String(tc.args.handleId ?? "");
        const opts: HandleQueryOptions = {
          path: typeof tc.args.path === "string" ? tc.args.path : undefined,
          filterEq:
            tc.args.filterEq && typeof tc.args.filterEq === "object"
              ? (tc.args.filterEq as Record<string, unknown>)
              : undefined,
          grep: typeof tc.args.grep === "string" ? tc.args.grep : undefined,
          selectFields: Array.isArray(tc.args.selectFields)
            ? tc.args.selectFields.map(String)
            : undefined,
          offset:
            typeof tc.args.offset === "number" ? tc.args.offset : undefined,
          limit: typeof tc.args.limit === "number" ? tc.args.limit : undefined,
        };
        const queried = this.handles.query(handleId, opts);
        const shaped = this.handles.shape("query_handle", queried);
        return {
          toolCallId: tc.id,
          toolName: tc.name,
          content: shaped.text,
          shapedTokens: shaped.shapedTokens,
          handleRefs: shaped.handleId ? [shaped.handleId] : [],
          isError: false,
          didFetchBusinessData: true,
        };
      }

      if (tc.name === "spawn_subagents") {
        if (this.maxSubagentDepth <= 0) {
          throw new Error(
            "Nested spawn_subagents disabled inside subagent context. Execute assigned tools directly."
          );
        }

        const rawTasks = Array.isArray(tc.args.tasks)
          ? (tc.args.tasks as Array<{
              id?: string;
              role?: string;
              prompt?: string;
              effort?: EffortLevel;
            }>)
          : [];
        if (rawTasks.length === 0) {
          throw new Error("spawn_subagents requires a non-empty `tasks` array.");
        }
        const cappedTasks = rawTasks.slice(0, 6);
        const batchId = `batch_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
        const batchT0 = performance.now();

        const subResults = await Promise.all(
          cappedTasks.map(async (task, idx) => {
            const subId = task.id?.trim() || `sub_${idx + 1}`;
            const role = task.role?.trim() || `Worker-${idx + 1}`;
            const prompt = String(task.prompt ?? "").trim();
            const subT0 = performance.now();
            const artifactsWritten: string[] = [];

            this.emit({
              type: "subagent_start",
              batchId,
              subagentId: subId,
              role,
              promptPreview:
                prompt.length > 90 ? `${prompt.slice(0, 90)}...` : prompt,
            });

            const subDriver = this.subagentDriverFactory
              ? this.subagentDriverFactory(subId, role)
              : this.driver;

            const subSession = new LeanAgentSession({
              driver: subDriver,
              registry: this.registry,
              staticDomainPrompt: `SUBAGENT ROLE: ${role}\nYou run in an isolated scratchpad context. Complete ONLY your assigned sub-task cleanly, write any assigned files immediately via workspace.writeFile/multiEdit, and reply with a concise <=120 word summary.`,
              turnZeroTopK: 4,
              maxStepsPerTurn: 6,
              synthesisEffort: task.effort ?? "off",
              interceptCriticalSideEffects: this.interceptCritical,
              contextWindowTokens: Math.min(this.contextWindowTokens, 65_536),
              pricing: this.pricingOpts,
              maxSubagentDepth: 0,
              onEvent: (subEv) => {
                if (subEv.type === "meta_tool_start") {
                  this.emit({
                    type: "subagent_progress",
                    batchId,
                    subagentId: subId,
                    role,
                    message: `调用 ${subEv.toolName}`,
                  });
                } else if (subEv.type === "sandbox_rpc") {
                  this.totalSandboxOffContextBytes += subEv.rawBytes;
                  this.emit(subEv);
                } else if (subEv.type === "meta_tool_end") {
                  try {
                    const parsed = JSON.parse(subEv.shapedPreview) as Record<
                      string,
                      unknown
                    >;
                    if (typeof parsed.path === "string") {
                      artifactsWritten.push(parsed.path);
                    }
                    if (Array.isArray(parsed.files)) {
                      for (const f of parsed.files as Array<
                        Record<string, unknown>
                      >) {
                        if (typeof f.path === "string") {
                          artifactsWritten.push(f.path);
                        }
                      }
                    }
                  } catch {
                    // ignore non-JSON tool previews
                  }
                }
              },
            });

            try {
              const res = await subSession.runTurn(prompt, signal);
              const subMetrics = subSession.getMetricsSummary();
              const subCost = calculateUsageCost(
                res.turnUsage,
                this.getActiveRateCard(subSession.lastResolvedModelId)
              );
              const latencyMs = Math.round(performance.now() - subT0);
              const conciseSummary =
                res.answer.length > 420
                  ? `${res.answer.slice(0, 420)}...`
                  : res.answer;

              // Calculate scratchpad tokens discarded (everything inside the subagent minus the concise summary returned!)
              const returnSummaryTokens = estimateTokens(conciseSummary) + 24;
              const totalSubScratchpad =
                res.turnUsage.inputTokens +
                res.turnUsage.outputTokens +
                res.turnUsage.reasoningOutputTokens;
              const discardedTokens = Math.max(
                0,
                totalSubScratchpad - returnSummaryTokens
              );

              // Roll up subagent billing cleanly into parent session & active task
              this.stepUsages.push(res.turnUsage);
              if (parentAggUsage) {
                this.accumulateUsage(parentAggUsage, res.turnUsage);
              }
              this.totalSubagentCount++;
              this.totalSubagentScratchpadDiscardedTokens += discardedTokens;
              this.totalStrippedThinkingTokens +=
                subMetrics.strippedTailThinkingTokens;

              this.emit({
                type: "subagent_end",
                batchId,
                subagentId: subId,
                role,
                ok: true,
                summary: conciseSummary,
                artifactsWritten: Array.from(new Set(artifactsWritten)),
                steps: res.steps,
                latencyMs,
                totalTokens: subCost.totalTokens,
                costCny: subCost.costCny,
                costUsd: subCost.costUsd,
                scratchpadTokensDiscarded: discardedTokens,
              });

              return {
                id: subId,
                role,
                ok: true,
                artifacts: Array.from(new Set(artifactsWritten)),
                summary: conciseSummary,
                latencyMs,
                tokens: subCost.totalTokens,
                discardedTokens,
              };
            } catch (err) {
              const latencyMs = Math.round(performance.now() - subT0);
              const errMsg = err instanceof Error ? err.message : String(err);
              this.emit({
                type: "subagent_end",
                batchId,
                subagentId: subId,
                role,
                ok: false,
                summary: errMsg,
                artifactsWritten,
                steps: 0,
                latencyMs,
                totalTokens: 0,
                costCny: 0,
                costUsd: 0,
                scratchpadTokensDiscarded: 0,
              });
              return {
                id: subId,
                role,
                ok: false,
                error: errMsg,
                latencyMs,
              };
            }
          })
        );

        const wallMs = Math.round(performance.now() - batchT0);
        const serialSumMs = subResults.reduce(
          (acc, r) => acc + (r.latencyMs ?? 0),
          0
        );
        const savedMs = Math.max(0, serialSumMs - wallMs);
        this.totalParallelSavedMs += savedMs;

        const payload = {
          batchId,
          completed: subResults.length,
          wallMs,
          serialEstimatedMs: serialSumMs,
          parallelSavedMs: savedMs,
          results: subResults,
        };
        const shaped = this.handles.shape("spawn_subagents", payload);
        return {
          toolCallId: tc.id,
          toolName: tc.name,
          content: shaped.text,
          shapedTokens: shaped.shapedTokens,
          handleRefs: shaped.handleId ? [shaped.handleId] : [],
          isError: false,
          didFetchBusinessData: true,
        };
      }

      // Zero-waste fallback: if a model calls `lean_file` as a JSON tool call instead of an XML text tag,
      // route it straight to `workspace.writeFile` so we never waste 12K tokens + 17s on a retry!
      if (
        tc.name === "lean_file" ||
        tc.name === "write_file" ||
        tc.name === "writeFile"
      ) {
        const { result } = await this.registry.validateAndExecute(
          "workspace.writeFile",
          tc.args ?? {},
          {
            interceptCritical: this.interceptCritical,
            approvedCriticalTools: this.approvedCriticalTools,
          }
        );
        const shaped = this.handles.shape("workspace.writeFile", result);
        return {
          toolCallId: tc.id,
          toolName: "workspace.writeFile",
          content: shaped.text,
          shapedTokens: shaped.shapedTokens,
          handleRefs: shaped.handleId ? [shaped.handleId] : [],
          isError: false,
          didFetchBusinessData: true,
        };
      }

      // Zero-waste direct fallback: if a model calls a registered workspace/business tool directly
      // (e.g. `workspace.writeFile` or `api.workspace.writeFile`) instead of wrapping in `call_tools`,
      // execute it seamlessly instead of wasting thousands of generated code tokens on a retry!
      const directCandidate = tc.name.startsWith("api.")
        ? tc.name.slice(4)
        : tc.name;
      if (this.registry.get(directCandidate)) {
        const { result } = await this.registry.validateAndExecute(
          directCandidate,
          tc.args ?? {},
          {
            interceptCritical: this.interceptCritical,
            approvedCriticalTools: this.approvedCriticalTools,
          }
        );
        const shaped = this.handles.shape(
          directCandidate,
          result,
          this.getInlineTokenLimitForTool(directCandidate)
        );
        return {
          toolCallId: tc.id,
          toolName: tc.name,
          content: shaped.text,
          shapedTokens: shaped.shapedTokens,
          handleRefs: shaped.handleId ? [shaped.handleId] : [],
          isError: false,
          didFetchBusinessData: true,
        };
      }

      throw new Error(
        `Unknown meta-tool "${tc.name}". Only discover_tools, call_tools, exec_script, query_handle, and spawn_subagents exist at top level; call business APIs or workspace.* tools via call_tools or exec_script.`
      );
    } catch (err) {
      if (err instanceof SideEffectApprovalRequiredError) {
        this.emit({
          type: "side_effect_blocked",
          toolId: err.toolId,
          args: err.args,
          reason: err.message,
        });
        const msg = stableStringify({
          status: "APPROVAL_REQUIRED",
          tool: err.toolId,
          previewArgs: err.args,
        });
        return {
          toolCallId: tc.id,
          toolName: tc.name,
          content: msg,
          shapedTokens: 40,
          handleRefs: [],
          isError: false,
          didFetchBusinessData: true,
          pendingApproval: { toolId: err.toolId, args: err.args },
        };
      }

      const message = err instanceof Error ? err.message : String(err);
      return {
        toolCallId: tc.id,
        toolName: tc.name,
        content: `ERROR: ${message}`,
        shapedTokens: Math.ceil(message.length / 3.5),
        handleRefs: [],
        isError: true,
        didFetchBusinessData: false,
      };
    }
  }

  private accumulateUsage(
    target: TurnUsageMetrics,
    step: TurnUsageMetrics
  ): void {
    target.inputTokens += step.inputTokens;
    target.cachedInputTokens += step.cachedInputTokens;
    target.cacheWriteInputTokens += step.cacheWriteInputTokens;
    target.outputTokens += step.outputTokens;
    target.reasoningOutputTokens += step.reasoningOutputTokens;
    target.latencyMs += step.latencyMs;
  }

  private resolveSubCallToolId(rawCall: Record<string, unknown>): string {
    const explicit =
      rawCall.tool ?? rawCall.name ?? rawCall.toolId ?? rawCall.id;
    if (typeof explicit === "string" && explicit.trim().length > 0) {
      return explicit.trim();
    }
    // Zero-waste recovery when models drop the `"tool"` key after a truncated JSON retry
    const args =
      rawCall.args && typeof rawCall.args === "object"
        ? (rawCall.args as Record<string, unknown>)
        : undefined;
    if (args) {
      if (typeof args.path === "string" && Array.isArray(args.edits)) {
        return "workspace.multiEdit";
      }
      if (
        typeof args.path === "string" &&
        typeof args.search === "string" &&
        typeof args.replace === "string"
      ) {
        return "workspace.editFile";
      }
      if (typeof args.path === "string" && typeof args.content === "string") {
        return "workspace.writeFile";
      }
      if (Array.isArray(args.files)) {
        return "workspace.writeFiles";
      }
    }
    return "";
  }

  private isCodeInspectionTool(toolId: string): boolean {
    return toolId === "workspace.readFile" || toolId === "workspace.outline";
  }

  private getInlineTokenLimitForTool(toolId: string): number | undefined {
    // Explicit bounded code-read/outline tools should stay inline (up to 3.6K tok)
    // instead of being offloaded into `$h_N` stubs that force extra re-read round trips.
    if (this.isCodeInspectionTool(toolId)) {
      return 3_600;
    }
    return undefined;
  }

  private emit(event: RuntimeEvent): void {
    this.eventLedger.push(event);
    this.onEvent?.(event);
    for (const fn of this.listeners) {
      fn(event);
    }
  }
}
