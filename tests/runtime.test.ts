import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { z } from "zod";
import {
  BusinessToolRegistry,
  calculateUsageCost,
  commitActiveTurn,
  enforceWindowOnProjected,
  estimateTokens,
  extractLeanFileBlocks,
  fetchProviderModels,
  FROZEN_META_TOOLS,
  FROZEN_SYSTEM_PROMPT,
  HandleStore,
  jsonSchemaToCompactTs,
  LeanAgentSession,
  type LlmDriver,
  LocalToolRouter,
  maybeFoldWatermark,
  McpZeroBloatBridge,
  parseSseStream,
  projectToLlmMessages,
  QuickJSSandboxRunner,
  registerWorkspaceTools,
  resolveModelRateCard,
  resolveSafeWorkspacePath,
  runStaticSelfCheck,
  stableStringify,
  type AgentMessage,
  type DriverGenerateRequest,
  type DriverGenerateResponse,
} from "../src/index.js";
import { SessionStore } from "../src/server/session-store.js";

async function runAllTests(): Promise<void> {
  console.log("=== Running Lean Agent Runtime Verification Suite ===\n");

  // 1. Frozen Prefix Token Budget Check
  const frozenTokens =
    estimateTokens(FROZEN_SYSTEM_PROMPT) +
    estimateTokens(stableStringify(FROZEN_META_TOOLS));
  console.log(`[1/6] Frozen System + 5 Meta-Tools token footprint: ${frozenTokens} tokens`);
  assert.ok(
    frozenTokens < 1250,
    `Expected frozen prefix < 1250 tokens, got ${frozenTokens}`
  );

  // 2. Registry: Compact TS signature + snake_case <-> camelCase zero-token auto-alignment
  const registry = new BusinessToolRegistry();
  registry
    .register({
      id: "orders.list",
      summary: "查询订单列表，支持状态和日期过滤",
      tags: ["订单", "退款", "order", "refund"],
      sideEffect: "read",
      returnTypeHint: "Order[]",
      inputSchema: z.object({
        date: z.string(),
        status: z.enum(["paid", "refund_failed", "pending"]).optional(),
        minAmount: z.number().optional(),
      }),
      execute: async (args) => {
        return Array.from({ length: 60 }, (_, i) => ({
          id: `ORD-${1000 + i}`,
          date: args.date,
          status: args.status ?? "refund_failed",
          amount: (i + 1) * 35,
          customerName: `客户_${i}`,
          redundantNullField: null,
          emptyTrace: "",
        }));
      },
    })
    .register({
      id: "payment.checkGateway",
      summary: "核对支付网关真实流水状态",
      tags: ["支付", "网关", "流水", "payment"],
      sideEffect: "read",
      returnTypeHint: "{ orderId: string; gatewayCode: string; retryable: boolean }",
      inputSchema: z.object({
        orderId: z.string(),
      }),
      execute: async ({ orderId }) => ({
        orderId,
        gatewayCode: Number(orderId.split("-")[1]) % 2 === 0 ? "GW_TIMEOUT" : "CARD_CLOSED",
        retryable: Number(orderId.split("-")[1]) % 2 === 0,
      }),
    })
    .register({
      id: "feishu.sendWebhook",
      summary: "发送飞书机器人群消息汇总",
      tags: ["飞书", "通知", "群消息", "webhook"],
      sideEffect: "write",
      inputSchema: z.object({
        channel: z.string(),
        title: z.string(),
        itemCount: z.number(),
      }),
      execute: async (args) => ({ delivered: true, ...args }),
    })
    .register({
      id: "finance.batchExecuteRefund",
      summary: "直接触发财务批量打款退款（高危写操作）",
      tags: ["财务", "打款", "批量退款"],
      sideEffect: "critical",
      inputSchema: z.object({
        orderIds: z.array(z.string()),
      }),
      execute: async ({ orderIds }) => ({ executedCount: orderIds.length }),
    });

  // Register 20 extra unrelated business tools to test BM25 precision
  for (let i = 1; i <= 20; i++) {
    registry.register({
      id: `erp.module${i}.syncInventory`,
      summary: `同步仓库库存模块 #${i}`,
      tags: ["仓库", "库存", "ERP"],
      sideEffect: "read",
      inputSchema: z.object({ warehouseId: z.string() }),
      execute: async () => ({ ok: true }),
    });
  }

  // Test snake_case `order_id` auto-aligned to `orderId` without error!
  const alignedRes = await registry.validateAndExecute("payment.checkGateway", {
    order_id: "ORD-1002",
  });
  assert.deepEqual(alignedRes.result, {
    orderId: "ORD-1002",
    gatewayCode: "GW_TIMEOUT",
    retryable: true,
  });
  console.log("[2/6] Zod compact TS generation & zero-token snake_case -> camelCase auto-repair passed");

  // 3. Bilingual BM25 Turn-0 Router (<2ms)
  const router = new LocalToolRouter(registry);
  const t0 = performance.now();
  const routed = router.buildTurnZeroHint(
    "帮我查一下昨天退款失败的订单，核对支付网关状态后发飞书通知",
    4
  );
  const routeMs = performance.now() - t0;
  assert.ok(routed.matchedIds.includes("orders.list"));
  assert.ok(routed.matchedIds.includes("payment.checkGateway"));
  assert.ok(routed.matchedIds.includes("feishu.sendWebhook"));
  console.log(
    `[3/6] Bilingual BM25 Turn-0 router matched [${routed.matchedIds.join(", ")}] out of 24 tools in ${routeMs.toFixed(2)}ms`
  );

  // 4. HandleStore automatic offloading + QuickJS Micro-Sandbox concurrent RPC
  const handles = new HandleStore({ maxInlineTokens: 400 });
  const bigOrders = await registry.validateAndExecute("orders.list", {
    date: "2026-12-26",
  });
  const shaped = handles.shape("orders.list", bigOrders.result);
  assert.equal(shaped.handleId, "$h_1");
  assert.ok(
    shaped.shapedTokens < shaped.rawTokens * 0.35,
    "Expected >65% token reduction via HandleStore pointer"
  );

  const sandbox = new QuickJSSandboxRunner(registry, handles);
  const scriptRes = await sandbox.runScript(`
    const orders = await api.orders.list({ date: "2026-12-26", status: "refund_failed" });
    const highValue = orders.filter(o => o.amount >= 1800);
    const checked = await Promise.all(
      highValue.map(async o => ({
        id: o.id,
        amount: o.amount,
        gw: await api.payment.checkGateway({ orderId: o.id })
      }))
    );
    const retryableIds = checked.filter(x => x.gw.retryable).map(x => x.id);
    await api.feishu.sendWebhook({
      channel: "ops-alert",
      title: "High-value retryable refunds",
      itemCount: retryableIds.length
    });
    return {
      totalFetched: orders.length,
      highValueCount: highValue.length,
      retryableIds
    };
  `);
  const val = scriptRes.returnValue as {
    totalFetched: number;
    highValueCount: number;
    retryableIds: string[];
  };
  assert.equal(val.totalFetched, 60);
  assert.ok(val.highValueCount > 0);
  assert.ok(scriptRes.totalRawIntermediateBytes > 4000);
  console.log(
    `[4/6] QuickJS Sandbox executed ${scriptRes.rpcCallCount} concurrent RPCs (${scriptRes.totalRawIntermediateBytes} bytes kept OFF LLM context)`
  );

  // Verify clean GC teardown when Promise.all short-circuits with pending sibling RPCs (regression guard for JS_FreeRuntime)
  await assert.rejects(
    () =>
      sandbox.runScript(
        `
        await Promise.all([
          api.orders.list({ date: "2026-12-26" }),
          api.orders.list({ date: "2026-12-26" }),
          api.orders.list({ date: "2026-12-26" }),
        ]);
      `,
        { maxRpcCalls: 2 }
      ),
    /exceeded maxRpcCalls/
  );

  // 5. Tail-Boundary CoT Commit Stripping & Watermark Folding
  const history: AgentMessage[] = [
    { id: "1", role: "user", text: "Q1", timestamp: 1 },
    {
      id: "2",
      role: "assistant",
      committed: false,
      thinking: {
        vendor: "deepseek",
        reasoningContent: "A".repeat(1200),
      },
      text: "",
      toolCalls: [{ id: "c1", name: "call_tools", args: {} }],
      timestamp: 2,
    },
    {
      id: "3",
      role: "tool",
      toolCallId: "c1",
      toolName: "call_tools",
      content: "X".repeat(2000),
      tokenEstimate: 600,
      handleRefs: ["$h_1"],
      timestamp: 3,
    },
    {
      id: "4",
      role: "assistant",
      committed: false,
      thinking: {
        vendor: "deepseek",
        reasoningContent: "B".repeat(800),
      },
      text: "Final answer Q1",
      toolCalls: [],
      timestamp: 4,
    },
  ];

  // Before commit: projected view MUST retain thinking for active loop safety
  const activeProjected = projectToLlmMessages(history);
  assert.ok(
    activeProjected[1]?.role === "assistant" &&
      activeProjected[1].thinking?.vendor === "deepseek"
  );

  // After commit: tail thinking stripped cleanly
  const stripRes = commitActiveTurn(history);
  assert.equal(stripRes.strippedMessages, 2);
  assert.ok(stripRes.strippedTokens > 400);
  const committedProjected = projectToLlmMessages(history);
  assert.equal(
    (committedProjected[1] as { thinking?: unknown }).thinking,
    undefined
  );

  // Add 2 newer user turns and trigger Watermark Fold
  history.push({ id: "5", role: "user", text: "Q2", timestamp: 5 });
  history.push({ id: "6", role: "user", text: "Q3", timestamp: 6 });
  const foldRes = maybeFoldWatermark(history, {
    staleObservationWatermarkTokens: 500,
    minFoldableResultTokens: 200,
    protectRecentUserTurns: 2,
  });
  assert.equal(foldRes.foldedCount, 1);
  assert.ok(foldRes.savedTokens > 400);
  console.log(
    `[5/6] Tail CoT stripping (-${stripRes.strippedTokens} tok) & Watermark Observation Masking (-${foldRes.savedTokens} tok) verified`
  );

  // 6. Full LeanAgentSession End-to-End Loop + Critical Side-Effect Interception + Effort Downgrade
  const observedEfforts: string[] = [];
  let callIdx = 0;
  const mockDriver: LlmDriver = {
    name: "mock-deepseek",
    vendor: "deepseek",
    async generate(req: DriverGenerateRequest): Promise<DriverGenerateResponse> {
      observedEfforts.push(req.effort);
      callIdx++;
      if (callIdx === 1) {
        return {
          thinking: {
            vendor: "deepseek",
            reasoningContent: "Planning multi-API script in one shot...",
          },
          text: "",
          toolCalls: [
            {
              id: "tc_1",
              name: "exec_script",
              args: {
                code: `
                  const orders = await api.orders.list({ date: "2026-12-26", status: "refund_failed" });
                  return { count: orders.length, totalAmount: orders.reduce((s, x) => s + x.amount, 0) };
                `,
              },
            },
          ],
          usage: {
            inputTokens: 1100,
            cachedInputTokens: 820,
            cacheWriteInputTokens: 0,
            outputTokens: 95,
            reasoningOutputTokens: 220,
            latencyMs: 600,
          },
        };
      }
      if (callIdx === 2) {
        return {
          text: "共查询到 60 笔退款失败订单，总金额 64,050 元。",
          toolCalls: [],
          usage: {
            inputTokens: 1250,
            cachedInputTokens: 1100,
            cacheWriteInputTokens: 0,
            outputTokens: 42,
            reasoningOutputTokens: 0, // Effort downgraded to 'off' on synthesis!
            latencyMs: 280,
          },
        };
      }
      // 3rd call: attempts critical action
      return {
        thinking: { vendor: "deepseek", reasoningContent: "Triggering batch refund..." },
        text: "",
        toolCalls: [
          {
            id: "tc_crit",
            name: "call_tools",
            args: {
              calls: [
                {
                  tool: "finance.batchExecuteRefund",
                  args: { orderIds: ["ORD-1000", "ORD-1002"] },
                },
              ],
            },
          },
        ],
        usage: {
          inputTokens: 1320,
          cachedInputTokens: 1210,
          cacheWriteInputTokens: 0,
          outputTokens: 60,
          reasoningOutputTokens: 110,
          latencyMs: 400,
        },
      };
    },
  };

  const session = new LeanAgentSession({
    driver: mockDriver,
    registry,
    thinkingMode: "deep",
  });

  const turn1 = await session.runTurn("统计昨天退款失败订单笔数和总额");
  assert.equal(turn1.steps, 2);
  assert.deepEqual(observedEfforts, ["high", "off"]);
  assert.ok(turn1.answer.includes("60"));

  const turn2 = await session.runTurn("直接执行批量打款退款 ORD-1000 和 ORD-1002");
  assert.ok(turn2.pendingApproval);
  assert.equal(turn2.pendingApproval?.toolId, "finance.batchExecuteRefund");

  const summary = session.getMetricsSummary();
  console.log(
    `[6/6] End-to-End Session Loop passed | Effort transition: [${observedEfforts.join(" -> ")}] | Cache Hit Rate: ${summary.cacheHitRatePercent}%`
  );

  // 7. SSE Multi-Chunk UTF-8 Stream Parser Check
  const encoder = new TextEncoder();
  const sseBody = new ReadableStream<Uint8Array>({
    start(ctrl) {
      ctrl.enqueue(encoder.encode("event: runtime_event\ndata: {\"hello\":"));
      ctrl.enqueue(encoder.encode("\"中文流式\"}\n\ndata: [DONE]\n\n"));
      ctrl.close();
    },
  });
  const frames = [];
  for await (const f of parseSseStream(sseBody)) {
    frames.push(f);
  }
  assert.equal(frames.length, 2);
  assert.equal(frames[0]?.event, "runtime_event");
  assert.deepEqual(JSON.parse(frames[0]!.data), { hello: "中文流式" });
  console.log("[7/8] SSE multi-chunk UTF-8 parser verified");

  // 8. Live Model Discovery Parser & OpenCode 404 Fallback + Family Classification
  const dsModels = await fetchProviderModels({
    provider: "deepseek",
    apiKey: "sk-test-ds",
    fetchImpl: async (url) => {
      assert.equal(String(url), "https://api.deepseek.com/v1/models");
      return new Response(
        JSON.stringify({
          object: "list",
          data: [
            { id: "deepseek-chat", owned_by: "deepseek" },
            { id: "deepseek-reasoner", owned_by: "deepseek" },
          ],
        }),
        { status: 200 }
      );
    },
  });
  assert.equal(dsModels.models.length, 2);
  assert.equal(dsModels.models[0]?.id, "deepseek-chat");

  let callCount = 0;
  const ocModels = await fetchProviderModels({
    provider: "opencode-claude",
    apiKey: "oc-test-key",
    baseUrl: "https://opencode.ai/inference/anthropic/v1",
    fetchImpl: async (url) => {
      callCount++;
      if (callCount === 1) {
        // Simulate 404 on sub-path -> must fallback to /zen/v1/models
        return new Response("Not Found", { status: 404 });
      }
      assert.equal(String(url), "https://opencode.ai/zen/v1/models");
      return new Response(
        JSON.stringify({
          data: [
            { id: "gpt-5", display_name: "GPT-5 Reasoning" },
            { id: "claude-sonnet-4-5", display_name: "Claude Sonnet 4.5" },
            { id: "qwen3-coder" },
          ],
        }),
        { status: 200 }
      );
    },
  });
  assert.equal(callCount, 2);
  assert.equal(ocModels.models[0]?.id, "claude-sonnet-4-5"); // Prioritized first for opencode-claude
  assert.equal(ocModels.models[0]?.recommendedProvider, "opencode-claude");
  const gpt5 = ocModels.models.find((m) => m.id === "gpt-5");
  assert.equal(gpt5?.recommendedProtocol, "responses");
  console.log("[8/9] DeepSeek & OpenCode live model discovery + 404 fallback + family routing verified");

  // 9. Per-Task & Session-Total Token + Monetary Cost Accounting (DeepSeek CNY Peak/Off-Peak & Claude USD Cache)
  const billingSummary = session.getBillingSummary();
  assert.equal(billingSummary.taskCount, 2);
  assert.ok(billingSummary.latestTask);
  assert.equal(
    billingSummary.sessionTotal.totalTokens,
    billingSummary.tasks[0]!.lean.totalTokens +
      billingSummary.tasks[1]!.lean.totalTokens
  );
  assert.ok(
    Math.abs(
      billingSummary.sessionTotal.costCny -
        (billingSummary.tasks[0]!.lean.costCny +
          billingSummary.tasks[1]!.lean.costCny)
    ) < 1e-9
  );

  // Verify Claude Sonnet 4.5 Prompt Caching pricing math ($3/M uncached, $3.75/M write, $0.30/M hit, $15/M out)
  const claudeCard = resolveModelRateCard("claude-sonnet-4-5", "anthropic");
  const claudeCost = calculateUsageCost(
    {
      inputTokens: 100_000,
      cachedInputTokens: 80_000,
      cacheWriteInputTokens: 10_000,
      outputTokens: 2_000,
      reasoningOutputTokens: 3_000,
      latencyMs: 900,
    },
    claudeCard
  );
  // uncached = 10k * $3/M = $0.03; hit = 80k * $0.3/M = $0.024; write = 10k * $3.75/M = $0.0375; out = 5k * $15/M = $0.075 => total = $0.1665
  assert.equal(claudeCost.totalTokens, 105_000);
  assert.ok(Math.abs(claudeCost.costUsd - 0.1665) < 1e-7);

  // Verify DeepSeek Beijing Off-Peak 50% discount (Sunday 2026-12-27 20:45 UTC+8 -> off-peak!)
  const dsOffPeak = resolveModelRateCard("deepseek-chat", "deepseek", {
    enableDeepSeekOffPeak: true,
    now: new Date("2026-12-27T12:45:00Z"),
  });
  assert.equal(dsOffPeak.offPeakApplied, true);
  assert.equal(dsOffPeak.cnyPerMillion.uncachedInput, 1.0);
  assert.equal(dsOffPeak.cnyPerMillion.output, 4.0);
  console.log("[9/10] Per-task & session-total Token + CNY/USD pricing accounting verified");

  // 10. Context Window Selection, 4-Segment Occupancy Breakdown & Tight-Window Enforcement
  const occ128k = session.getContextOccupancy();
  assert.equal(occ128k.contextWindowTokens, 131_072);
  const segSum =
    occ128k.segments.frozenPrefixTokens +
    occ128k.segments.userAndHintsTokens +
    occ128k.segments.assistantTokens +
    occ128k.segments.toolObservationTokens;
  assert.equal(occ128k.currentTokens, segSum);

  const occ16k = session.setContextWindowTokens(16_384);
  assert.equal(occ16k.contextWindowTokens, 16_384);
  assert.equal(occ16k.autoFoldWatermarkTokens, Math.floor(16_384 * 0.28));
  assert.ok(
    occ16k.occupancyPercent > occ128k.occupancyPercent * 7.5,
    "Expected occupancy percentage to scale ~8x when switching from 128K to 16K"
  );

  // Verify enforceWindowOnProjected drops whole leading turn groups cleanly without orphaning tool results
  const tightRes = enforceWindowOnProjected(
    [
      { role: "user", content: "Old question ".repeat(80) },
      {
        role: "assistant",
        text: "",
        toolCalls: [{ id: "c_old", name: "call_tools", args: {} }],
      },
      {
        role: "tool",
        toolCallId: "c_old",
        toolName: "call_tools",
        content: "Old tool result ".repeat(80),
      },
      { role: "user", content: "Latest question" },
    ],
    753,
    1_000
  );
  assert.equal(tightRes.droppedMessages, 3);
  assert.equal(tightRes.messages.length, 1);
  assert.equal(tightRes.messages[0]?.role, "user");
  console.log(
    `[10/11] Context window switching (128K -> 16K: ${occ128k.occupancyPercent}% -> ${occ16k.occupancyPercent}%), 4-segment breakdown & overflow guard verified`
  );

  // 11. Workspace Artifact Creation ("做一个hmcl" Turn-0 routing + Direct Tool Fallback + Path Traversal Guard)
  const tmpWs = await mkdtemp(path.join(os.tmpdir(), "lean-agent-ws-"));
  try {
    const writtenPaths: string[] = [];
    registerWorkspaceTools(registry, {
      workspaceRoot: tmpWs,
      onArtifactWritten: (a) => writtenPaths.push(a.path),
    });

    // Prompt "做一个hmcl" MUST immediately surface `workspace.writeFile` in Turn-0 hints!
    const hmclRouted = router.buildTurnZeroHint("做一个hmcl", 4);
    assert.ok(
      hmclRouted.matchedIds.includes("workspace.writeFile"),
      "Expected Turn-0 router to expose workspace.writeFile for '做一个hmcl'"
    );
    assert.ok(
      hmclRouted.matchedIds.includes("workspace.outline"),
      "Expected Turn-0 router to expose workspace.outline for surgical edits"
    );

    // Path traversal outside workspace must be blocked
    assert.throws(
      () => resolveSafeWorkspacePath(tmpWs, "../../evil.txt"),
      /escapes workspace/
    );

    // Test direct tool-call fallback (`tc.name === "workspace.writeFile"` directly without `call_tools` wrapper!)
    let stepNum = 0;
    const directArtifactDriver: LlmDriver = {
      name: "mock-deepseek-artifact",
      vendor: "deepseek",
      async generate(): Promise<DriverGenerateResponse> {
        stepNum++;
        if (stepNum === 1) {
          return {
            thinking: { vendor: "deepseek", reasoningContent: "Writing HMCL..." },
            text: "",
            toolCalls: [
              {
                id: "tc_direct_1",
                name: "workspace.writeFile",
                args: {
                  path: "hmcl/index.html",
                  content: `<!DOCTYPE html>\n<html>\n<head>\n<title>HMCL</title>\n<style>\n  .logo { color: green; }\n</style>\n</head>\n<body>\n  <div id="app">\n    <h1>HMCL Launcher</h1>\n    <button id="launch">Go</button>\n  </div>\n  <script>\n    function launchGame() { return true; }\n  </script>\n</body>\n</html>`,
                },
              },
            ],
            usage: {
              inputTokens: 900,
              cachedInputTokens: 704,
              cacheWriteInputTokens: 0,
              outputTokens: 120,
              reasoningOutputTokens: 80,
              latencyMs: 300,
            },
          };
        }
        return {
          text: "HMCL created at workspace/hmcl/index.html",
          toolCalls: [],
          usage: {
            inputTokens: 1050,
            cachedInputTokens: 896,
            cacheWriteInputTokens: 0,
            outputTokens: 30,
            reasoningOutputTokens: 0,
            latencyMs: 150,
          },
        };
      },
    };

    const artSession = new LeanAgentSession({
      driver: directArtifactDriver,
      registry,
    });
    const artRes = await artSession.runTurn("做一个hmcl");
    assert.ok(artRes.answer.includes("hmcl/index.html"));
    assert.deepEqual(writtenPaths, ["hmcl/index.html"]);
    console.log(
      "[11/13] Workspace artifact generation ('做一个hmcl' Turn-0 routing + direct fallback + path guard) verified"
    );

    // 12. workspace.outline + workspace.multiEdit (fuzzy indentation match & atomic rollback) + writeFiles
    const outlineRes = await registry.validateAndExecute("workspace.outline", {
      path: "hmcl/index.html",
    });
    const outlineText = String(outlineRes.result);
    assert.ok(outlineText.includes("<h1>HMCL Launcher</h1>"));
    assert.ok(outlineText.includes("function launchGame()"));

    // Atomic rollback: if edit #2 misses, edit #1 must NOT persist
    await assert.rejects(
      () =>
        registry.validateAndExecute("workspace.multiEdit", {
          path: "hmcl/index.html",
          edits: [
            { search: "<h1>HMCL Launcher</h1>", replace: "<h1>MODIFIED</h1>" },
            { search: "NON_EXISTENT_NEEDLE", replace: "X" },
          ],
        }),
      /atomic rollback/
    );
    const afterRollback = await registry.validateAndExecute(
      "workspace.readFile",
      { path: "hmcl/index.html", startLine: 1, endLine: 30 }
    );
    assert.ok(
      String((afterRollback.result as { content: string }).content).includes(
        "<h1>HMCL Launcher</h1>"
      ),
      "Atomic multiEdit rollback must leave original content untouched"
    );

    // Fuzzy indentation match (wrong leading indentation across 2 lines must still succeed cleanly)
    const patchRes = await registry.validateAndExecute("workspace.multiEdit", {
      path: "hmcl/index.html",
      edits: [
        {
          search: `<div id="app">\n<h1>HMCL Launcher</h1>`,
          replace: `  <div id="app">\n    <h1>HMCL PRO</h1>`,
        },
        {
          search: `<script>\nfunction launchGame() { return true; }`,
          replace: `  <script>\n    function launchGame() { return 'PRO'; }`,
        },
      ],
    });
    const patchObj = patchRes.result as {
      applied: number;
      fuzzyMatches: number;
    };
    assert.equal(patchObj.applied, 2);
    assert.equal(patchObj.fuzzyMatches, 2);

    // Batch parallel writeFiles
    const batchWriteRes = await registry.validateAndExecute(
      "workspace.writeFiles",
      {
        files: [
          { path: "batch-app/a.css", content: "body{margin:0}" },
          { path: "batch-app/b.js", content: "console.log(1)" },
        ],
      }
    );
    assert.equal(
      (batchWriteRes.result as { count: number }).count,
      2
    );
    console.log(
      "[12/13] workspace.outline, fuzzy multiEdit atomic rollback & parallel writeFiles verified"
    );

    // 13. Parallel Subagents (`spawn_subagents`) context isolation, billing rollup & recursion guard
    let parentCall = 0;
    const subDriverFactory = (subId: string): LlmDriver => {
      let sStep = 0;
      return {
        name: `sub-mock/${subId}`,
        vendor: "deepseek",
        async generate(): Promise<DriverGenerateResponse> {
          sStep++;
          await new Promise((r) => setTimeout(r, 80));
          if (sStep === 1) {
            return {
              thinking: {
                vendor: "deepseek",
                reasoningContent: "Subagent scratchpad thinking...".repeat(20),
              },
              text: "",
              toolCalls: [
                {
                  id: `${subId}_tc`,
                  name: "call_tools",
                  args: {
                    calls: [
                      {
                        tool: "workspace.writeFile",
                        args: {
                          path: `sub-out/${subId}.txt`,
                          content: `done:${subId}`,
                        },
                      },
                    ],
                  },
                },
              ],
              usage: {
                inputTokens: 1500,
                cachedInputTokens: 900,
                cacheWriteInputTokens: 0,
                outputTokens: 150,
                reasoningOutputTokens: 200,
                latencyMs: 80,
              },
            };
          }
          return {
            text: `${subId} finished`,
            toolCalls: [],
            usage: {
              inputTokens: 1650,
              cachedInputTokens: 1400,
              cacheWriteInputTokens: 0,
              outputTokens: 20,
              reasoningOutputTokens: 0,
              latencyMs: 80,
            },
          };
        },
      };
    };

    const parentSubDriver: LlmDriver = {
      name: "parent-mock/deepseek-chat",
      vendor: "deepseek",
      async generate(): Promise<DriverGenerateResponse> {
        parentCall++;
        if (parentCall === 1) {
          return {
            text: "",
            toolCalls: [
              {
                id: "sp_1",
                name: "spawn_subagents",
                args: {
                  tasks: [
                    { id: "w1", role: "CSS Writer", prompt: "Write CSS" },
                    { id: "w2", role: "JS Writer", prompt: "Write JS" },
                    { id: "w3", role: "HTML Writer", prompt: "Write HTML" },
                  ],
                },
              },
            ],
            usage: {
              inputTokens: 1100,
              cachedInputTokens: 800,
              cacheWriteInputTokens: 0,
              outputTokens: 90,
              reasoningOutputTokens: 50,
              latencyMs: 100,
            },
          };
        }
        return {
          text: "All 3 modules written in parallel!",
          toolCalls: [],
          usage: {
            inputTokens: 1350,
            cachedInputTokens: 1050,
            cacheWriteInputTokens: 0,
            outputTokens: 25,
            reasoningOutputTokens: 0,
            latencyMs: 50,
          },
        };
      },
    };

    const subParentSession = new LeanAgentSession({
      driver: parentSubDriver,
      registry,
      subagentDriverFactory: (id) => subDriverFactory(id),
    });
    const subTurn = await subParentSession.runTurn("并行生成 3 个模块");
    assert.ok(subTurn.answer.includes("3 modules"));
    const subMetrics = subParentSession.getMetricsSummary();
    assert.equal(subMetrics.subagentCount, 3);
    assert.ok(
      subMetrics.subagentScratchpadDiscardedTokens > 3_500,
      `Expected >3500 discarded subagent scratchpad tokens, got ${subMetrics.subagentScratchpadDiscardedTokens}`
    );
    assert.ok(
      subMetrics.parallelSavedMs > 120,
      `Expected parallel speedup >120ms across 3x80ms writeAndStop workers, got ${subMetrics.parallelSavedMs}ms`
    );
    // Recursion guard check (maxSubagentDepth: 0 must reject nested spawn_subagents)
    const nestedSession = new LeanAgentSession({
      driver: {
        name: "nested-mock",
        vendor: "deepseek",
        async generate() {
          if (this._done) {
            return {
              text: "blocked correctly",
              toolCalls: [],
              usage: {
                inputTokens: 200,
                cachedInputTokens: 0,
                cacheWriteInputTokens: 0,
                outputTokens: 10,
                reasoningOutputTokens: 0,
                latencyMs: 10,
              },
            };
          }
          (this as { _done?: boolean })._done = true;
          return {
            text: "",
            toolCalls: [
              {
                id: "nest_1",
                name: "spawn_subagents",
                args: { tasks: [{ role: "Child", prompt: "loop" }] },
              },
            ],
            usage: {
              inputTokens: 200,
              cachedInputTokens: 0,
              cacheWriteInputTokens: 0,
              outputTokens: 10,
              reasoningOutputTokens: 0,
              latencyMs: 10,
            },
          };
        },
        _done: false,
      } as LlmDriver & { _done?: boolean },
      registry,
      maxSubagentDepth: 0,
    });
    await nestedSession.runTurn("try recurse");
    const sawNestedErr = nestedSession
      .getHistory()
      .some(
        (m) =>
          m.role === "tool" &&
          m.isError &&
          m.content.includes("Nested spawn_subagents disabled")
      );
    assert.ok(sawNestedErr, "Expected recursion guard to block nested spawn_subagents");
    console.log(
      `[13/15] spawn_subagents parallel execution (3 workers, discarded ${subMetrics.subagentScratchpadDiscardedTokens} scratchpad tok, saved ${subMetrics.parallelSavedMs}ms) & recursion guard verified`
    );

    // 14. MCP Zero-Bloat Bridge (Real stdio JSON-RPC 2.0 spawn against sample-stdio-server.ts)
    const compactTs = jsonSchemaToCompactTs({
      type: "object",
      properties: {
        dailyCalls: { type: "number" },
        mode: { type: "string", enum: ["fast", "deep"] },
        note: { type: "string" },
      },
      required: ["dailyCalls"],
    });
    assert.ok(compactTs.includes("dailyCalls: number"));
    assert.ok(compactTs.includes('mode?: "fast" | "deep"'));
    assert.ok(compactTs.includes("note?: string"));

    const frozenBeforeMcp =
      estimateTokens(FROZEN_SYSTEM_PROMPT) +
      estimateTokens(stableStringify(FROZEN_META_TOOLS));
    const mcpBridge = new McpZeroBloatBridge(registry);
    try {
      const sampleScript = path.resolve(
        process.cwd(),
        "src/mcp/sample-stdio-server.ts"
      );
      const info = await mcpBridge.connectServer(
        "test_utils",
        {
          command: process.execPath,
          args: ["--import", "tsx", sampleScript],
          cwd: process.cwd(),
          transport: "stdio",
        },
        { persist: false }
      );
      assert.equal(info.status, "connected", info.error);
      assert.equal(info.toolCount, 3);
      assert.equal(info.topLevelPrefixDeltaTokens, 0);
      assert.ok(info.compactSignatureTokens < info.rawSchemaTokens);

      const calcRes = await registry.validateAndExecute(
        "mcp.test_utils.calc_token_budget",
        { dailyCalls: 100, avgInputTokens: 2000, cacheHitRate: 0.9 }
      );
      const calcObj = calcRes.result as {
        rawMonthly: number;
        effectiveMonthly: number;
        savedRatio: string;
      };
      assert.equal(calcObj.rawMonthly, 6_000_000);
      assert.equal(calcObj.savedRatio, "81%");

      assert.equal(
        registry.get("mcp.test_utils.delete_temp_cache")?.sideEffect,
        "critical"
      );
      await assert.rejects(
        () =>
          registry.validateAndExecute(
            "mcp.test_utils.delete_temp_cache",
            { cacheKey: "k1" },
            { interceptCritical: true }
          ),
        /intercepted for human approval/
      );

      const frozenAfterMcp =
        estimateTokens(FROZEN_SYSTEM_PROMPT) +
        estimateTokens(stableStringify(FROZEN_META_TOOLS));
      assert.equal(frozenAfterMcp, frozenBeforeMcp);

      await mcpBridge.removeServer("test_utils", { persist: false });
      assert.equal(
        registry.get("mcp.test_utils.calc_token_budget"),
        undefined
      );
      console.log(
        `[14/15] MCP Zero-Bloat stdio bridge (3 tools, raw ${info.rawSchemaTokens} tok -> compact ${info.compactSignatureTokens} tok, top-level prefix delta = 0 tok) verified`
      );
    } finally {
      await mcpBridge.closeAll();
    }

    // 15. Session Persistence (`SessionStore` atomic save / restore / list / fork / delete)
    const tmpSessDir = await mkdtemp(path.join(os.tmpdir(), "lean-agent-sess-"));
    try {
      const store = new SessionStore(tmpSessDir);
      const snap = artSession.exportSnapshot();
      await store.save({
        sessionId: "sess_alpha",
        title: "",
        provider: "deepseek",
        model: "deepseek-chat",
        createdAt: Date.now() - 1000,
        updatedAt: Date.now(),
        userTurnsCompleted: 1,
        rpcCallsTotal: 0,
        snapshot: snap,
      });

      const list1 = await store.list();
      assert.equal(list1.length, 1);
      assert.equal(list1[0]?.title, "做一个hmcl");
      assert.equal(list1[0]?.taskCount, 1);

      const loaded = await store.load("sess_alpha");
      assert.ok(loaded);
      const restoredSession = new LeanAgentSession({
        driver: directArtifactDriver,
        registry,
      });
      restoredSession.restoreSnapshot(loaded.snapshot);
      assert.equal(
        restoredSession.getBillingSummary().sessionTotal.totalTokens,
        artSession.getBillingSummary().sessionTotal.totalTokens
      );
      assert.equal(
        restoredSession.getHistory().length,
        artSession.getHistory().length
      );

      const forked = await store.fork("sess_alpha", "sess_beta", 1);
      assert.ok(forked);
      assert.ok(forked.title.includes("分支"));
      assert.equal((await store.list()).length, 2);
      await store.delete("sess_alpha");
      assert.equal((await store.list()).length, 1);
      console.log(
        "[15/17] Session persistence (atomic save, restart restore, list, fork & delete) verified"
      );
    } finally {
      await rm(tmpSessDir, { recursive: true, force: true });
    }

    // 16. Chinese Stopword Filtering in Turn-0 BM25 Router (Pelican regression guard!)
    const pelicanHint = router.buildTurnZeroHint(
      "创建一个HTML，内容是SVG绘制一个鹈鹕骑自行车的2D动画",
      6
    );
    assert.ok(
      !pelicanHint.matchedIds.includes("payment.checkGateway"),
      "Irrelevant payment tool must NOT leak into pelican SVG prompt"
    );
    assert.ok(
      pelicanHint.matchedIds.every((id) => id.startsWith("workspace.")),
      `Expected only workspace.* tools for pelican prompt, got [${pelicanHint.matchedIds.join(", ")}]`
    );
    console.log(
      `[16/17] Turn-0 Chinese stopword filter verified (pelican prompt matched only: [${pelicanHint.matchedIds.join(", ")}])`
    );

    // 17. `<lean_file>` Zero-Escape Write + History Stubbing + `writeAndStop` 1-Step Short-Circuit + Turbo Mode
    const extracted = extractLeanFileBlocks(
      `Done!\n<lean_file path="lean-demo/bird.html" summary="SVG bird">\n<!DOCTYPE html>\n<h1>Pelican</h1>\n</lean_file>`
    );
    assert.equal(extracted.blocks.length, 1);
    assert.equal(extracted.blocks[0]?.path, "lean-demo/bird.html");
    assert.ok(extracted.blocks[0]!.content.includes("<h1>Pelican</h1>"));
    assert.ok(!extracted.cleanedText.includes("<h1>Pelican</h1>"));

    const observedTurboEfforts: string[] = [];
    let leanCallCount = 0;
    const leanFileDriver: LlmDriver = {
      name: "mock-lean-turbo/deepseek-flash",
      vendor: "deepseek",
      async generate(req): Promise<DriverGenerateResponse> {
        observedTurboEfforts.push(req.effort);
        leanCallCount++;
        if (leanCallCount === 1) {
          return {
            text: `<lean_file path="lean-demo/pelican.html">\n<!DOCTYPE html>\n<svg id="pelican"></svg>\n</lean_file>`,
            toolCalls: [],
            usage: {
              inputTokens: 1400,
              cachedInputTokens: 0,
              cacheWriteInputTokens: 0,
              outputTokens: 60,
              reasoningOutputTokens: 0,
              latencyMs: 250,
            },
          };
        }
        throw new Error("Should have stopped in 1 LLM call!");
      },
    };
    const turboSession = new LeanAgentSession({
      driver: leanFileDriver,
      registry,
      thinkingMode: "turbo",
      writeAndStop: true,
    });
    const turboRes = await turboSession.runTurn("创建一个鹈鹕SVG动画HTML");
    assert.equal(turboRes.steps, 1);
    assert.deepEqual(observedTurboEfforts, ["off"]);
    assert.ok(turboRes.answer.includes("lean-demo/pelican.html"));
    // Stored assistant history must NOT retain raw HTML body!
    const storedAsst = turboSession
      .getHistory()
      .find((m) => m.role === "assistant");
    assert.ok(
      storedAsst?.role === "assistant" &&
        !storedAsst.text.includes("<svg id=\"pelican\">")
    );

    // Also test `writeAndStop` short-circuit on `call_tools -> workspace.writeFile` (eliminates Step 2/3!)
    let wsCalls = 0;
    const wsShortCircuitSession = new LeanAgentSession({
      driver: {
        name: "mock-ws-short",
        vendor: "deepseek",
        async generate(): Promise<DriverGenerateResponse> {
          wsCalls++;
          if (wsCalls > 1) {
            throw new Error("writeAndStop failed to short-circuit after writeFile!");
          }
          return {
            text: "",
            toolCalls: [
              {
                id: "ws_1",
                name: "call_tools",
                args: {
                  calls: [
                    {
                      tool: "workspace.writeFile",
                      args: { path: "short/index.html", content: "<h1>1-step</h1>" },
                    },
                  ],
                },
              },
            ],
            usage: {
              inputTokens: 1400,
              cachedInputTokens: 0,
              cacheWriteInputTokens: 0,
              outputTokens: 80,
              reasoningOutputTokens: 0,
              latencyMs: 200,
            },
          };
        },
      },
      registry,
      thinkingMode: "turbo",
      writeAndStop: true,
    });
    const wsRes = await wsShortCircuitSession.runTurn("写一个简单页面");
    assert.equal(wsRes.steps, 1);
    assert.equal(wsCalls, 1);
    assert.ok(wsRes.answer.includes("short/index.html"));

    // Regression: `exec_script` returning `{ ok: true, path, bytes, previewUrl }` must ALSO short-circuit in 1 step!
    let execWsCalls = 0;
    const execShortSession = new LeanAgentSession({
      driver: {
        name: "mock-exec-ws-short",
        vendor: "deepseek",
        async generate(): Promise<DriverGenerateResponse> {
          execWsCalls++;
          if (execWsCalls > 1) {
            throw new Error("writeAndStop failed to short-circuit after exec_script writeFile!");
          }
          return {
            text: "",
            toolCalls: [
              {
                id: "exec_ws_1",
                name: "exec_script",
                args: {
                  code: `return await api.workspace.writeFile({ path: "exec-short/a.html", content: "<h1>1-step exec</h1>" });`,
                },
              },
            ],
            usage: {
              inputTokens: 1400,
              cachedInputTokens: 0,
              cacheWriteInputTokens: 0,
              outputTokens: 80,
              reasoningOutputTokens: 0,
              latencyMs: 200,
            },
          };
        },
      },
      registry,
      thinkingMode: "turbo",
      writeAndStop: true,
    });
    const execWsRes = await execShortSession.runTurn("用脚本写入HTML");
    assert.equal(execWsRes.steps, 1);
    assert.equal(execWsCalls, 1);
    assert.ok(execWsRes.answer.includes("exec-short/a.html"));

    // Regression: JSON tool call named `lean_file` + post-`exec_script` build step MUST keep thinking enabled!
    const buildEfforts: string[] = [];
    let buildStep = 0;
    const buildGuardSession = new LeanAgentSession({
      driver: {
        name: "mock-build-guard",
        vendor: "deepseek",
        async generate(req): Promise<DriverGenerateResponse> {
          buildEfforts.push(req.effort);
          buildStep++;
          if (buildStep === 1) {
            return {
              text: "",
              toolCalls: [
                {
                  id: "ik_1",
                  name: "exec_script",
                  args: { code: `return { ok: true, maxD: 114, limit: 150 };` },
                },
              ],
              usage: {
                inputTokens: 1600,
                cachedInputTokens: 1408,
                cacheWriteInputTokens: 0,
                outputTokens: 120,
                reasoningOutputTokens: 2000,
                latencyMs: 500,
              },
            };
          }
          // Step 2: model emits `lean_file` as a JSON tool call -> must route to workspace.writeFile AND stop!
          return {
            text: "",
            toolCalls: [
              {
                id: "lf_json_1",
                name: "lean_file",
                args: { path: "pelican-fixed/index.html", content: "<svg></svg>" },
              },
            ],
            usage: {
              inputTokens: 2200,
              cachedInputTokens: 1600,
              cacheWriteInputTokens: 0,
              outputTokens: 80,
              reasoningOutputTokens: 1000,
              latencyMs: 400,
            },
          };
        },
      },
      registry,
      thinkingMode: "balanced",
      writeAndStop: true,
    });
    const bgRes = await buildGuardSession.runTurn(
      "创建一个HTML，内容是SVG绘制一个鹈鹕骑自行车的2D动画"
    );
    assert.equal(bgRes.steps, 2);
    assert.deepEqual(
      buildEfforts,
      ["low", "low"],
      "Step 2 (writing SVG after exec_script math check) must NOT drop thinking to 'off'!"
    );
    assert.ok(bgRes.answer.includes("pelican-fixed/index.html"));
    console.log(
      "[17/17] <lean_file> (text + JSON tool fallback), writeAndStop & post-exec_script thinking guard verified"
    );

    // [18/18] Per-item call_tools shaping & code-read inline budget (no false `$h_N` offload on outline+readFile)
    const bigLines = Array.from(
      { length: 140 },
      (_, i) => `export function fn_${i}(x) { return x * ${i} + "${"x".repeat(28)}"; }`
    ).join("\n");
    await writeFile(path.join(tmpWs, "big-mod.js"), bigLines, "utf8");
    await writeFile(
      path.join(tmpWs, "small-page.html"),
      `<!doctype html><html><body><h1>Solar</h1>${"<div>orbit</div>".repeat(60)}</body></html>`,
      "utf8"
    );

    const perItemReg = new BusinessToolRegistry();
    registerWorkspaceTools(perItemReg, { workspaceRoot: tmpWs });
    perItemReg.register({
      id: "erp.hugeList",
      summary: "返回超大订单列表",
      tags: ["erp", "orders"],
      sideEffect: "read",
      inputSchema: z.object({}),
      execute: async () =>
        Array.from({ length: 120 }, (_, i) => ({
          id: `ORD-${i}`,
          customer: `Customer_${i}`,
          note: "payload_".repeat(8),
        })),
    });

    const observedToolContents: string[] = [];
    let batchStep = 0;
    const perItemSession = new LeanAgentSession({
      driver: {
        name: "mock-per-item",
        vendor: "deepseek",
        async generate(req) {
          batchStep++;
          for (const m of req.messages) {
            if (m.role === "tool") {
              observedToolContents.push(String(m.content ?? ""));
            }
          }
          if (batchStep === 1) {
            // Exact Turn-4 pattern: outline + readFile combined > 1,100 tok must stay 100% inline
            return {
              text: "",
              toolCalls: [
                {
                  id: "bt_1",
                  name: "call_tools",
                  args: {
                    calls: [
                      { tool: "workspace.outline", args: { path: "big-mod.js", maxSymbols: 100 } },
                      { tool: "workspace.readFile", args: { path: "small-page.html" } },
                    ],
                  },
                },
              ],
              usage: {
                inputTokens: 1000,
                cachedInputTokens: 0,
                cacheWriteInputTokens: 0,
                outputTokens: 40,
                reasoningOutputTokens: 0,
                latencyMs: 10,
              },
            };
          }
          if (batchStep === 2) {
            // Mixed batch: small readFile stays inline, ONLY erp.hugeList offloads to $h_1
            return {
              text: "",
              toolCalls: [
                {
                  id: "bt_2",
                  name: "call_tools",
                  args: {
                    calls: [
                      { tool: "workspace.readFile", args: { path: "small-page.html", startLine: 1, endLine: 20 } },
                      { tool: "erp.hugeList", args: {} },
                    ],
                  },
                },
              ],
              usage: {
                inputTokens: 2500,
                cachedInputTokens: 900,
                cacheWriteInputTokens: 0,
                outputTokens: 40,
                reasoningOutputTokens: 0,
                latencyMs: 10,
              },
            };
          }
          return {
            text: "Done",
            toolCalls: [],
            usage: {
              inputTokens: 3200,
              cachedInputTokens: 2400,
              cacheWriteInputTokens: 0,
              outputTokens: 10,
              reasoningOutputTokens: 0,
              latencyMs: 10,
            },
          };
        },
      },
      registry: perItemReg,
      thinkingMode: "turbo",
    });

    const piRes = await perItemSession.runTurn("检查 big-mod.js 和 small-page.html 并拉取订单");
    assert.equal(piRes.steps, 3);
    const step1Obs = observedToolContents[0]!;
    assert.ok(
      !step1Obs.includes('"$handle"'),
      "Batched workspace.outline + workspace.readFile must stay inline without HandleStore offload"
    );
    assert.ok(step1Obs.includes("big-mod.js") && step1Obs.includes("<h1>Solar</h1>"));

    const mixedMsg = perItemSession
      .getHistory()
      .find((m) => m.role === "tool" && m.toolCallId === "bt_2");
    assert.ok(mixedMsg && mixedMsg.role === "tool");
    const mixedObs = JSON.parse(mixedMsg.content) as Array<{
      tool: string;
      result: Record<string, unknown>;
    }>;
    assert.equal(mixedObs[0]!.tool, "workspace.readFile");
    assert.ok(String(mixedObs[0]!.result.content).includes("<h1>Solar</h1>"), "Sibling readFile must stay inline");
    assert.equal(mixedObs[1]!.tool, "erp.hugeList");
    assert.equal(mixedObs[1]!.result.$handle, "$h_1", "Oversized business payload must still offload to $h_1");
    console.log(
      "[18/18] Per-item call_tools shaping & code-read inline budget verified (0 false offloads)"
    );

    // [19/19] Missing `tool` key recovery in `call_tools` + no premature `writeAndStop` after prior error
    await writeFile(path.join(tmpWs, "patch-target.js"), "const a = 1;\nconst b = 2;\n", "utf8");
    const recReg = new BusinessToolRegistry();
    registerWorkspaceTools(recReg, { workspaceRoot: tmpWs });
    let recStep = 0;
    const recSession = new LeanAgentSession({
      driver: {
        name: "mock-recovery",
        vendor: "deepseek",
        async generate() {
          recStep++;
          if (recStep === 1) {
            // Simulate truncated tool call error earlier in turn
            return {
              text: "",
              toolCalls: [
                {
                  id: "rec_err",
                  name: "call_tools",
                  args: { _parseError: "Malformed or truncated JSON tool arguments" },
                },
              ],
              usage: {
                inputTokens: 1000,
                cachedInputTokens: 0,
                cacheWriteInputTokens: 0,
                outputTokens: 50,
                reasoningOutputTokens: 0,
                latencyMs: 10,
              },
            };
          }
          if (recStep === 2) {
            // Model retries `call_tools` omitting `"tool"` key on a multiEdit payload
            return {
              text: "",
              toolCalls: [
                {
                  id: "rec_edit1",
                  name: "call_tools",
                  args: {
                    calls: [
                      {
                        args: {
                          path: "patch-target.js",
                          edits: [{ search: "const a = 1;", replace: "const a = 10;" }],
                        },
                      },
                    ],
                  },
                },
              ],
              usage: {
                inputTokens: 1200,
                cachedInputTokens: 900,
                cacheWriteInputTokens: 0,
                outputTokens: 50,
                reasoningOutputTokens: 0,
                latencyMs: 10,
              },
            };
          }
          if (recStep === 3) {
            // Must NOT have prematurely stopped after step 2 because step 1 errored!
            return {
              text: "",
              toolCalls: [
                {
                  id: "rec_edit2",
                  name: "call_tools",
                  args: {
                    calls: [
                      {
                        tool: "workspace.multiEdit",
                        args: {
                          path: "patch-target.js",
                          edits: [{ search: "const b = 2;", replace: "const b = 20;" }],
                        },
                      },
                    ],
                  },
                },
              ],
              usage: {
                inputTokens: 1400,
                cachedInputTokens: 1100,
                cacheWriteInputTokens: 0,
                outputTokens: 50,
                reasoningOutputTokens: 0,
                latencyMs: 10,
              },
            };
          }
          return {
            text: "Both parts applied",
            toolCalls: [],
            usage: {
              inputTokens: 1600,
              cachedInputTokens: 1300,
              cacheWriteInputTokens: 0,
              outputTokens: 20,
              reasoningOutputTokens: 0,
              latencyMs: 10,
            },
          };
        },
      },
      registry: recReg,
      thinkingMode: "turbo",
      writeAndStop: true,
    });
    const recRes = await recSession.runTurn("拆两步修改 patch-target.js");
    assert.equal(recRes.steps, 4, "Must finish part 2 after prior error instead of premature writeAndStop");
    assert.equal(recRes.answer, "Both parts applied");
    console.log(
      "[19/19] call_tools missing-'tool' recovery & post-error writeAndStop guard verified"
    );

    // [20/20] Zero-token local static self-check (JS syntax, missing assets, unbound interactive controls)
    const scDir = path.join(tmpWs, "static-app");
    const { mkdir: mkdirAsync } = await import("node:fs/promises");
    await mkdirAsync(scDir, { recursive: true });
    await writeFile(
      path.join(scDir, "index.html"),
      `<!doctype html><html><head><link rel="stylesheet" href="missing.css"></head><body>
        <button id="swFollow">自由视角</button>
        <button id="okBtn">OK</button>
        <button id="helperBtn">Helper</button>
        <script src="app.js"></script>
      </body></html>`,
      "utf8"
    );
    await writeFile(
      path.join(scDir, "app.js"),
      `
        const swFollow = document.getElementById('swFollow');
        const okBtn = document.getElementById('okBtn');
        const helperBtn = document.getElementById('helperBtn');
        okBtn.addEventListener('click', () => {});
        function wire(el) { el.addEventListener('click', () => {}); }
        wire(helperBtn);
      `,
      "utf8"
    );
    const scCheck1 = await runStaticSelfCheck(tmpWs, ["static-app/index.html", "static-app/app.js"]);
    assert.ok(
      scCheck1.issues.some((i) => i.kind === "missing_asset" && i.message.includes("missing.css")),
      "Must flag missing referenced stylesheet"
    );
    assert.ok(
      scCheck1.issues.some((i) => i.kind === "unbound_control" && i.message.includes("#swFollow")),
      "Must flag unbound #swFollow button"
    );
    assert.ok(
      !scCheck1.issues.some((i) => i.message.includes("#okBtn")),
      "Must NOT flag bound #okBtn"
    );
    assert.ok(
      !scCheck1.issues.some((i) => i.message.includes("#helperBtn")),
      "Must NOT flag helper-wired #helperBtn"
    );

    // Verify JS syntax error detection
    await writeFile(path.join(scDir, "broken.js"), "function x( { return 1;", "utf8");
    const scSyntax = await runStaticSelfCheck(tmpWs, ["static-app/broken.js"]);
    assert.ok(
      scSyntax.issues.some((i) => i.kind === "js_syntax" && i.file.includes("broken.js")),
      "Must catch JS syntax errors"
    );

    // Verify end-to-end static check blocks premature writeAndStop on unbound #swFollow, then passes once wired!
    const scReg = new BusinessToolRegistry();
    registerWorkspaceTools(scReg, { workspaceRoot: tmpWs });
    let scStep = 0;
    const scFeedbackSeen: string[] = [];
    const scSession = new LeanAgentSession({
      driver: {
        name: "mock-static-check",
        vendor: "deepseek",
        async generate(req) {
          scStep++;
          for (const m of req.messages) {
            if (m.role === "user" && String(m.content).includes("[STATIC_CHECK]")) {
              scFeedbackSeen.push(String(m.content));
            }
          }
          if (scStep === 1) {
            return {
              text: `<lean_file path="sc-e2e/index.html"><button id="swFollow">自由视角</button><script>const swFollow = document.getElementById('swFollow');</script></lean_file>`,
              toolCalls: [],
              usage: {
                inputTokens: 1000,
                cachedInputTokens: 0,
                cacheWriteInputTokens: 0,
                outputTokens: 60,
                reasoningOutputTokens: 0,
                latencyMs: 10,
              },
            };
          }
          return {
            text: `<lean_file path="sc-e2e/index.html"><button id="swFollow">自由视角</button><script>const swFollow = document.getElementById('swFollow'); swFollow.addEventListener('click', () => {});</script></lean_file>`,
            toolCalls: [],
            usage: {
              inputTokens: 1200,
              cachedInputTokens: 900,
              cacheWriteInputTokens: 0,
              outputTokens: 60,
              reasoningOutputTokens: 0,
              latencyMs: 10,
            },
          };
        },
      },
      registry: scReg,
      workspaceRoot: tmpWs,
      thinkingMode: "turbo",
      writeAndStop: true,
    });
    const scRes = await scSession.runTurn("做一个跟随视角开关页");
    assert.equal(scRes.steps, 2, "Must trigger 1 fix step when #swFollow is unbound");
    assert.ok(scFeedbackSeen.length > 0 && scFeedbackSeen[0]!.includes("#swFollow"));
    console.log(
      `[20/20] Zero-token static self-check verified (syntax, missing assets, unbound DOM, ${scCheck1.durationMs}ms)`
    );

    // [21/21] Ephemeral visual-check image stripping (latest-only projection + commit cleanup)
    const imgHistory: AgentMessage[] = [
      {
        id: "img_u1",
        role: "user",
        text: "Round 1 screenshot",
        images: [{ mimeType: "image/jpeg", dataBase64: "OLD_IMAGE_DATA" }],
        timestamp: 1,
      },
      {
        id: "img_a1",
        role: "assistant",
        committed: true,
        text: "Fixed",
        toolCalls: [],
        timestamp: 2,
      },
      {
        id: "img_u2",
        role: "user",
        text: "Round 2 screenshot",
        images: [
          { mimeType: "image/jpeg", dataBase64: "STALE_IN_SAME_MSG" },
          { mimeType: "image/jpeg", dataBase64: "LATEST_IMAGE_DATA" },
        ],
        timestamp: 3,
      },
    ];
    const projImgs = projectToLlmMessages(imgHistory);
    assert.equal(
      projImgs[0]!.role === "user" ? projImgs[0]!.images : undefined,
      undefined,
      "Older user messages must NEVER keep screenshot images in projected view"
    );
    assert.equal(
      projImgs[2]!.role === "user" ? projImgs[2]!.images?.length : 0,
      1,
      "Only the single latest screenshot may be projected"
    );
    assert.equal(
      projImgs[2]!.role === "user" ? projImgs[2]!.images?.[0]?.dataBase64 : "",
      "LATEST_IMAGE_DATA"
    );
    commitActiveTurn(imgHistory);
    assert.ok(
      imgHistory.every((m) => m.role !== "user" || !m.images),
      "commitActiveTurn must strip all ephemeral images so screenshots never bloat KV cache or disk sessions"
    );
    console.log(
      "[21/21] Visual-check ephemeral image projection (keep latest 1) & commit stripping verified"
    );
  } finally {
    await rm(tmpWs, { recursive: true, force: true });
  }

  console.log("\nALL TESTS PASSED!");
}

runAllTests().catch((err) => {
  console.error(err);
  process.exit(1);
});
