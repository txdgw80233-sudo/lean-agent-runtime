/**
 * Canonical Message Intermediate Representation (IR) & Telemetry Types.
 *
 * Decouples the append-only session ledger (for UI/audit) from the cache-optimized
 * LLM projection view across DeepSeek Official API, OpenCode Claude (/v1/messages),
 * and OpenCode OpenAI-compatible (/chat/completions & /responses) endpoints.
 */

export type EffortLevel = "high" | "low" | "off";

export type VendorThinkingBlock =
  | {
      vendor: "deepseek";
      reasoningContent: string;
    }
  | {
      vendor: "anthropic";
      thinking: string;
      signature: string;
    }
  | {
      vendor: "anthropic_redacted";
      data: string;
    }
  | {
      vendor: "openai";
      reasoningId?: string;
      encryptedContent?: string;
      summary?: string;
    };

export interface CanonicalToolCall {
  id: string;
  name: string;
  args: Record<string, unknown>;
}

export interface ImageAttachment {
  mimeType: string;
  dataBase64: string;
  label?: string;
}

export interface UserTurnMessage {
  id: string;
  role: "user";
  /** Raw user instruction */
  text: string;
  /**
   * Turn-0 speculatively matched compact TypeScript tool signatures.
   * Appended to the tail of this user message in the LLM view so top-level
   * `system` and `tools` remain 100% frozen across the entire session.
   */
  injectedToolSignatures?: string;
  /**
   * Ephemeral visual-check screenshot(s) attached ONLY while the current turn is active.
   * Automatically stripped on `commitActiveTurn()` and dropped from older turns during
   * projection so screenshots NEVER bloat long-term KV cache history or disk sessions.
   */
  images?: ImageAttachment[];
  timestamp: number;
}

export interface AssistantTurnMessage {
  id: string;
  role: "assistant";
  /**
   * Lifecycle state:
   * - false: Inside an active multi-step tool loop. Thinking MUST be echoed back
   *          verbatim (required by DeepSeek tool-use thinking & Claude signatures).
   * - true:  User turn completed. Thinking block stripped at tail boundary before
   *          locking into long-term KV cache prefix.
   */
  committed: boolean;
  thinking?: VendorThinkingBlock;
  /** Token count of stripped thinking block (kept for audit/metrics only) */
  strippedThinkingTokens?: number;
  text: string;
  toolCalls: CanonicalToolCall[];
  timestamp: number;
}

export interface ToolResultTurnMessage {
  id: string;
  role: "tool";
  toolCallId: string;
  toolName: string;
  /** Deterministic shaped output sent to LLM while active */
  content: string;
  tokenEstimate: number;
  /** Associated HandleStore pointers (e.g. ["$h_1"]) if payload was offloaded */
  handleRefs: string[];
  /**
   * Once an economic watermark fold runs, `foldedStub` replaces `content`
   * in the projected LLM view while keeping `content` intact in the audit ledger.
   */
  foldedStub?: string;
  isError?: boolean;
  timestamp: number;
}

export type AgentMessage =
  | UserTurnMessage
  | AssistantTurnMessage
  | ToolResultTurnMessage;

/** Projected message consumed by protocol drivers */
export type ProjectedMessage =
  | {
      role: "user";
      content: string;
      images?: ImageAttachment[];
    }
  | {
      role: "assistant";
      thinking?: VendorThinkingBlock;
      text: string;
      toolCalls: CanonicalToolCall[];
    }
  | {
      role: "tool";
      toolCallId: string;
      toolName: string;
      content: string;
      isError?: boolean;
    };

export interface TurnUsageMetrics {
  /** Total prompt tokens (cached + uncached + cacheWrite) */
  inputTokens: number;
  /** Tokens served from provider KV cache (90% discount on DeepSeek & Claude) */
  cachedInputTokens: number;
  /** Tokens written to explicit cache (Claude 1.25x write fee; 0 on auto-cache) */
  cacheWriteInputTokens: number;
  /** Visible text + tool call output tokens */
  outputTokens: number;
  /** Reasoning / CoT output tokens */
  reasoningOutputTokens: number;
  latencyMs: number;
}

