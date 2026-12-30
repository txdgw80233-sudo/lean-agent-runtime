import { estimateTokens, stableStringify } from "./stable-json.js";
import type {
  AgentMessage,
  ProjectedMessage,
  ToolResultTurnMessage,
} from "./types.js";

export interface WatermarkConfig {
  /**
   * Economic watermark threshold for accumulated unfolded stale tool outputs.
   * Unlike `pi` (which waits until ~110k context overflow), triggering around
   * 16k-20k avoids paying repeated commercial API fees on dead tool outputs
   * while keeping fold events rare enough to maintain >90% KV cache hit rates.
   */
  staleObservationWatermarkTokens: number;
  /** Minimum single tool result size eligible for folding */
  minFoldableResultTokens: number;
  /** Number of most recent user turns whose tool results are never folded */
  protectRecentUserTurns: number;
}

export const DEFAULT_WATERMARK_CONFIG: WatermarkConfig = {
  staleObservationWatermarkTokens: 16_000,
  minFoldableResultTokens: 280,
  protectRecentUserTurns: 2,
};

/**
 * Tail-Boundary CoT Stripping (`onTurnCommit`).
 *
 * Strips vendor thinking payloads ONLY from the just-finished turn at the very
 * tail of the history array.
 * - Preserves 100% of earlier turns' byte-exact KV cache prefix.
 * - Avoids 400 errors during active multi-step tool loops (since active loops have committed=false).
 * - Prevents carrying thousands of stale CoT tokens into all future user turns.
 */
export function commitActiveTurn(history: AgentMessage[]): {
  strippedMessages: number;
  strippedTokens: number;
} {
  let strippedMessages = 0;
  let strippedTokens = 0;

  // Walk backwards across the latest turn up to its initiating user message.
  // Also strip ephemeral `images` on committed user messages so screenshots never stay in history!
  for (let i = history.length - 1; i >= 0; i--) {
    const msg = history[i]!;
    if (msg.role === "user") {
      if (msg.images && msg.images.length > 0) {
        delete msg.images;
      }
      break;
    }
    if (msg.role === "assistant" && !msg.committed) {
      msg.committed = true;
      if (msg.thinking) {
        const rawThinkingText =
          msg.thinking.vendor === "deepseek"
            ? msg.thinking.reasoningContent
            : msg.thinking.vendor === "anthropic"
              ? msg.thinking.thinking
              : msg.thinking.vendor === "openai"
                ? (msg.thinking.summary ?? "")
                : "";
        const est = estimateTokens(rawThinkingText);
        msg.strippedThinkingTokens = est;
        delete msg.thinking;
        strippedMessages++;
        strippedTokens += est;
      }
    }
  }

  // Ensure ephemeral visual-check screenshots never persist past turn commit
  for (const m of history) {
    if (m.role === "user" && m.images && m.images.length > 0) {
      delete m.images;
    }
  }

  return { strippedMessages, strippedTokens };
}

/**
 * Stepwise Economic Watermark Observation Masking.
 *
 * Zero-LLM, zero-latency compaction:
 * - Never touches history during normal turns (preserving 100% KV cache hits).
 * - Only fires when stale unfolded tool outputs exceed `staleObservationWatermarkTokens`.
 * - Masks stale raw tool outputs into single-line handle stubs while keeping all
 *   user instructions and assistant conclusions intact.
 */
export function maybeFoldWatermark(
  history: AgentMessage[],
  config: WatermarkConfig = DEFAULT_WATERMARK_CONFIG
): { foldedCount: number; savedTokens: number } {
  // Find boundary index protecting the last N user turns
  let seenUserTurns = 0;
  let cutoffIndex = history.length;
  for (let i = history.length - 1; i >= 0; i--) {
    if (history[i]!.role === "user") {
      seenUserTurns++;
      if (seenUserTurns >= config.protectRecentUserTurns) {
        cutoffIndex = i;
        break;
      }
    }
  }

  if (cutoffIndex <= 0) {
    return { foldedCount: 0, savedTokens: 0 };
  }

  // Sum unfolded tool output tokens strictly before cutoffIndex
  const candidates: ToolResultTurnMessage[] = [];
  let staleObservationTokens = 0;

  for (let i = 0; i < cutoffIndex; i++) {
    const msg = history[i]!;
    if (
      msg.role === "tool" &&
      !msg.foldedStub &&
      msg.tokenEstimate >= config.minFoldableResultTokens
    ) {
      candidates.push(msg);
      staleObservationTokens += msg.tokenEstimate;
    }
  }

  if (staleObservationTokens < config.staleObservationWatermarkTokens) {
    return { foldedCount: 0, savedTokens: 0 };
  }

  let foldedCount = 0;
  let savedTokens = 0;

  for (const toolMsg of candidates) {
    const handleHint =
      toolMsg.handleRefs.length > 0
        ? ` | handles: ${toolMsg.handleRefs.join(", ")} (still queryable via query_handle / exec_script)`
        : "";
    const stub = `[Folded ${toolMsg.toolName} output (~${toolMsg.tokenEstimate} tok)${handleHint}. Key findings already captured in subsequent assistant response.]`;
    const stubTokens = estimateTokens(stub);
    if (stubTokens < toolMsg.tokenEstimate) {
      toolMsg.foldedStub = stub;
      foldedCount++;
      savedTokens += toolMsg.tokenEstimate - stubTokens;
    }
  }

  return { foldedCount, savedTokens };
}

