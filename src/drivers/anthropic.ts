import { estimateTokens, sortValueKeys } from "../ir/stable-json.js";
import type {
  CanonicalToolCall,
  EffortLevel,
  ProjectedMessage,
  VendorThinkingBlock,
} from "../ir/types.js";
import { parseSseStream } from "./sse.js";
import type {
  DriverGenerateRequest,
  DriverGenerateResponse,
  LlmDriver,
} from "./types.js";

export interface OpenCodeClaudeDriverConfig {
  apiKey: string;
  baseUrl?: string;
  model?: string;
  anthropicVersion?: string;
  highThinkingBudget?: number;
  lowThinkingBudget?: number;
}

export class OpenCodeClaudeDriver implements LlmDriver {
  readonly name: string;
  readonly vendor = "anthropic" as const;
  private readonly apiKey: string;
  private readonly baseUrl: string;
  private readonly model: string;
  private readonly anthropicVersion: string;
  private readonly highBudget: number;
  private readonly lowBudget: number;

  constructor(cfg: OpenCodeClaudeDriverConfig) {
    this.apiKey = cfg.apiKey;
    this.baseUrl = (cfg.baseUrl ?? "https://opencode.ai/zen/v1").replace(
      /\/$/,
      ""
    );
    this.model = cfg.model ?? "claude-sonnet-4-5";
    this.anthropicVersion = cfg.anthropicVersion ?? "2023-06-01";
    this.highBudget = Math.max(1024, cfg.highThinkingBudget ?? 4096);
    this.lowBudget = Math.max(1024, cfg.lowThinkingBudget ?? 1024);
    this.name = `opencode-claude/${this.model}`;
  }

