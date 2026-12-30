import {
  estimateTokens,
  sortValueKeys,
  stableStringify,
} from "../ir/stable-json.js";
import type { CanonicalToolCall, ProjectedMessage } from "../ir/types.js";
import { parseSseStream } from "./sse.js";
import type {
  DriverGenerateRequest,
  DriverGenerateResponse,
  LlmDriver,
} from "./types.js";

export interface DeepSeekDriverConfig {
  apiKey: string;
  /** Defaults to official DeepSeek endpoint: https://api.deepseek.com/v1 */
  baseUrl?: string;
  /** Defaults to "deepseek-chat" with dynamic `thinking: { type: "enabled" | "disabled" }` */
  model?: string;
  dynamicThinkingToggle?: boolean;
}

export class DeepSeekOfficialDriver implements LlmDriver {
  readonly name: string;
  readonly vendor = "deepseek" as const;
  private readonly apiKey: string;
  private readonly baseUrl: string;
  private readonly model: string;
  private readonly dynamicThinkingToggle: boolean;

  constructor(cfg: DeepSeekDriverConfig) {
    this.apiKey = cfg.apiKey;
    this.baseUrl = (cfg.baseUrl ?? "https://api.deepseek.com/v1").replace(
      /\/$/,
      ""
    );
    this.model = cfg.model ?? "deepseek-chat";
    this.dynamicThinkingToggle =
      cfg.dynamicThinkingToggle ?? this.model !== "deepseek-reasoner";
    this.name = `deepseek-official/${this.model}`;
  }