/**
 * Computes "Effective Billed Equivalent Input Tokens" assuming standard commercial API ratios:
 * - Cache Hit Input:   0.1x base input rate (DeepSeek & Claude 90% discount)
 * - Cache Write Input: 1.25x base input rate (Claude) or 1.0x (DeepSeek)
 * - Uncached Input:    1.0x base input rate
 * - Output + Thinking: ~4.0x base input rate (typical commercial output/input price ratio)
 */
export function computeEquivalentCostUnits(
  u: TurnUsageMetrics,
  options: { outputToInputPriceRatio?: number; cacheWriteMultiplier?: number } = {}
): number {
  const outRatio = options.outputToInputPriceRatio ?? 4.0;
  const writeMult = options.cacheWriteMultiplier ?? 1.0;
  const uncached = Math.max(
    0,
    u.inputTokens - u.cachedInputTokens - u.cacheWriteInputTokens
  );
  const inputUnits =
    uncached * 1.0 +
    u.cachedInputTokens * 0.1 +
    u.cacheWriteInputTokens * writeMult;
  const outputUnits = (u.outputTokens + u.reasoningOutputTokens) * outRatio;
  return Math.round(inputUnits + outputUnits);
}

export type DriverStreamDelta =
  | { kind: "thinking_delta"; text: string }
  | { kind: "text_delta"; text: string }
  | {
      kind: "tool_call_delta";
      index: number;
      id?: string;
      name?: string;
      argsDelta: string;
    };

export type RuntimeEvent =
  | { type: "turn_start"; userText: string; preRoutedTools: string[]; injectedSignatures: string }
  | { type: "llm_call_start"; step: number; effort: EffortLevel }
  | {
      type: "llm_stream_delta";
      step: number;
      delta: DriverStreamDelta;
    }
  | {
      type: "llm_call_end";
      step: number;
      effort: EffortLevel;
      usage: TurnUsageMetrics;
      toolCallCount: number;
    }
  | {
      type: "meta_tool_start";
      toolCallId: string;
      toolName: string;
      args: Record<string, unknown>;
    }
  | {
      type: "meta_tool_end";
      toolCallId: string;
      toolName: string;
      shapedPreview: string;
      shapedTokens: number;
      handleRefs: string[];
      isError: boolean;
    }
  | {
      type: "sandbox_rpc";
      toolId: string;
      sideEffect: "read" | "write" | "critical";
      durationMs: number;
      rawBytes: number;
    }
  | {
      type: "handle_created";
      handleId: string;
      sourceTool: string;
      rawTokens: number;
      previewTokens: number;
    }
  | { type: "cot_tail_stripped"; strippedTokens: number }
      | { type: "watermark_folded"; foldedCount: number; savedTokens: number }
  | {
      type: "side_effect_blocked";
      toolId: string;
      args: unknown;
      reason: string;
    }
  | {
      type: "artifact_written";
      path: string;
      bytes: number;
      previewUrl: string;
      isHtml: boolean;
      summary?: string;
      action?: "create" | "patch";
    }
  | {
      type: "visual_check";
      path: string;
      round: number;
      maxRounds: number;
      ok: boolean;
      errors: string[];
      warnings: string[];
      skippedReason?: string;
      screenshotUrl?: string;
      imageAttached: boolean;
      durationMs: number;
    }
  | {
      type: "subagent_start";
      batchId: string;
      subagentId: string;
      role: string;
      promptPreview: string;
    }
  | {
      type: "subagent_progress";
      batchId: string;
      subagentId: string;
      role: string;
      message: string;
    }
  | {
      type: "subagent_end";
      batchId: string;
      subagentId: string;
      role: string;
      ok: boolean;
      summary: string;
      artifactsWritten: string[];
      steps: number;
      latencyMs: number;
      totalTokens: number;
      costCny: number;
      costUsd: number;
      scratchpadTokensDiscarded: number;
    };
