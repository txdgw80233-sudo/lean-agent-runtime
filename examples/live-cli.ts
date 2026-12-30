/**
 * Live CLI Runner for DeepSeek Official API & OpenCode (Claude / Multi-vendor).
 *
 * Usage (PowerShell):
 *   # Option A: DeepSeek Official API
 *   $env:DEEPSEEK_API_KEY="sk-..."
 *   npm run live -- "查一下昨天金额大于 1000 的退款异常订单，核对网关状态并统计 VIP 可重试总金额"
 *
 *   # Option B: Claude via OpenCode (Native Anthropic /messages endpoint with cache_control!)
 *   $env:PROVIDER="opencode-claude"
 *   $env:OPENCODE_API_KEY="..."
 *   $env:OPENCODE_BASE_URL="https://opencode.ai/zen/v1"
 *   $env:OPENCODE_MODEL="claude-sonnet-4-5"
 *   npm run live -- "查一下昨天金额大于 1000 的退款异常订单，核对网关状态并统计 VIP 可重试总金额"
 */

import { z } from "zod";
import {
  BusinessToolRegistry,
  DeepSeekOfficialDriver,
  LeanAgentSession,
  type LlmDriver,
  OpenCodeClaudeDriver,
  OpenCodeMultiVendorDriver,
} from "../src/index.js";

function createDemoBusinessTools(): BusinessToolRegistry {
  const reg = new BusinessToolRegistry();
  reg
    .register({
      id: "orders.listFailedRefunds",
      summary: "查询指定日期退款异常订单列表",
      tags: ["订单", "退款", "异常"],
      sideEffect: "read",
      returnTypeHint: "Array<{ id: string; uid: string; amount: number }>",
      inputSchema: z.object({ date: z.string() }),
      execute: async ({ date }) =>
        Array.from({ length: 40 }, (_, i) => ({
          id: `ORD-${100 + i}`,
          uid: `USR-${(i % 8) + 1}`,
          date,
          amount: (i + 1) * 60,
        })),
    })
    .register({
      id: "payment.queryGatewayStatus",
      summary: "查询支付网关流水及是否可自动重试",
      tags: ["支付", "网关", "重试"],
      sideEffect: "read",
      returnTypeHint: "{ orderId: string; canAutoRetry: boolean }",
      inputSchema: z.object({ orderId: z.string() }),
      execute: async ({ orderId }) => ({
        orderId,
        canAutoRetry: Number(orderId.split("-")[1]) % 2 === 1,
      }),
    })
    .register({
      id: "crm.getUserTier",
      summary: "查询客户 VIP 等级",
      tags: ["客户", "VIP", "CRM"],
      sideEffect: "read",
      returnTypeHint: "{ uid: string; tier: 'VIP' | 'STANDARD' }",
      inputSchema: z.object({ uid: z.string() }),
      execute: async ({ uid }) => ({
        uid,
        tier: Number(uid.split("-")[1]) <= 3 ? "VIP" : "STANDARD",
      }),
    });
  return reg;
}

function resolveDriverFromEnv(): LlmDriver {
  const provider = (process.env.PROVIDER ?? "deepseek").toLowerCase();

  if (provider === "opencode-claude") {
    const apiKey = process.env.OPENCODE_API_KEY;
    if (!apiKey) {
      throw new Error("Missing OPENCODE_API_KEY environment variable.");
    }
    return new OpenCodeClaudeDriver({
      apiKey,
      baseUrl: process.env.OPENCODE_BASE_URL ?? "https://opencode.ai/zen/v1",
      model: process.env.OPENCODE_MODEL ?? "claude-sonnet-4-5",
    });
  }

  if (provider === "opencode-other") {
    const apiKey = process.env.OPENCODE_API_KEY;
    if (!apiKey) {
      throw new Error("Missing OPENCODE_API_KEY environment variable.");
    }
    return new OpenCodeMultiVendorDriver({
      apiKey,
      baseUrl: process.env.OPENCODE_BASE_URL ?? "https://opencode.ai/zen/v1",
      model: process.env.OPENCODE_MODEL ?? "gpt-5",
      protocol:
        process.env.OPENCODE_PROTOCOL === "responses"
          ? "responses"
          : "chat-completions",
    });
  }

  const dsKey = process.env.DEEPSEEK_API_KEY;
  if (!dsKey) {
    throw new Error(
      "Missing DEEPSEEK_API_KEY (or set PROVIDER=opencode-claude with OPENCODE_API_KEY)."
    );
  }
  return new DeepSeekOfficialDriver({
    apiKey: dsKey,
    baseUrl: process.env.DEEPSEEK_BASE_URL ?? "https://api.deepseek.com/v1",
    model: process.env.DEEPSEEK_MODEL ?? "deepseek-chat",
  });
}

async function main(): Promise<void> {
  const prompt =
    process.argv.slice(2).join(" ") ||
    "查一下 2026-12-26 金额大于 1000 的退款异常订单，核对网关状态和 CRM 等级，统计 VIP 可自动重试的订单数量和总金额";

  const driver = resolveDriverFromEnv();
  const session = new LeanAgentSession({
    driver,
    registry: createDemoBusinessTools(),
    onEvent: (ev) => {
      if (ev.type === "llm_call_end") {
        console.log(
          `[LLM step #${ev.step} | effort=${ev.effort}] in=${ev.usage.inputTokens} (cached=${ev.usage.cachedInputTokens}) out=${ev.usage.outputTokens} think=${ev.usage.reasoningOutputTokens} (${ev.usage.latencyMs}ms)`
        );
      } else if (ev.type === "sandbox_rpc") {
        console.log(
          `  [QuickJS RPC] ${ev.toolId} (${ev.rawBytes}B kept in sandbox, ${ev.durationMs}ms)`
        );
      }
    },
  });

  console.log(`Using driver: ${driver.name}\nUser: ${prompt}\n`);
  const res = await session.runTurn(prompt);
  console.log("\nAssistant:\n" + res.answer);
  console.log("\nSession Metrics:", session.getMetricsSummary());
}

main().catch((err) => {
  console.error(err.message || err);
  process.exit(1);
});
