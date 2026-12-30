import {
  estimateTokens,
  sortValueKeys,
  stableStringify,
} from "../ir/stable-json.js";
import type { CanonicalToolCall, EffortLevel } from "../ir/types.js";
import { parseSseStream } from "./sse.js";
import type {
  DriverGenerateRequest,
  DriverGenerateResponse,
  LlmDriver,
} from "./types.js";

export interface OpenCodeMultiVendorConfig {
  apiKey: string;
  baseUrl?: string;
  model: string;
  protocol?: "chat-completions" | "responses";
  supportsReasoningEffort?: boolean;
}

function mapEffortToOpenAI(effort: EffortLevel): "high" | "medium" | "low" {
  if (effort === "high") return "high";
  return "low";
}

export class OpenCodeMultiVendorDriver implements LlmDriver {
  readonly name: string;
  readonly vendor = "openai" as const;
  private readonly apiKey: string;
  private readonly baseUrl: string;
  private readonly model: string;
  private readonly protocol: "chat-completions" | "responses";
  private readonly supportsReasoningEffort: boolean;

  constructor(cfg: OpenCodeMultiVendorConfig) {
    this.apiKey = cfg.apiKey;
    this.baseUrl = (cfg.baseUrl ?? "https://opencode.ai/zen/v1").replace(
      /\/$/,
      ""
    );
    this.model = cfg.model;
    this.protocol = cfg.protocol ?? "chat-completions";
    this.supportsReasoningEffort = cfg.supportsReasoningEffort ?? true;
    this.name = `opencode-${this.protocol}/${this.model}`;
  }

  async generate(req: DriverGenerateRequest): Promise<DriverGenerateResponse> {
    if (this.protocol === "responses") {
      return this.generateViaResponsesApi(req);
    }
    return this.generateViaChatCompletions(req);
  }

  private async generateViaChatCompletions(
    req: DriverGenerateRequest
  ): Promise<DriverGenerateResponse> {
    const t0 = performance.now();
    const useStream = Boolean(req.onStreamDelta);

    const messages: Array<Record<string, unknown>> = [
      { role: "system", content: req.systemPrompt },
    ];
    for (const msg of req.messages) {
      if (msg.role === "user") {
        if (msg.images && msg.images.length > 0) {
          const parts: Array<Record<string, unknown>> = [
            { type: "text", text: msg.content },
            ...msg.images.map((img) => ({
              type: "image_url",
              image_url: {
                url: `data:${img.mimeType};base64,${img.dataBase64}`,
                detail: "low",
              },
            })),
          ];
          messages.push({ role: "user", content: parts });
        } else {
          messages.push({ role: "user", content: msg.content });
        }
      } else if (msg.role === "assistant") {
        const entry: Record<string, unknown> = {
          role: "assistant",
          content: msg.text || null,
        };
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
        messages.push(entry);
      } else if (msg.role === "tool") {
        messages.push({
          role: "tool",
          tool_call_id: msg.toolCallId,
          content: msg.content,
        });
      }
    }

    const tools = req.frozenTools.map((t) => ({
      type: "function",
      function: {
        name: t.name,
        description: t.description,
        parameters: sortValueKeys(t.inputSchema),
      },
    }));

    const payload: Record<string, unknown> = {
      model: this.model,
      messages,
      tools,
      max_tokens: req.maxOutputTokens ?? 4096,
      stream: useStream,
    };

    if (useStream) {
      payload.stream_options = { include_usage: true };
    }
    if (this.supportsReasoningEffort) {
      payload.reasoning_effort = mapEffortToOpenAI(req.effort);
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
      throw new Error(
        `OpenCode /chat/completions error (${res.status}): ${await res.text()}`
      );
    }

    if (useStream && res.body) {
      let text = "";
      let reasoning = "";
      let rawModel = this.model;
      let usage: Record<string, unknown> = {};
      const toolAcc = new Map<
        number,
        { id: string; name: string; argsText: string }
      >();

      for await (const frame of parseSseStream(res.body, req.signal)) {
        if (frame.data === "[DONE]") break;
        let chunk: Record<string, unknown>;
        try {
          chunk = JSON.parse(frame.data) as Record<string, unknown>;
        } catch {
          continue;
        }
        if (typeof chunk.model === "string") rawModel = chunk.model;
        if (chunk.usage && typeof chunk.usage === "object") {
          usage = chunk.usage as Record<string, unknown>;
        }
        const delta = (
          (chunk.choices as Array<Record<string, unknown>> | undefined)?.[0]
            ?.delta ?? {}
        ) as Record<string, unknown>;

        const rChunk =
          typeof delta.reasoning_content === "string"
            ? delta.reasoning_content
            : typeof delta.reasoning === "string"
              ? delta.reasoning
              : "";
        if (rChunk) {
          reasoning += rChunk;
          req.onStreamDelta?.({ kind: "thinking_delta", text: rChunk });
        }
        if (typeof delta.content === "string" && delta.content) {
          text += delta.content;
          req.onStreamDelta?.({ kind: "text_delta", text: delta.content });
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
          let args: Record<string, unknown> = {};
          try {
            args = JSON.parse(v.argsText || "{}") as Record<string, unknown>;
          } catch {
            args = {};
          }
          return { id: v.id, name: v.name, args };
        });

      const promptDetails = (usage.prompt_tokens_details ?? {}) as Record<
        string,
        unknown
      >;
      const completionDetails = (usage.completion_tokens_details ??
        {}) as Record<string, unknown>;
      const inputTokens = Number(usage.prompt_tokens ?? 0);
      const cachedInputTokens = Number(promptDetails.cached_tokens ?? 0);
      const rEst = estimateTokens(reasoning);
      const totalOut = Number(
        usage.completion_tokens ?? estimateTokens(text) + rEst
      );
      const reasoningOutputTokens = Number(
        completionDetails.reasoning_tokens ?? rEst
      );

      return {
        text,
        toolCalls,
        usage: {
          inputTokens,
          cachedInputTokens,
          cacheWriteInputTokens: 0,
          outputTokens: Math.max(0, totalOut - reasoningOutputTokens),
          reasoningOutputTokens,
          latencyMs,
        },
        rawModel,
      };
    }

    const data = (await res.json()) as Record<string, unknown>;
    const latencyMs = Math.round(performance.now() - t0);
    const choice = (
      (data.choices as Array<Record<string, unknown>> | undefined)?.[0]
        ?.message ?? {}
    ) as Record<string, unknown>;

    const text = typeof choice.content === "string" ? choice.content : "";
    const rawToolCalls =
      (choice.tool_calls as Array<Record<string, unknown>> | undefined) ?? [];
    const toolCalls: CanonicalToolCall[] = rawToolCalls.map((tc, i) => {
      const fn = (tc.function ?? {}) as Record<string, unknown>;
      let args: Record<string, unknown> = {};
      try {
        args = JSON.parse(String(fn.arguments ?? "{}")) as Record<
          string,
          unknown
        >;
      } catch {
        args = {};
      }
      return {
        id: String(tc.id ?? `call_${i}`),
        name: String(fn.name ?? ""),
        args,
      };
    });

    const usage = (data.usage ?? {}) as Record<string, unknown>;
    const promptDetails = (usage.prompt_tokens_details ?? {}) as Record<
      string,
      unknown
    >;
    const completionDetails = (usage.completion_tokens_details ?? {}) as Record<
      string,
      unknown
    >;

    const inputTokens = Number(usage.prompt_tokens ?? 0);
    const cachedInputTokens = Number(promptDetails.cached_tokens ?? 0);
    const totalOut = Number(usage.completion_tokens ?? 0);
    const reasoningOutputTokens = Number(
      completionDetails.reasoning_tokens ?? 0
    );

    return {
      text,
      toolCalls,
      usage: {
        inputTokens,
        cachedInputTokens,
        cacheWriteInputTokens: 0,
        outputTokens: Math.max(0, totalOut - reasoningOutputTokens),
        reasoningOutputTokens,
        latencyMs,
      },
      rawModel: typeof data.model === "string" ? data.model : this.model,
    };
  }

