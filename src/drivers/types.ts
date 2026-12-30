import type {
  CanonicalToolCall,
  DriverStreamDelta,
  EffortLevel,
  ProjectedMessage,
  TurnUsageMetrics,
  VendorThinkingBlock,
} from "../ir/types.js";
import type { FrozenToolSchema } from "../tools/meta-tools.js";

export interface DriverGenerateRequest {
  systemPrompt: string;
  frozenTools: readonly FrozenToolSchema[];
  messages: ProjectedMessage[];
  effort: EffortLevel;
  maxOutputTokens?: number;
  signal?: AbortSignal;
  /** When provided, driver enables upstream SSE streaming and emits real-time token deltas */
  onStreamDelta?: (delta: DriverStreamDelta) => void;
}

export interface DriverGenerateResponse {
  thinking?: VendorThinkingBlock;
  text: string;
  toolCalls: CanonicalToolCall[];
  usage: TurnUsageMetrics;
  rawModel?: string;
  finishReason?: string;
}

export interface LlmDriver {
  readonly name: string;
  readonly vendor: "deepseek" | "anthropic" | "openai";
  generate(req: DriverGenerateRequest): Promise<DriverGenerateResponse>;
}