  async generate(req: DriverGenerateRequest): Promise<DriverGenerateResponse> {
    const t0 = performance.now();
    const useStream = Boolean(req.onStreamDelta);

    const wireTools = req.frozenTools.map((t, idx) => {
      const entry: Record<string, unknown> = {
        name: t.name,
        description: t.description,
        input_schema: sortValueKeys(t.inputSchema),
      };
      if (idx === req.frozenTools.length - 1) {
        entry.cache_control = { type: "ephemeral" };
      }
      return entry;
    });

    const wireMessages = this.buildAnthropicMessages(req.messages);

    const hasUncommittedThinkingInLoop = req.messages.some(
      (m) =>
        m.role === "assistant" &&
        (m.thinking?.vendor === "anthropic" ||
          m.thinking?.vendor === "anthropic_redacted")
    );

    const thinkingBudget = this.resolveThinkingBudget(
      req.effort,
      hasUncommittedThinkingInLoop
    );

    const maxTokens = Math.max(
      req.maxOutputTokens ?? 16_384,
      thinkingBudget > 0 ? thinkingBudget + 12_288 : 8_192
    );

    const payload: Record<string, unknown> = {
      model: this.model,
      max_tokens: maxTokens,
      stream: useStream,
      system: [{ type: "text", text: req.systemPrompt }],
      tools: wireTools,
      messages: wireMessages,
    };

    if (thinkingBudget > 0) {
      payload.thinking = {
        type: "enabled",
        budget_tokens: thinkingBudget,
      };
    } else {
      payload.temperature = 0;
    }

    const res = await fetch(`${this.baseUrl}/messages`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${this.apiKey}`,
        "x-api-key": this.apiKey,
        "anthropic-version": this.anthropicVersion,
      },
      body: JSON.stringify(payload),
      signal: req.signal,
    });

    if (!res.ok) {
      const errText = await res.text();
      throw new Error(
        `OpenCode Claude /messages error (${res.status} ${res.statusText}): ${errText}`
      );
    }

    if (useStream && res.body) {
      return this.consumeAnthropicStream(res.body, t0, req);
    }

    const data = (await res.json()) as Record<string, unknown>;
    return this.parseNonStreamResponse(data, t0);
  }

  private async consumeAnthropicStream(
    body: ReadableStream<Uint8Array>,
    t0: number,
    req: DriverGenerateRequest
  ): Promise<DriverGenerateResponse> {
    let rawModel = this.model;
    let uncachedInput = 0;
    let cacheRead = 0;
    let cacheWrite = 0;
    let totalOutput = 0;

    let thinkingText = "";
    let thinkingSignature = "";
    let redactedData: string | undefined;
    const textParts: string[] = [];
    const blocksByIndex = new Map<
      number,
      | { kind: "thinking" }
      | { kind: "text"; buf: string }
      | { kind: "tool_use"; toolIdx: number; id: string; name: string; jsonBuf: string }
    >();
    let toolCounter = 0;

    for await (const frame of parseSseStream(body, req.signal)) {
      if (frame.data === "[DONE]") break;
      let ev: Record<string, unknown>;
      try {
        ev = JSON.parse(frame.data) as Record<string, unknown>;
      } catch {
        continue;
      }

      const evType = frame.event ?? String(ev.type ?? "");

      if (evType === "message_start") {
        const msg = (ev.message ?? {}) as Record<string, unknown>;
        if (typeof msg.model === "string") rawModel = msg.model;
        const u = (msg.usage ?? {}) as Record<string, unknown>;
        uncachedInput = Number(u.input_tokens ?? uncachedInput);
        cacheRead = Number(u.cache_read_input_tokens ?? cacheRead);
        cacheWrite = Number(u.cache_creation_input_tokens ?? cacheWrite);
      } else if (evType === "content_block_start") {
        const idx = Number(ev.index ?? 0);
        const cb = (ev.content_block ?? {}) as Record<string, unknown>;
        if (cb.type === "thinking") {
          blocksByIndex.set(idx, { kind: "thinking" });
          if (typeof cb.thinking === "string" && cb.thinking) {
            thinkingText += cb.thinking;
            req.onStreamDelta?.({ kind: "thinking_delta", text: cb.thinking });
          }
        } else if (cb.type === "redacted_thinking") {
          redactedData = String(cb.data ?? "");
        } else if (cb.type === "text") {
          const init = typeof cb.text === "string" ? cb.text : "";
          blocksByIndex.set(idx, { kind: "text", buf: init });
          if (init) req.onStreamDelta?.({ kind: "text_delta", text: init });
        } else if (cb.type === "tool_use") {
          const tIdx = toolCounter++;
          const id = String(cb.id ?? `toolu_${tIdx}`);
          const name = String(cb.name ?? "");
          blocksByIndex.set(idx, {
            kind: "tool_use",
            toolIdx: tIdx,
            id,
            name,
            jsonBuf: "",
          });
          req.onStreamDelta?.({
            kind: "tool_call_delta",
            index: tIdx,
            id,
            name,
            argsDelta: "",
          });
        }
      } else if (evType === "content_block_delta") {
        const idx = Number(ev.index ?? 0);
        const delta = (ev.delta ?? {}) as Record<string, unknown>;
        const dType = String(delta.type ?? "");
        const block = blocksByIndex.get(idx);

        if (dType === "thinking_delta" && typeof delta.thinking === "string") {
          thinkingText += delta.thinking;
          req.onStreamDelta?.({
            kind: "thinking_delta",
            text: delta.thinking,
          });
        } else if (
          dType === "signature_delta" &&
          typeof delta.signature === "string"
        ) {
          thinkingSignature += delta.signature;
        } else if (dType === "text_delta" && typeof delta.text === "string") {
          if (block && block.kind === "text") {
            block.buf += delta.text;
          }
          req.onStreamDelta?.({ kind: "text_delta", text: delta.text });
        } else if (
          dType === "input_json_delta" &&
          typeof delta.partial_json === "string"
        ) {
          if (block && block.kind === "tool_use") {
            block.jsonBuf += delta.partial_json;
            req.onStreamDelta?.({
              kind: "tool_call_delta",
              index: block.toolIdx,
              id: block.id,
              name: block.name,
              argsDelta: delta.partial_json,
            });
          }
        }
      } else if (evType === "message_delta") {
        const u = (ev.usage ?? {}) as Record<string, unknown>;
        if (u.output_tokens !== undefined) {
          totalOutput = Number(u.output_tokens);
        }
      }
    }

    const latencyMs = Math.round(performance.now() - t0);
    const toolCalls: CanonicalToolCall[] = [];

    for (const [, b] of Array.from(blocksByIndex.entries()).sort(
      ([a], [c]) => a - c
    )) {
      if (b.kind === "text") {
        textParts.push(b.buf);
      } else if (b.kind === "tool_use") {
        let args: Record<string, unknown> = {};
        try {
          args = JSON.parse(b.jsonBuf || "{}") as Record<string, unknown>;
        } catch {
          args = {};
        }
        toolCalls.push({ id: b.id, name: b.name, args });
      }
    }

    let thinkingBlock: VendorThinkingBlock | undefined;
    if (thinkingText || thinkingSignature) {
      thinkingBlock = {
        vendor: "anthropic",
        thinking: thinkingText,
        signature: thinkingSignature,
      };
    } else if (redactedData !== undefined) {
      thinkingBlock = { vendor: "anthropic_redacted", data: redactedData };
    }

    const reasoningEst = estimateTokens(thinkingText);
    const finalText = textParts.join("\n").trim();
    const resolvedOut =
      totalOutput > 0
        ? totalOutput
        : reasoningEst + estimateTokens(finalText);
    const reasoningOutputTokens = Math.min(resolvedOut, reasoningEst);

    return {
      thinking: thinkingBlock,
      text: finalText,
      toolCalls,
      usage: {
        inputTokens: uncachedInput + cacheRead + cacheWrite,
        cachedInputTokens: cacheRead,
        cacheWriteInputTokens: cacheWrite,
        outputTokens: Math.max(0, resolvedOut - reasoningOutputTokens),
        reasoningOutputTokens,
        latencyMs,
      },
      rawModel,
    };
  }

  private parseNonStreamResponse(
    data: Record<string, unknown>,
    t0: number
  ): DriverGenerateResponse {
    const latencyMs = Math.round(performance.now() - t0);
    const contentBlocks =
      (data.content as Array<Record<string, unknown>> | undefined) ?? [];

    let thinkingBlock: VendorThinkingBlock | undefined;
    let reasoningTokensEst = 0;
    const textParts: string[] = [];
    const toolCalls: CanonicalToolCall[] = [];

    for (const block of contentBlocks) {
      if (block.type === "thinking") {
        const thinkingText = String(block.thinking ?? "");
        const signature = String(block.signature ?? "");
        thinkingBlock = {
          vendor: "anthropic",
          thinking: thinkingText,
          signature,
        };
        reasoningTokensEst += estimateTokens(thinkingText);
      } else if (block.type === "redacted_thinking") {
        thinkingBlock = {
          vendor: "anthropic_redacted",
          data: String(block.data ?? ""),
        };
      } else if (block.type === "text") {
        textParts.push(String(block.text ?? ""));
      } else if (block.type === "tool_use") {
        toolCalls.push({
          id: String(block.id ?? `toolu_${toolCalls.length}`),
          name: String(block.name ?? ""),
          args:
            block.input && typeof block.input === "object"
              ? (block.input as Record<string, unknown>)
              : {},
        });
      }
    }

    const usage = (data.usage ?? {}) as Record<string, unknown>;
    const uncachedInput = Number(usage.input_tokens ?? 0);
    const cacheRead = Number(usage.cache_read_input_tokens ?? 0);
    const cacheWrite = Number(usage.cache_creation_input_tokens ?? 0);
    const totalOutput = Number(usage.output_tokens ?? 0);
    const reasoningOutputTokens = Math.min(totalOutput, reasoningTokensEst);
    const visibleOutputTokens = Math.max(
      0,
      totalOutput - reasoningOutputTokens
    );

    return {
      thinking: thinkingBlock,
      text: textParts.join("\n").trim(),
      toolCalls,
      usage: {
        inputTokens: uncachedInput + cacheRead + cacheWrite,
        cachedInputTokens: cacheRead,
        cacheWriteInputTokens: cacheWrite,
        outputTokens: visibleOutputTokens,
        reasoningOutputTokens,
        latencyMs,
      },
      rawModel: typeof data.model === "string" ? data.model : this.model,
    };
  }

  private resolveThinkingBudget(
    effort: EffortLevel,
    mustKeepThinkingEnabled: boolean
  ): number {
    if (effort === "high") return this.highBudget;
    if (effort === "low") return this.lowBudget;
    return mustKeepThinkingEnabled ? this.lowBudget : 0;
  }

  private buildAnthropicMessages(
    messages: ProjectedMessage[]
  ): Array<{
    role: "user" | "assistant";
    content: Array<Record<string, unknown>>;
  }> {
    const out: Array<{
      role: "user" | "assistant";
      content: Array<Record<string, unknown>>;
    }> = [];

    for (const msg of messages) {
      if (msg.role === "user") {
        const blocks: Array<Record<string, unknown>> = [
          {
            type: "text",
            text: msg.content,
          },
        ];
        if (msg.images && msg.images.length > 0) {
          for (const img of msg.images) {
            blocks.push({
              type: "image",
              source: {
                type: "base64",
                media_type: img.mimeType,
                data: img.dataBase64,
              },
            });
          }
        }
        const prev = out[out.length - 1];
        if (prev && prev.role === "user") {
          prev.content.push(...blocks);
        } else {
          out.push({ role: "user", content: blocks });
        }
      } else if (msg.role === "tool") {
        const block: Record<string, unknown> = {
          type: "tool_result",
          tool_use_id: msg.toolCallId,
          content: msg.content,
          ...(msg.isError ? { is_error: true } : {}),
        };
        const prev = out[out.length - 1];
        if (prev && prev.role === "user") {
          prev.content.push(block);
        } else {
          out.push({ role: "user", content: [block] });
        }
      } else if (msg.role === "assistant") {
        const blocks: Array<Record<string, unknown>> = [];
        if (msg.thinking?.vendor === "anthropic") {
          blocks.push({
            type: "thinking",
            thinking: msg.thinking.thinking,
            signature: msg.thinking.signature,
          });
        } else if (msg.thinking?.vendor === "anthropic_redacted") {
          blocks.push({
            type: "redacted_thinking",
            data: msg.thinking.data,
          });
        }
        if (msg.text) {
          blocks.push({ type: "text", text: msg.text });
        }
        for (const tc of msg.toolCalls) {
          blocks.push({
            type: "tool_use",
            id: tc.id,
            name: tc.name,
            input: sortValueKeys(tc.args),
          });
        }
        if (blocks.length === 0) {
          blocks.push({ type: "text", text: "..." });
        }
        out.push({ role: "assistant", content: blocks });
      }
    }

    const userMsgIndices: number[] = [];
    for (let i = 0; i < out.length; i++) {
      if (out[i]!.role === "user") userMsgIndices.push(i);
    }
    for (const idx of userMsgIndices.slice(-2)) {
      const blocks = out[idx]!.content;
      const lastBlock = blocks[blocks.length - 1];
      if (lastBlock) {
        lastBlock.cache_control = { type: "ephemeral" };
      }
    }

    return out;
  }
}