  async generate(req: DriverGenerateRequest): Promise<DriverGenerateResponse> {
    const t0 = performance.now();
    const useStream = Boolean(req.onStreamDelta);

    const hasActiveLoopThinking = req.messages.some(
      (m) => m.role === "assistant" && m.thinking?.vendor === "deepseek"
    );
    const enableThinking =
      this.model === "deepseek-reasoner" ||
      hasActiveLoopThinking ||
      req.effort !== "off";

    const wireMessages = this.buildWireMessages(
      req.systemPrompt,
      req.messages,
      enableThinking
    );

    const wireTools = req.frozenTools.map((t) => ({
      type: "function",
      function: {
        name: t.name,
        description: t.description,
        parameters: sortValueKeys(t.inputSchema),
      },
    }));

    // DeepSeek Official API only has a binary thinking toggle (`enabled` | `disabled`) and ignores
    // soft effort hints. Both `reasoning_content` and visible output/tool_calls share `max_tokens`.
    // Setting 16,384 in `Balanced` truncated deepseek-flash mid-thought (16,384 think / 0 output!).
    // Always give thinking mode >= 32,768 tokens (verified safe on DeepSeek API).
    const defaultMaxTokens = enableThinking ? 32_768 : 16_384;

    const payload: Record<string, unknown> = {
      model: this.model,
      messages: wireMessages,
      tools: wireTools,
      max_tokens: req.maxOutputTokens ?? defaultMaxTokens,
      stream: useStream,
    };

    if (useStream) {
      payload.stream_options = { include_usage: true };
    }
    if (this.dynamicThinkingToggle) {
      payload.thinking = { type: enableThinking ? "enabled" : "disabled" };
    }
    if (!enableThinking) {
      payload.temperature = 0;
    }

    const res = await fetch(`${this.baseUrl}/chat/completions`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${this.apiKey}`,
      },
      body: JSON.stringify(payload),
      signal: req.signal,
    });

    if (!res.ok) {
      const errBody = await res.text();
      throw new Error(
        `DeepSeek API error (${res.status} ${res.statusText}): ${errBody}`
      );
    }

    if (useStream && res.body) {
      return this.consumeStream(res.body, t0, req);
    }

    const data = (await res.json()) as Record<string, unknown>;
    return this.parseNonStreamResponse(data, t0);
  }

  private async consumeStream(
    body: ReadableStream<Uint8Array>,
    t0: number,
    req: DriverGenerateRequest
  ): Promise<DriverGenerateResponse> {
    let text = "";
    let reasoning = "";
    let rawModel = this.model;
    let finishReason: string | undefined;
    let usageObj: Record<string, unknown> = {};
    const toolAcc = new Map<
      number,
      { id: string; name: string; argsText: string }
    >();

    for await (const frame of parseSseStream(body, req.signal)) {
      if (frame.data === "[DONE]") break;
      let chunk: Record<string, unknown>;
      try {
        chunk = JSON.parse(frame.data) as Record<string, unknown>;
      } catch {
        continue;
      }

      if (typeof chunk.model === "string") rawModel = chunk.model;
      if (chunk.usage && typeof chunk.usage === "object") {
        usageObj = chunk.usage as Record<string, unknown>;
      }

      const choices = chunk.choices as Array<Record<string, unknown>> | undefined;
      const choice0 = choices?.[0] ?? {};
      if (typeof choice0.finish_reason === "string" && choice0.finish_reason) {
        finishReason = choice0.finish_reason;
      }
      const delta = (choice0.delta ?? {}) as Record<string, unknown>;

      if (
        typeof delta.reasoning_content === "string" &&
        delta.reasoning_content.length > 0
      ) {
        reasoning += delta.reasoning_content;
        req.onStreamDelta?.({
          kind: "thinking_delta",
          text: delta.reasoning_content,
        });
      }

      if (typeof delta.content === "string" && delta.content.length > 0) {
        text += delta.content;
        req.onStreamDelta?.({
          kind: "text_delta",
          text: delta.content,
        });
      }

      if (Array.isArray(delta.tool_calls)) {
        for (const tc of delta.tool_calls as Array<Record<string, unknown>>) {
          const idx = Number(tc.index ?? 0);
          let entry = toolAcc.get(idx);
          if (!entry) {
            entry = { id: `call_${idx}`, name: "", argsText: "" };
            toolAcc.set(idx, entry);
          }
          if (typeof tc.id === "string" && tc.id) entry.id = tc.id;
          const fn = (tc.function ?? {}) as Record<string, unknown>;
          if (typeof fn.name === "string" && fn.name) entry.name += fn.name;
          const argsDelta =
            typeof fn.arguments === "string" ? fn.arguments : "";
          if (argsDelta) entry.argsText += argsDelta;

          req.onStreamDelta?.({
            kind: "tool_call_delta",
            index: idx,
            id: entry.id,
            name: entry.name || undefined,
            argsDelta,
          });
        }
      }
    }

    const latencyMs = Math.round(performance.now() - t0);
    const toolCalls: CanonicalToolCall[] = Array.from(toolAcc.entries())
      .sort(([a], [b]) => a - b)
      .map(([, v]) => {
        let parsedArgs: Record<string, unknown> = {};
        try {
          parsedArgs = JSON.parse(v.argsText || "{}") as Record<string, unknown>;
        } catch {
          parsedArgs = {
            _parseError: `Malformed or truncated JSON tool arguments (finish_reason=${finishReason ?? "unknown"}, length=${v.argsText.length}). Write large artifacts across modular files.`,
            _rawPreview: v.argsText.slice(0, 200),
          };
        }
        return { id: v.id, name: v.name, args: parsedArgs };
      });

    return {
      thinking: reasoning
        ? { vendor: "deepseek", reasoningContent: reasoning }
        : undefined,
      text,
      toolCalls,
      usage: this.extractUsage(usageObj, reasoning, text, toolCalls, latencyMs),
      rawModel,
      finishReason,
    };
  }

  private parseNonStreamResponse(
    data: Record<string, unknown>,
    t0: number
  ): DriverGenerateResponse {
    const latencyMs = Math.round(performance.now() - t0);
    const choices = data.choices as Array<Record<string, unknown>> | undefined;
    const choice0 = choices?.[0] ?? {};
    const finishReason =
      typeof choice0.finish_reason === "string"
        ? choice0.finish_reason
        : undefined;
    const message = (choice0.message ?? {}) as Record<string, unknown>;

    const text = typeof message.content === "string" ? message.content : "";
    const reasoningContent =
      typeof message.reasoning_content === "string"
        ? message.reasoning_content
        : undefined;

    const rawToolCalls =
      (message.tool_calls as Array<Record<string, unknown>> | undefined) ?? [];
    const toolCalls: CanonicalToolCall[] = rawToolCalls.map((tc, idx) => {
      const fn = (tc.function ?? {}) as Record<string, unknown>;
      const argStr = typeof fn.arguments === "string" ? fn.arguments : "{}";
      let parsedArgs: Record<string, unknown> = {};
      try {
        parsedArgs = JSON.parse(argStr) as Record<string, unknown>;
      } catch {
        parsedArgs = { _raw: argStr };
      }
      return {
        id: typeof tc.id === "string" ? tc.id : `call_${idx}`,
        name: String(fn.name ?? ""),
        args: parsedArgs,
      };
    });

    const usageObj = (data.usage ?? {}) as Record<string, unknown>;
    return {
      thinking: reasoningContent
        ? { vendor: "deepseek", reasoningContent }
        : undefined,
      text,
      toolCalls,
      usage: this.extractUsage(
        usageObj,
        reasoningContent,
        text,
        toolCalls,
        latencyMs
      ),
      rawModel: typeof data.model === "string" ? data.model : this.model,
      finishReason,
    };
  }

  private extractUsage(
    usageObj: Record<string, unknown>,
    reasoningContent: string | undefined,
    text: string,
    toolCalls: CanonicalToolCall[],
    latencyMs: number
  ) {
    const promptDetails = (usageObj.prompt_tokens_details ?? {}) as Record<
      string,
      unknown
    >;
    const completionDetails = (usageObj.completion_tokens_details ??
      {}) as Record<string, unknown>;

    const inputTokens = Number(usageObj.prompt_tokens ?? 0);
    const cachedInputTokens = Number(
      usageObj.prompt_cache_hit_tokens ?? promptDetails.cached_tokens ?? 0
    );
    const fallbackOut =
      estimateTokens(text) +
      (toolCalls.length > 0 ? estimateTokens(stableStringify(toolCalls)) : 0);
    const reasoningEst = reasoningContent ? estimateTokens(reasoningContent) : 0;
    const totalCompletionTokens = Number(
      usageObj.completion_tokens ?? fallbackOut + reasoningEst
    );
    const reasoningOutputTokens =
      completionDetails.reasoning_tokens !== undefined
        ? Number(completionDetails.reasoning_tokens)
        : reasoningEst;
    const outputTokens = Math.max(
      0,
      totalCompletionTokens - reasoningOutputTokens
    );

    return {
      inputTokens,
      cachedInputTokens,
      cacheWriteInputTokens: 0,
      outputTokens,
      reasoningOutputTokens,
      latencyMs,
    };
  }

  private buildWireMessages(
    systemPrompt: string,
    messages: ProjectedMessage[],
    thinkingActive: boolean
  ): Array<Record<string, unknown>> {
    const out: Array<Record<string, unknown>> = [
      { role: "system", content: systemPrompt },
    ];

    for (const msg of messages) {
      if (msg.role === "user") {
        out.push({ role: "user", content: msg.content });
      } else if (msg.role === "assistant") {
        const entry: Record<string, unknown> = {
          role: "assistant",
          content: msg.text || "",
        };
        if (msg.thinking?.vendor === "deepseek") {
          entry.reasoning_content = msg.thinking.reasoningContent;
        } else if (thinkingActive && msg.toolCalls.length > 0) {
          entry.reasoning_content = "";
        }
        if (msg.toolCalls.length > 0) {
          entry.tool_calls = msg.toolCalls.map((tc) => ({
            id: tc.id,
            type: "function",
            function: {
              name: tc.name,
              arguments: stableStringify(tc.args),
            },
          }));
        }
        out.push(entry);
      } else if (msg.role === "tool") {
        out.push({
          role: "tool",
          tool_call_id: msg.toolCallId,
          content: msg.content,
        });
      }
    }

    return out;
  }
}