  private async generateViaResponsesApi(
    req: DriverGenerateRequest
  ): Promise<DriverGenerateResponse> {
    const t0 = performance.now();
    const useStream = Boolean(req.onStreamDelta);

    const inputItems: Array<Record<string, unknown>> = [];
    for (const msg of req.messages) {
      if (msg.role === "user") {
        if (msg.images && msg.images.length > 0) {
          inputItems.push({
            role: "user",
            content: [
              { type: "input_text", text: msg.content },
              ...msg.images.map((img) => ({
                type: "input_image",
                image_url: `data:${img.mimeType};base64,${img.dataBase64}`,
              })),
            ],
          });
        } else {
          inputItems.push({ role: "user", content: msg.content });
        }
      } else if (msg.role === "assistant") {
        if (msg.thinking?.vendor === "openai" && msg.thinking.encryptedContent) {
          inputItems.push({
            type: "reasoning",
            id: msg.thinking.reasoningId,
            encrypted_content: msg.thinking.encryptedContent,
            summary: msg.thinking.summary
              ? [{ type: "summary_text", text: msg.thinking.summary }]
              : [],
          });
        }
        if (msg.text) {
          inputItems.push({ role: "assistant", content: msg.text });
        }
        for (const tc of msg.toolCalls) {
          inputItems.push({
            type: "function_call",
            call_id: tc.id,
            name: tc.name,
            arguments: stableStringify(tc.args),
          });
        }
      } else if (msg.role === "tool") {
        inputItems.push({
          type: "function_call_output",
          call_id: msg.toolCallId,
          output: msg.content,
        });
      }
    }

    const tools = req.frozenTools.map((t) => ({
      type: "function",
      name: t.name,
      description: t.description,
      parameters: sortValueKeys(t.inputSchema),
    }));

    const payload: Record<string, unknown> = {
      model: this.model,
      instructions: req.systemPrompt,
      input: inputItems,
      tools,
      store: false,
      stream: useStream,
      include: ["reasoning.encrypted_content"],
    };

    if (this.supportsReasoningEffort) {
      payload.reasoning = { effort: mapEffortToOpenAI(req.effort) };
    }

    const res = await fetch(`${this.baseUrl}/responses`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${this.apiKey}`,
      },
      body: JSON.stringify(payload),
      signal: req.signal,
    });

    if (!res.ok) {
      throw new Error(
        `OpenCode /responses error (${res.status}): ${await res.text()}`
      );
    }

    if (useStream && res.body) {
      let completedData: Record<string, unknown> | null = null;
      let streamedText = "";
      let toolIdx = 0;

      for await (const frame of parseSseStream(res.body, req.signal)) {
        if (frame.data === "[DONE]") break;
        let ev: Record<string, unknown>;
        try {
          ev = JSON.parse(frame.data) as Record<string, unknown>;
        } catch {
          continue;
        }
        const evType = frame.event ?? String(ev.type ?? "");
        if (
          evType === "response.reasoning_summary_text.delta" &&
          typeof ev.delta === "string"
        ) {
          req.onStreamDelta?.({ kind: "thinking_delta", text: ev.delta });
        } else if (
          evType === "response.output_text.delta" &&
          typeof ev.delta === "string"
        ) {
          streamedText += ev.delta;
          req.onStreamDelta?.({ kind: "text_delta", text: ev.delta });
        } else if (
          evType === "response.function_call_arguments.delta" &&
          typeof ev.delta === "string"
        ) {
          req.onStreamDelta?.({
            kind: "tool_call_delta",
            index: Number(ev.output_index ?? toolIdx++),
            argsDelta: ev.delta,
          });
        } else if (
          evType === "response.completed" &&
          ev.response &&
          typeof ev.response === "object"
        ) {
          completedData = ev.response as Record<string, unknown>;
        }
      }

      if (completedData) {
        return this.parseResponsesPayload(completedData, t0);
      }
      return {
        text: streamedText,
        toolCalls: [],
        usage: {
          inputTokens: 0,
          cachedInputTokens: 0,
          cacheWriteInputTokens: 0,
          outputTokens: estimateTokens(streamedText),
          reasoningOutputTokens: 0,
          latencyMs: Math.round(performance.now() - t0),
        },
        rawModel: this.model,
      };
    }

    const data = (await res.json()) as Record<string, unknown>;
    return this.parseResponsesPayload(data, t0);
  }

  private parseResponsesPayload(
    data: Record<string, unknown>,
    t0: number
  ): DriverGenerateResponse {
    const latencyMs = Math.round(performance.now() - t0);
    const outputItems =
      (data.output as Array<Record<string, unknown>> | undefined) ?? [];
    const textParts: string[] = [];
    const toolCalls: CanonicalToolCall[] = [];
    let encryptedContent: string | undefined;
    let reasoningId: string | undefined;
    let summaryText: string | undefined;

    for (const item of outputItems) {
      if (item.type === "reasoning") {
        reasoningId = typeof item.id === "string" ? item.id : undefined;
        encryptedContent =
          typeof item.encrypted_content === "string"
            ? item.encrypted_content
            : undefined;
        const sumArr = item.summary as Array<Record<string, unknown>> | undefined;
        if (Array.isArray(sumArr)) {
          summaryText = sumArr
            .map((s) => (typeof s.text === "string" ? s.text : ""))
            .join("\n");
        }
      } else if (item.type === "message") {
        const contentArr =
          (item.content as Array<Record<string, unknown>> | undefined) ?? [];
        for (const c of contentArr) {
          if (c.type === "output_text" && typeof c.text === "string") {
            textParts.push(c.text);
          }
        }
      } else if (item.type === "function_call") {
        let args: Record<string, unknown> = {};
        try {
          args = JSON.parse(String(item.arguments ?? "{}")) as Record<
            string,
            unknown
          >;
        } catch {
          args = {};
        }
        toolCalls.push({
          id: String(item.call_id ?? item.id ?? `call_${toolCalls.length}`),
          name: String(item.name ?? ""),
          args,
        });
      }
    }

    const usage = (data.usage ?? {}) as Record<string, unknown>;
    const inDetails = (usage.input_tokens_details ?? {}) as Record<
      string,
      unknown
    >;
    const outDetails = (usage.output_tokens_details ?? {}) as Record<
      string,
      unknown
    >;

    const inputTokens = Number(usage.input_tokens ?? 0);
    const cachedInputTokens = Number(inDetails.cached_tokens ?? 0);
    const totalOut = Number(usage.output_tokens ?? 0);
    const reasoningOutputTokens = Number(outDetails.reasoning_tokens ?? 0);

    return {
      thinking: encryptedContent
        ? { vendor: "openai", reasoningId, encryptedContent, summary: summaryText }
        : undefined,
      text: textParts.join("\n").trim(),
      toolCalls,
      usage: {
        inputTokens,
        cachedInputTokens,
        cacheWriteInputTokens: 0,
        outputTokens: Math.max(0, totalOut - reasoningOutputTokens),
        reasoningOutputTokens,
        latencyMs,
      },
      rawModel: typeof data.model === "string" ? data.model : this.model,
    };
  }
}