/**
 * Enforces hard context window budget when user selects a tight context window (e.g. 16K or 32K).
 * Step 1: Aggressively folds any remaining unfolded older tool outputs.
 * Step 2: If still above `maxPromptTokens`, drops oldest committed conversation turn groups
 *         from the projected view while keeping the audit ledger untouched.
 */
export function enforceWindowOnProjected(
  projected: ProjectedMessage[],
  fixedPrefixTokens: number,
  maxPromptTokens: number
): { messages: ProjectedMessage[]; droppedMessages: number } {
  const measureMsg = (m: ProjectedMessage): number => {
    if (m.role === "user") {
      const imgTok = m.images ? m.images.length * 650 : 0;
      return estimateTokens(m.content) + imgTok + 6;
    }
    if (m.role === "tool") {
      return estimateTokens(m.content) + 6;
    }
    const tcTok =
      m.toolCalls.length > 0 ? estimateTokens(stableStringify(m.toolCalls)) : 0;
    const thTok =
      m.thinking?.vendor === "deepseek"
        ? estimateTokens(m.thinking.reasoningContent)
        : m.thinking?.vendor === "anthropic"
          ? estimateTokens(m.thinking.thinking)
          : 0;
    return estimateTokens(m.text) + tcTok + thTok + 8;
  };

  let total =
    fixedPrefixTokens + projected.reduce((sum, m) => sum + measureMsg(m), 0);
  if (total <= maxPromptTokens || projected.length <= 2) {
    return { messages: projected, droppedMessages: 0 };
  }

  // Drop whole leading user-turn groups until under budget (always preserving at least the latest user turn)
  let lastUserIdx = projected.length - 1;
  while (lastUserIdx > 0 && projected[lastUserIdx]!.role !== "user") {
    lastUserIdx--;
  }

  let startIdx = 0;
  while (total > maxPromptTokens && startIdx < lastUserIdx) {
    // Advance startIdx to the next `user` boundary so tool_call / tool_result pairs are never orphaned
    total -= measureMsg(projected[startIdx]!);
    startIdx++;
    while (startIdx < lastUserIdx && projected[startIdx]!.role !== "user") {
      total -= measureMsg(projected[startIdx]!);
      startIdx++;
    }
  }

  return {
    messages: startIdx > 0 ? projected.slice(startIdx) : projected,
    droppedMessages: startIdx,
  };
}

/**
 * Projects the canonical session ledger into the cache-aligned message sequence
 * sent to commercial LLM drivers.
 */
export function projectToLlmMessages(
  history: AgentMessage[]
): ProjectedMessage[] {
  const projected: ProjectedMessage[] = [];
  // Keep ephemeral screenshots ONLY on the single latest user message (never accumulate stale images!)
  let latestUserIdx = -1;
  for (let i = history.length - 1; i >= 0; i--) {
    if (history[i]!.role === "user") {
      latestUserIdx = i;
      break;
    }
  }

  for (let i = 0; i < history.length; i++) {
    const msg = history[i]!;
    if (msg.role === "user") {
      const content = msg.injectedToolSignatures
        ? `${msg.text}\n\n<available_business_apis>\n${msg.injectedToolSignatures}\n</available_business_apis>`
        : msg.text;
      const keepImages =
        i === latestUserIdx && msg.images && msg.images.length > 0
          ? [msg.images[msg.images.length - 1]!]
          : undefined;
      projected.push({
        role: "user",
        content,
        ...(keepImages ? { images: keepImages } : {}),
      });
    } else if (msg.role === "assistant") {
      projected.push({
        role: "assistant",
        thinking: msg.committed ? undefined : msg.thinking,
        text: msg.text,
        toolCalls: msg.toolCalls,
      });
    } else if (msg.role === "tool") {
      projected.push({
        role: "tool",
        toolCallId: msg.toolCallId,
        toolName: msg.toolName,
        content: msg.foldedStub ?? msg.content,
        isError: msg.isError,
      });
    }
  }

  return projected;
}
