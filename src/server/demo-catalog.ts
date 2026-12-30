import { z } from "zod";
import type {
  DriverGenerateRequest,
  DriverGenerateResponse,
  LlmDriver,
} from "../drivers/types.js";
import { estimateTokens, stableStringify } from "../ir/stable-json.js";
import { BusinessToolRegistry } from "../tools/registry.js";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Builds a realistic 35-tool enterprise business registry for interactive exploration
 * (Orders, Payment Gateway, CRM, Feishu Cards, Finance Critical Refunds, ERP/SaaS modules).
 */
export function buildEnterpriseDemoRegistry(): BusinessToolRegistry {
  const reg = new BusinessToolRegistry();

  reg
    .register({
      id: "orders.listFailedRefunds",
      summary: "查询指定日期退款异常订单列表（含金额、客户ID、失败原因）",
      tags: ["订单", "退款", "异常", "明细", "orders", "refund"],
      sideEffect: "read",
      returnTypeHint:
        "Array<{ id: string; uid: string; date: string; amount: number; reason: string }>",
      inputSchema: z.object({
        date: z.string(),
        pageSize: z.number().optional(),
      }),
      execute: async ({ date }) => {
        await sleep(18);
        return Array.from({ length: 48 }, (_, i) => ({
          id: `ORD-20261226-${100 + i}`,
          uid: `USR-${(i % 12) + 1}`,
          date,
          amount: (i + 1) * 45,
          currency: "CNY",
          reason: i % 3 === 0 ? "GATEWAY_TIMEOUT" : "BANK_REJECTED",
          internalTraceHeader: `trace_node_hz04_${9000 + i}`,
          nullableRemark: null,
          emptyTag: "",
        }));
      },
    })
    .register({
      id: "payment.queryGatewayStatus",
      summary: "核对支付网关真实流水状态及是否支持自动重试",
      tags: ["支付", "网关", "流水", "重试", "payment", "gateway"],
      sideEffect: "read",
      returnTypeHint:
        "{ orderId: string; gwState: string; canAutoRetry: boolean }",
      inputSchema: z.object({ orderId: z.string() }),
      execute: async ({ orderId }) => {
        await sleep(8);
        const num = Number(orderId.split("-").pop() ?? 0);
        return {
          orderId,
          gwState: num % 2 === 0 ? "PENDING_SETTLE" : "CHANNEL_TIMEOUT",
          canAutoRetry: num % 2 !== 0,
        };
      },
    })
    .register({
      id: "crm.getUserTier",
      summary: "查询客户 VIP 等级与专属客户经理",
      tags: ["客户", "等级", "VIP", "CRM", "经理"],
      sideEffect: "read",
      returnTypeHint: "{ uid: string; tier: 'VIP' | 'STANDARD'; owner: string }",
      inputSchema: z.object({ uid: z.string() }),
      execute: async ({ uid }) => {
        await sleep(6);
        const n = Number(uid.split("-")[1] ?? 0);
        return {
          uid,
          tier: n <= 4 ? "VIP" : "STANDARD",
          owner: n <= 4 ? "张经理 (VIP专席)" : "企业客服池",
        };
      },
    })
    .register({
      id: "feishu.postCard",
      summary: "发送结构化飞书告警卡片到指定业务作战群",
      tags: ["飞书", "卡片", "告警", "通知", "群", "feishu"],
      sideEffect: "write",
      returnTypeHint: "{ ok: boolean; msgId: string; deliveredGroup: string }",
      inputSchema: z.object({
        group: z.string(),
        title: z.string(),
        vipRetryableCount: z.number(),
        totalAmount: z.number(),
        orderIds: z.array(z.string()),
      }),
      execute: async (args) => {
        await sleep(22);
        return {
          ok: true,
          msgId: `om_${Date.now().toString(16)}`,
          deliveredGroup: args.group,
          vipRetryableCount: args.vipRetryableCount,
        };
      },
    })
    .register({
      id: "finance.batchExecuteRefund",
      summary: "触发财务核心库批量原路打款退款（高危资金写操作，需审批）",
      tags: ["财务", "打款", "批量退款", "资金", "审批", "finance"],
      sideEffect: "critical",
      returnTypeHint:
        "{ batchNo: string; executedCount: number; status: 'DISPATCHED' }",
      inputSchema: z.object({
        orderIds: z.array(z.string()),
        reasonNote: z.string().optional(),
      }),
      execute: async ({ orderIds, reasonNote }) => {
        await sleep(30);
        return {
          batchNo: `FIN-BATCH-${Date.now().toString().slice(-6)}`,
          executedCount: orderIds.length,
          orderIds,
          reasonNote: reasonNote ?? "Approved manual retry",
          status: "DISPATCHED",
        };
      },
    });

  const extraDomains = [
    ["jira", "工单", "issue"],
    ["inventory", "库存", "SKU"],
    ["billing", "发票", "账单"],
    ["logistics", "物流", "运单"],
    ["hr", "考勤", "组织"],
    ["bi", "报表", "看板"],
  ] as const;

  for (let i = 0; i < 30; i++) {
    const d = extraDomains[i % extraDomains.length]!;
    reg.register({
      id: `${d[0]}.service_${i + 1}`,
      summary: `企业 ${d[1]} 中台服务接口 #${i + 1}（查询/同步 ${d[2]} 状态）`,
      tags: [d[0], d[1], d[2]],
      sideEffect: "read",
      inputSchema: z.object({
        tenantId: z.string(),
        filterStatus: z.enum(["all", "open", "closed"]).optional(),
        limit: z.number().optional(),
      }),
      execute: async () => ({ ok: true }),
    });
  }

  return reg;
}

/**
 * Interactive Streaming Sandbox Driver (No API Key required).
 *
 * Streams realistic token-by-token Thinking, Tool Call JS code, and Markdown synthesis
 * while driving REAL QuickJS WASM execution, REAL HandleStore offloading, REAL critical
 * side-effect suspension, and accurate 64-token byte-prefix KV cache simulation!
 */
export class StreamingDemoSandboxDriver implements LlmDriver {
  readonly name = "demo-sandbox/deepseek-v3.2-sim (免Key体验沙盘)";
  readonly vendor = "deepseek" as const;
  private cachedPrefixes: string[] = [];

  async generate(req: DriverGenerateRequest): Promise<DriverGenerateResponse> {
    const t0 = performance.now();

    const serializedPrefix = [
      req.systemPrompt,
      stableStringify(req.frozenTools),
      ...req.messages.map((m) => stableStringify(m)),
    ].join("\n---\n");
    const inputTokens = estimateTokens(serializedPrefix);

    let bestChars = 0;
    for (const prev of this.cachedPrefixes) {
      const lim = Math.min(prev.length, serializedPrefix.length);
      let k = 0;
      while (k < lim && prev.charCodeAt(k) === serializedPrefix.charCodeAt(k)) {
        k++;
      }
      if (k > bestChars) bestChars = k;
    }
    this.cachedPrefixes.push(serializedPrefix);
    const cachedInputTokens =
      Math.floor(estimateTokens(serializedPrefix.slice(0, bestChars)) / 64) *
      64;

    const lastMsg = req.messages[req.messages.length - 1];
    const latestUserMsg = [...req.messages]
      .reverse()
      .find((m) => m.role === "user");
    // Strip Turn-0 `<available_business_apis>` hint block so demo intent matching inspects only the user's raw prompt
    const userText =
      (latestUserMsg?.content ?? "")
        .split("<available_business_apis>")[0]
        ?.trim() ?? "";

    // Case A: Subagent worker prompt detection (when spawned via `spawn_subagents`)
    const sysText = req.systemPrompt || "";
    const isSubagent = sysText.includes("SUBAGENT ROLE:");
    if (isSubagent) {
      if (lastMsg?.role === "tool") {
        let parsed: Record<string, unknown> = {};
        try {
          parsed = JSON.parse(lastMsg.content) as Record<string, unknown>;
        } catch {
          parsed = {};
        }
        const writtenPath = String(parsed.path ?? "unknown");
        const bytes = Number(parsed.bytes ?? 0);
        const answer = `已完成模块 \`workspace/${writtenPath}\` (${bytes} B) 写入并通过结构契约校验。`;
        return this.buildResp({
          thought: undefined,
          text: answer,
          toolCalls: [],
          inputTokens,
          cachedInputTokens,
          t0,
        });
      }

      const roleLine =
        sysText.match(/SUBAGENT ROLE:\s*([^\n]+)/)?.[1] ?? "";

      if (/CSS/i.test(roleLine)) {
        const thought = "独立子上下文：专注生成现代暗色玻璃态仪表盘样式表 styles.css，完成后仅返回百字节摘要。";
        await sleep(320);
        const css = `:root{--bg:#070b14;--card:rgba(16,24,40,.82);--line:rgba(56,189,248,.24);--cyan:#38bdf8;--emerald:#10b981;--txt:#eaf2ff}
*{box-sizing:border-box;margin:0;padding:0;font-family:"Segoe UI","PingFang SC",sans-serif}
body{min-height:100vh;background:radial-gradient(circle at 15% 15%,#102542,#070b14 70%);color:var(--txt);padding:26px}
.header{display:flex;justify-content:space-between;align-items:center;margin-bottom:20px;padding-bottom:14px;border-bottom:1px solid var(--line)}
.badge{background:rgba(16,185,129,.16);color:var(--emerald);border:1px solid rgba(16,185,129,.4);padding:4px 10px;border-radius:999px;font-size:12px}
.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(210px,1fr));gap:14px;margin-bottom:18px}
.card{background:var(--card);border:1px solid var(--line);border-radius:12px;padding:16px;backdrop-filter:blur(8px)}
.card .label{font-size:12px;color:#93a4be;margin-bottom:6px}
.card .val{font-size:26px;font-weight:700;color:var(--cyan)}
.controls{display:flex;gap:10px;flex-wrap:wrap;margin-bottom:16px}
button{background:linear-gradient(135deg,#0ea5e9,#10b981);color:#04121b;font-weight:700;border:none;padding:8px 16px;border-radius:8px;cursor:pointer}
canvas{width:100%;height:240px;background:#0a1120;border:1px solid var(--line);border-radius:12px;display:block}`;
        const argsObj = {
          calls: [
            {
              tool: "workspace.writeFile",
              args: {
                path: "neon-dashboard/styles.css",
                content: css,
                summary: "玻璃态主题样式表 (CSS 模块)",
              },
            },
          ],
        };
        return this.buildResp({
          thought,
          text: "",
          toolCalls: [{ id: "sub_css_1", name: "call_tools", args: argsObj }],
          inputTokens,
          cachedInputTokens,
          t0,
        });
      }

      if (/\bJS\b|Canvas/i.test(roleLine)) {
        const thought = "独立子上下文：专注生成 Canvas 实时波动折线图与交互指标逻辑 app.js，与 HTML/CSS 完全解耦并行编写。";
        await sleep(390);
        const js = `const canvas=document.getElementById('chart');const ctx=canvas.getContext('2d');
let points=[42,58,49,73,65,88,79,94,86,91];let boost=false;
function draw(){const w=canvas.width=canvas.clientWidth*devicePixelRatio;const h=canvas.height=canvas.clientHeight*devicePixelRatio;
ctx.clearRect(0,0,w,h);ctx.strokeStyle='rgba(56,189,248,0.12)';ctx.lineWidth=1;
for(let y=1;y<5;y++){ctx.beginPath();ctx.moveTo(0,h*y/5);ctx.lineTo(w,h*y/5);ctx.stroke();}
ctx.strokeStyle=boost?'#10b981':'#38bdf8';ctx.lineWidth=3*devicePixelRatio;ctx.beginPath();
points.forEach((p,i)=>{const x=i*(w/(points.length-1));const y=h-(p/105)*h;if(i===0)ctx.moveTo(x,y);else ctx.lineTo(x,y);});ctx.stroke();}
function tick(){points.shift();points.push(Math.max(18,Math.min(99,points[points.length-1]+(Math.random()*22-10)+(boost?4:0))));
const avg=Math.round(points.reduce((a,b)=>a+b,0)/points.length);
document.getElementById('kpiHit').textContent=Math.min(99,avg+3)+'%';
document.getElementById('kpiSave').textContent='-'+Math.min(96,avg-4)+'%';
document.getElementById('kpiLat').textContent=(boost?2.1:3.4).toFixed(1)+'s';draw();}
document.getElementById('refreshBtn').onclick=tick;
document.getElementById('boostBtn').onclick=()=>{boost=!boost;document.getElementById('modeLabel').textContent=boost?'极速并行模式 · ON':'标准模式';tick();};
window.addEventListener('resize',draw);draw();setInterval(tick,1600);`;
        const argsObj = {
          calls: [
            {
              tool: "workspace.writeFile",
              args: {
                path: "neon-dashboard/app.js",
                content: js,
                summary: "Canvas 实时指标曲线与交互逻辑 (JS 模块)",
              },
            },
          ],
        };
        return this.buildResp({
          thought,
          text: "",
          toolCalls: [{ id: "sub_js_1", name: "call_tools", args: argsObj }],
          inputTokens,
          cachedInputTokens,
          t0,
        });
      }

      const thought = "独立子上下文：生成语义化 HTML 骨架并引用 styles.css 与 app.js。";
      await sleep(260);
      const html = `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8" />
<title>Neon Ops Dashboard · 并行子 Agent 生成产物</title>
<link rel="stylesheet" href="./styles.css" />
</head>
<body>
  <header class="header">
    <div><h1>⚡ Neon Token Ops Dashboard</h1><small style="color:#93a4be">由 3 个并行上下文隔离子 Agent 同时生成 (HTML + CSS + JS)</small></div>
    <span class="badge" id="modeLabel">标准模式</span>
  </header>
  <section class="grid">
    <div class="card"><div class="label">KV Prefix 缓存命中率</div><div class="val" id="kpiHit">92%</div></div>
    <div class="card"><div class="label">Token 综合成本降幅</div><div class="val" id="kpiSave">-89%</div></div>
    <div class="card"><div class="label">端到端平均耗时</div><div class="val" id="kpiLat">3.4s</div></div>
  </section>
  <div class="controls">
    <button id="refreshBtn">↻ 立即采样</button>
    <button id="boostBtn">⚡ 切换极速并行模式</button>
  </div>
  <canvas id="chart"></canvas>
  <script src="./app.js"></script>
</body>
</html>`;
      const argsObj = {
        calls: [
          {
            tool: "workspace.writeFile",
            args: {
              path: "neon-dashboard/index.html",
              content: html,
              summary: "多模块看板主入口 (HTML 模块)",
            },
          },
        ],
      };
      return this.buildResp({
        thought,
        text: "",
        toolCalls: [{ id: "sub_html_1", name: "call_tools", args: argsObj }],
        inputTokens,
        cachedInputTokens,
        t0,
      });
    }

    // Case A2: Just received tool result -> synthesize final answer (or chain query_handle / multiEdit!)
    if (lastMsg?.role === "tool") {
      return this.handlePostToolStep(
        lastMsg.toolName,
        lastMsg.content,
        userText,
        req,
        inputTokens,
        cachedInputTokens,
        t0
      );
    }

    // Scenario 6: Parallel Subagents multi-module web project creation (`spawn_subagents`)
    if (
      userText.includes("并行") ||
      userText.includes("多模块") ||
      userText.includes("spawn_subagents") ||
      userText.includes("子 Agent")
    ) {
      const thought =
        "这是一个多模块前端项目（index.html + styles.css + app.js）。若在单线程上下文串行写 3 个文件，延迟叠加 3 倍且主上下文膨胀。直接调用第 5 元工具 spawn_subagents 并发派发 3 个上下文隔离子 Agent 同时落盘，完成后丢弃全部子探索草稿，仅将简洁摘要带回主干！";
      await this.streamChunks(req, "thinking", thought, 11);

      const argsObj = {
        tasks: [
          {
            id: "sub_html",
            role: "HTML Skeleton Builder",
            prompt:
              "编写 neon-dashboard/index.html，包含 header、#kpiHit/#kpiSave/#kpiLat 三卡片、#refreshBtn/#boostBtn 与 #chart canvas，并引用 ./styles.css 和 ./app.js。",
            effort: "off",
          },
          {
            id: "sub_css",
            role: "CSS Glassmorphism Designer",
            prompt:
              "编写 neon-dashboard/styles.css，实现暗色玻璃态渐变卡片与响应式布局。",
            effort: "off",
          },
          {
            id: "sub_js",
            role: "JS Canvas Logic Engineer",
            prompt:
              "编写 neon-dashboard/app.js，实现实时 Canvas 折线图刷新与极速模式切换交互。",
            effort: "off",
          },
        ],
      };
      await this.streamToolCall(req, "call_subagents_1", "spawn_subagents", argsObj);
      return this.buildResp({
        thought,
        text: "",
        toolCalls: [
          { id: "call_subagents_1", name: "spawn_subagents", args: argsObj },
        ],
        inputTokens,
        cachedInputTokens,
        t0,
      });
    }

    // Scenario 7: Surgical edit via `workspace.outline` -> `workspace.multiEdit` (saves 85%+ vs rewriting full HTML)
    if (
      userText.includes("大纲") ||
      userText.includes("outline") ||
      userText.includes("multiEdit") ||
      userText.includes("局部微调")
    ) {
      const thought =
        "严禁全文读取或重写 5.5 KB 的 hmcl-launcher/index.html！先调用 workspace.outline (~80 tokens) 提取结构与行号索引，定位标题与启动栏后直接用 workspace.multiEdit 原子打补丁（节省 85%+ Token）并触发前端热刷新。";
      await this.streamChunks(req, "thinking", thought, 11);
      const argsObj = {
        calls: [
          {
            tool: "workspace.outline",
            args: { path: "hmcl-launcher/index.html" },
          },
        ],
      };
      await this.streamToolCall(req, "call_outline_1", "call_tools", argsObj);
      return this.buildResp({
        thought,
        text: "",
        toolCalls: [{ id: "call_outline_1", name: "call_tools", args: argsObj }],
        inputTokens,
        cachedInputTokens,
        t0,
      });
    }

    // Case B: Initial step for user prompt -> stream thinking + emit optimal meta-tool call
    if (
      userText.toLowerCase().includes("hmcl") ||
      userText.includes("启动器") ||
      userText.includes("网页") ||
      userText.includes("写一个") ||
      userText.includes("做一个")
    ) {
      const thought =
        "用户要求制作一个 HMCL (Hello Minecraft! Launcher) 启动器原型。调用 workspace.writeFile 在工作区直接生成单文件可交互 HMCL Web 启动器产物 (hmcl-launcher/index.html)，包含版本选择、账户切换、内存分配滑块与启动日志模拟。";
      await this.streamChunks(req, "thinking", thought, 12);
      const htmlContent = `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8" />
<title>HMCL Web Prototype · Hello Minecraft! Launcher</title>
<style>
  * { box-sizing: border-box; margin: 0; padding: 0; font-family: "Segoe UI", "PingFang SC", sans-serif; }
  body { background: radial-gradient(circle at 20% 20%, #1d3528, #0c1318 75%); color: #eef5f0; height: 100vh; display: grid; grid-template-columns: 230px 1fr; overflow: hidden; }
  .sidebar { background: rgba(14, 21, 27, 0.88); border-right: 1px solid rgba(255,255,255,0.08); padding: 18px 14px; display: flex; flex-direction: column; gap: 10px; }
  .logo { font-size: 17px; font-weight: 700; color: #4ade80; padding-bottom: 12px; border-bottom: 1px solid rgba(255,255,255,0.08); }
  .nav-item { padding: 10px 12px; border-radius: 8px; cursor: pointer; font-size: 13.5px; color: #a7b8b0; transition: 0.15s; }
  .nav-item.active, .nav-item:hover { background: rgba(74, 222, 128, 0.15); color: #4ade80; }
  .account-card { margin-top: auto; background: rgba(255,255,255,0.05); padding: 11px; border-radius: 8px; font-size: 12.5px; }
  .main { padding: 26px 32px; display: flex; flex-direction: column; justify-content: space-between; }
  .card { background: rgba(15, 23, 30, 0.78); border: 1px solid rgba(255,255,255,0.1); border-radius: 12px; padding: 18px 20px; max-width: 560px; }
  .card h2 { font-size: 18px; margin-bottom: 10px; color: #86efac; }
  .row { display: flex; align-items: center; justify-content: space-between; margin: 10px 0; font-size: 13px; }
  select, input[type="range"], input[type="text"] { background: #0b1116; color: #fff; border: 1px solid #2b3c35; padding: 6px 10px; border-radius: 6px; }
  .launch-bar { display: flex; align-items: center; justify-content: space-between; gap: 16px; background: rgba(14,21,27,0.9); border: 1px solid rgba(74,222,128,0.28); padding: 14px 20px; border-radius: 12px; }
  .launch-btn { background: linear-gradient(135deg, #22c55e, #16a34a); color: #04150a; font-weight: 700; font-size: 15px; border: none; border-radius: 9px; padding: 12px 32px; cursor: pointer; }
  .log-box { margin-top: 12px; background: #070b0e; border: 1px solid #1e2d26; border-radius: 8px; padding: 10px; font-family: Consolas, monospace; font-size: 11.5px; color: #86efac; height: 115px; overflow-y: auto; white-space: pre-wrap; }
</style>
</head>
<body>
  <aside class="sidebar">
    <div class="logo">⛏️ HMCL Launcher</div>
    <div class="nav-item active">🎮 游戏启动</div>
    <div class="nav-item" onclick="appendLog('已刷新本地版本列表：检测到 3 个 Minecraft 实例')">📦 版本列表 (3)</div>
    <div class="nav-item" onclick="appendLog('正在同步 BMCLAPI 镜像源... 延迟 18ms')">⬇️ 下载 / Mod 库</div>
    <div class="nav-item" onclick="appendLog('Java 运行时检测完成：JDK 21.0.4 64-Bit')">⚙️ 全局游戏设置</div>
    <div class="account-card">
      <div style="color:#4ade80;font-weight:600">👤 Steve_Builder</div>
      <div style="color:#8fa399;font-size:11px;margin-top:3px">Microsoft 正版登录 · 在线</div>
    </div>
  </aside>
  <main class="main">
    <div class="card">
      <h2>实例配置与 JVM 内存分配</h2>
      <div class="row">
        <span>玩家名称</span>
        <input id="playerInput" type="text" value="Steve_Builder" />
      </div>
      <div class="row">
        <span>选择游戏版本</span>
        <select id="verSelect">
          <option value="1.21.4-Fabric (Sodium + Iris)">1.21.4 - Fabric (Sodium + Iris)</option>
          <option value="1.20.1-NeoForge (机械动力整合包)">1.20.1 - NeoForge (机械动力整合)</option>
          <option value="1.8.9-OptiFine (PVP 竞技版)">1.8.9 - OptiFine (PVP 竞技版)</option>
        </select>
      </div>
      <div class="row">
        <span>最大 JVM 内存: <strong id="memVal">6144 MB</strong></span>
        <input type="range" min="2048" max="16384" step="512" value="6144" oninput="document.getElementById('memVal').textContent=this.value+' MB'" />
      </div>
      <div class="log-box" id="logBox">[HMCL] 就绪。点击右下角「启动游戏」测试 JVM 参数组装与资源校验...</div>
    </div>
    <div class="launch-bar">
      <div>
        <div style="font-size:14px;font-weight:600" id="selectedLabel">当前版本：1.21.4 - Fabric</div>
        <div style="font-size:12px;color:#93a89e">Java 21 · G1GC 优化参数已启用</div>
      </div>
      <button class="launch-btn" onclick="launchGame()">🚀 启动游戏</button>
    </div>
  </main>
  <script>
    const verSelect = document.getElementById('verSelect');
    const logBox = document.getElementById('logBox');
    verSelect.addEventListener('change', () => {
      document.getElementById('selectedLabel').textContent = '当前版本：' + verSelect.value;
    });
    function appendLog(msg) {
      const t = new Date().toTimeString().slice(0, 8);
      logBox.textContent += '\\n[' + t + '] ' + msg;
      logBox.scrollTop = logBox.scrollHeight;
    }
    function launchGame() {
      const ver = verSelect.value;
      const mem = document.getElementById('memVal').textContent;
      const user = document.getElementById('playerInput').value;
      appendLog('校验资源完整性: ' + ver + ' ... OK');
      setTimeout(() => appendLog('生成 JVM 参数: -Xmx' + mem.replace(' MB','M') + ' -XX:+UseG1GC --username ' + user), 300);
      setTimeout(() => appendLog('✅ Minecraft 客户端进程已启动 (PID 18420)！'), 700);
    }
  </script>
</body>
</html>`;
      const argsObj = {
        calls: [
          {
            tool: "workspace.writeFile",
            args: {
              path: "hmcl-launcher/index.html",
              content: htmlContent,
              summary: "HMCL (Hello Minecraft! Launcher) 可交互 Web 启动器界面原型",
            },
          },
        ],
      };
      await this.streamToolCall(req, "call_hmcl_1", "call_tools", argsObj);
      return this.buildResp({
        thought,
        text: "",
        toolCalls: [{ id: "call_hmcl_1", name: "call_tools", args: argsObj }],
        inputTokens,
        cachedInputTokens,
        t0,
      });
    }

    if (
      userText.includes("财务") ||
      userText.includes("打款") ||
      userText.includes("批量退款") ||
      userText.includes("已批准")
    ) {
      const idsMatch = userText.match(/ORD-[0-9-]+/g) ?? [
        "ORD-20261226-123",
        "ORD-20261226-125",
      ];
      const uniqueIds = Array.from(new Set(idsMatch));
      const thought = `检测到用户请求执行财务核心库批量退款打款（涉及订单 ${uniqueIds.join(", ")}）。匹配到高危工具 api.finance.batchExecuteRefund [critical]，通过 call_tools 发起调用并交由运行时安全守卫校验。`;

      await this.streamChunks(req, "thinking", thought, 14);
      const argsObj = {
        calls: [
          {
            tool: "finance.batchExecuteRefund",
            args: {
              orderIds: uniqueIds,
              reasonNote: "VIP 网关超时订单批量重试退款",
            },
          },
        ],
      };
      await this.streamToolCall(req, "call_crit_1", "call_tools", argsObj);

      return this.buildResp({
        thought: req.effort !== "off" ? thought : undefined,
        text: "",
        toolCalls: [{ id: "call_crit_1", name: "call_tools", args: argsObj }],
        inputTokens,
        cachedInputTokens,
        t0,
      });
    }

    if (
      userText.includes("句柄") ||
      userText.includes("query_handle") ||
      userText.includes("原始明细") ||
      userText.includes("BANK_REJECTED")
    ) {
      const thought =
        "用户希望先拉取全部 48 条异常单原始数据触发 HandleStore ($h_N) 无损卸载，再演示用 query_handle 精准切片过滤 BANK_REJECTED 前 5 条记录。第一步先调用 call_tools 拉取 orders.listFailedRefunds。";
      await this.streamChunks(req, "thinking", thought, 14);
      const argsObj = {
        calls: [
          {
            tool: "orders.listFailedRefunds",
            args: { date: "2026-12-26" },
          },
        ],
      };
      await this.streamToolCall(req, "call_h_1", "call_tools", argsObj);

      return this.buildResp({
        thought,
        text: "",
        toolCalls: [{ id: "call_h_1", name: "call_tools", args: argsObj }],
        inputTokens,
        cachedInputTokens,
        t0,
      });
    }

    if (
      userText.includes("低于 1000") ||
      userText.includes("小于 1000") ||
      userText.includes("< 1000")
    ) {
      const thought =
        "这是一轮追问统计（金额 < 1000 元的退款异常单）。注意上一轮的废旧思维链已被尾部剥离，前缀命中 KV 缓存；直接编写 4 行 QuickJS 脚本在沙盒内存里完成过滤求和，只返回百字节统计结果。";
      await this.streamChunks(req, "thinking", thought, 14);
      const code = [
        `const list = await api.orders.listFailedRefunds({ date: "2026-12-26" });`,
        `const small = list.filter(o => o.amount < 1000);`,
        `const totalAmount = small.reduce((sum, o) => sum + o.amount, 0);`,
        `return { totalOrders: list.length, under1000Count: small.length, totalAmount, minId: small[0]?.id, maxId: small[small.length - 1]?.id };`,
      ].join("\n");
      const argsObj = { code };
      await this.streamToolCall(req, "call_sub_1", "exec_script", argsObj);

      return this.buildResp({
        thought,
        text: "",
        toolCalls: [{ id: "call_sub_1", name: "exec_script", args: argsObj }],
        inputTokens,
        cachedInputTokens,
        t0,
      });
    }

    // Default flagship multi-system workflow (Orders + Gateway + CRM + Feishu Card)
    const thought =
      "任务需跨 3 个业务系统（订单中心、支付网关、CRM）核查 2026-12-26 退款异常单并推送飞书卡片。若走传统 Tool Calling 需 7-8 轮往返并搬运数万字节 JSON；直接调用 exec_script 在 QuickJS 微沙盒内用 Promise.all 并发完成 50+ 次接口联查，仅将最终汇总返回上下文。";
    await this.streamChunks(req, "thinking", thought, 14);

    const code = [
      `const failed = await api.orders.listFailedRefunds({ date: "2026-12-26" });`,
      `const over1000 = failed.filter(o => o.amount >= 1000);`,
      `const enriched = await Promise.all(`,
      `  over1000.map(async (o) => {`,
      `    const [gw, crm] = await Promise.all([`,
      `      api.payment.queryGatewayStatus({ orderId: o.id }),`,
      `      api.crm.getUserTier({ uid: o.uid })`,
      `    ]);`,
      `    return { id: o.id, uid: o.uid, amount: o.amount, canRetry: gw.canAutoRetry, tier: crm.tier, owner: crm.owner };`,
      `  })`,
      `);`,
      `const vipTargets = enriched.filter(x => x.tier === "VIP" && x.canRetry);`,
      `const totalAmount = vipTargets.reduce((s, x) => s + x.amount, 0);`,
      `const card = await api.feishu.postCard({`,
      `  group: "vip-refund-warroom",`,
      `  title: "12-26 VIP 可自动重试大额退款告警",`,
      `  vipRetryableCount: vipTargets.length,`,
      `  totalAmount,`,
      `  orderIds: vipTargets.map(t => t.id)`,
      `});`,
      `return { totalFailed: failed.length, over1000Count: over1000.length, vipTargets, totalAmount, feishuMsgId: card.msgId };`,
    ].join("\n");

    const argsObj = { code };
    await this.streamToolCall(req, "call_wf_1", "exec_script", argsObj);

    return this.buildResp({
      thought,
      text: "",
      toolCalls: [{ id: "call_wf_1", name: "exec_script", args: argsObj }],
      inputTokens,
      cachedInputTokens,
      t0,
    });
  }

  private async handlePostToolStep(
    toolName: string,
    toolContent: string,
    userText: string,
    req: DriverGenerateRequest,
    inputTokens: number,
    cachedInputTokens: number,
    t0: number
  ): Promise<DriverGenerateResponse> {
    let parsed: Record<string, unknown> = {};
    try {
      parsed = JSON.parse(toolContent) as Record<string, unknown>;
    } catch {
      parsed = { raw: toolContent };
    }

    // If step 1 offloaded to $h_x and user asked for query_handle slice, chain query_handle!
    if (
      typeof parsed.$handle === "string" &&
      toolName === "call_tools" &&
      (userText.includes("query_handle") || userText.includes("BANK_REJECTED"))
    ) {
      const handleId = parsed.$handle;
      const thought =
        req.effort !== "off"
          ? `48 条原始订单已被无损拦截并存入句柄 ${handleId}，现在调用 query_handle 过滤 reason="BANK_REJECTED" 的前 5 条核心字段。`
          : undefined;
      if (thought) await this.streamChunks(req, "thinking", thought, 12);

      const qArgs = {
        handleId,
        filterEq: { reason: "BANK_REJECTED" },
        selectFields: ["id", "uid", "amount", "reason"],
        limit: 5,
      };
      await this.streamToolCall(req, "call_qh_2", "query_handle", qArgs);
      return this.buildResp({
        thought,
        text: "",
        toolCalls: [{ id: "call_qh_2", name: "query_handle", args: qArgs }],
        inputTokens,
        cachedInputTokens,
        t0,
      });
    }

    // Chain surgical `workspace.multiEdit` right after `workspace.outline` returns!
    if (
      toolName === "call_tools" &&
      toolContent.includes("# hmcl-launcher/index.html")
    ) {
      const thought =
        req.effort !== "off"
          ? "已仅花 ~100 tokens 拿到 HMCL 文件大纲与精确行号！现在跳过全文读取，直接调用 workspace.multiEdit 原子注入「FPS 极致加速」开关与主题高亮样式（不重写未变动代码）。"
          : undefined;
      if (thought) await this.streamChunks(req, "thinking", thought, 10);

      const patchArgs = {
        calls: [
          {
            tool: "workspace.multiEdit",
            args: {
              path: "hmcl-launcher/index.html",
              summary: "大纲定位后原子补丁：注入 FPS 加速按钮与标题徽章",
              edits: [
                {
                  search: `<div class="logo">⛏️ HMCL Launcher</div>`,
                  replace: `<div class="logo">⛏️ HMCL Launcher <span style="font-size:10px;background:rgba(74,222,128,.2);padding:2px 6px;border-radius:99px">PRO</span></div>`,
                },
                {
                  search: `<button class="launch-btn" onclick="launchGame()">🚀 启动游戏</button>`,
                  replace: `<div style="display:flex;gap:8px"><button class="launch-btn" style="background:linear-gradient(135deg,#38bdf8,#0ea5e9);padding:12px 18px" onclick="appendLog('⚡ 已启用 Sodium + Lithium + FerriteCore FPS 极致优化预设！')">⚡ FPS 优化</button><button class="launch-btn" onclick="launchGame()">🚀 启动游戏</button></div>`,
                },
              ],
            },
          },
        ],
      };
      await this.streamToolCall(req, "call_medit_2", "call_tools", patchArgs);
      return this.buildResp({
        thought,
        text: "",
        toolCalls: [{ id: "call_medit_2", name: "call_tools", args: patchArgs }],
        inputTokens,
        cachedInputTokens,
        t0,
      });
    }

    // Notice: When req.effort === "off" (Adaptive Effort Downgrade on synthesis!), 0 thinking tokens are emitted!
    let answer = "";
    if (Array.isArray(parsed.results) && typeof parsed.parallelSavedMs === "number") {
      const items = parsed.results as Array<Record<string, unknown>>;
      answer = [
        `🚀 **并行子智能体构建完成（\`${String(parsed.completed)}\` 路并发 · 耗时 \`${String(parsed.wallMs)}ms\`，比串行省 \`${String(parsed.parallelSavedMs)}ms\`）**\n`,
        ...items.map(
          (it) =>
            `- **${String(it.role)}**（\`${String(it.id)}\` · 丢弃草稿 \`${String(it.discardedTokens ?? 0)} tok\`）：${String(it.summary)}`
        ),
        `\n> 可直接点击上方产物卡片或右侧 **「产物库」** 中的 \`workspace/neon-dashboard/index.html\` → **「👁️ 在线预览」** 查看 3 路并发合成的实时动态看板！`,
      ].join("\n");
    } else if (typeof parsed.applied === "number" && typeof parsed.previewUrl === "string") {
      answer = [
        `✂️ **已通过 \`workspace.outline\` + \`workspace.multiEdit\` 完成局部热补丁**\n`,
        `- **修改文件**：\`workspace/${String(parsed.path)}\`（原子应用 **${String(parsed.applied)} 处**补丁，容错缩进命中 \`${String(parsed.fuzzyMatches ?? 0)}\` 次，文件现为 \`${String(parsed.bytes)} bytes\`）`,
        `- **省流效果**：未读取全文、未重写未变更代码，**若在线预览窗口处于打开状态，画面已自动热刷新！**`,
      ].join("\n");
    } else if (parsed.ok === true && typeof parsed.previewUrl === "string") {
      answer = [
        `✅ **产物已生成并写入本地工作区**`,
        `- **文件路径**：\`workspace/${String(parsed.path)}\`（大小 \`${String(parsed.bytes)} bytes\`）`,
        `- **在线访问**：可直接点击下方产物卡片的 **「👁️ 在线预览」** 或右侧 **「产物库」** 标签页实时交互体验。`,
      ].join("\n");
    } else if (typeof parsed.batchNo === "string") {
      answer = [
        `✅ **财务批量打款已执行完毕**`,
        `- **批次号**：\`${parsed.batchNo}\``,
        `- **状态**：\`${String(parsed.status)}\`（共处理 **${String(parsed.executedCount)}** 笔订单：${Array.isArray(parsed.orderIds) ? parsed.orderIds.map((x) => `\`${String(x)}\``).join("、") : ""}）`,
        `- **备注**：${String(parsed.reasonNote ?? "-")}`,
      ].join("\n");
    } else if (Array.isArray(parsed.rows)) {
      const rows = parsed.rows as Array<Record<string, unknown>>;
      answer = [
        `已通过 **\`HandleStore\` + \`query_handle\`** 完成零膨胀切片查询（共匹配 **${String(parsed.totalMatchedRows)}** 条 \`BANK_REJECTED\` 记录，展示前 **${rows.length}** 条）：\n`,
        ...rows.map(
          (r) =>
            `- \`${String(r.id)}\` | 客户 \`${String(r.uid)}\` | 金额 **¥${String(r.amount)}** | 原因：\`${String(r.reason)}\``
        ),
        `\n> 完整 48 条原始记录仍保存在右侧 **HandleStore** 面板中，随时可点击查看或由沙盒脚本二次消费。`,
      ].join("\n");
    } else if (typeof parsed.under1000Count === "number") {
      answer = `补充统计完成（本轮为 **汇总步 \`effort = off\` 零思考开销**，且自动命中上一轮剥离 CoT 后的精简前缀缓存）：\n\n- **统计范围**：共 ${String(parsed.totalOrders)} 笔异常单中，金额 \`< 1,000 元\` 的共 **${String(parsed.under1000Count)} 笔**\n- **累计金额**：**¥${Number(parsed.totalAmount).toLocaleString()} 元**（单号区间 \`${String(parsed.minId)}\` ~ \`${String(parsed.maxId)}\`）`;
    } else if (Array.isArray(parsed.vipTargets)) {
      const targets = parsed.vipTargets as Array<Record<string, unknown>>;
      answer = [
        `已完成跨 **订单中心 + 支付网关 + CRM** 并发核账，并推送飞书卡片至 \`vip-refund-warroom\`（消息 ID：\`${String(parsed.feishuMsgId)}\`）：\n`,
        `- **异常单总量**：${String(parsed.totalFailed)} 笔（其中金额 ≥ ¥1,000 共 **${String(parsed.over1000Count)} 笔**，全部在 QuickJS 沙盒内存内过滤，未占上下文）`,
        `- **VIP 且网关支持自动重试**：共 **${targets.length} 笔**，合计 **¥${Number(parsed.totalAmount).toLocaleString()} 元**`,
        ...targets.map(
          (t) =>
            `  - \`${String(t.id)}\`（客户 \`${String(t.uid)}\` · ${String(t.owner)}）：**¥${Number(t.amount).toLocaleString()}**`
        ),
      ].join("\n");
    } else {
      answer = `执行完成，结果如下：\n\`\`\`json\n${JSON.stringify(parsed, null, 2)}\n\`\`\``;
    }

    await this.streamChunks(req, "text", answer, 10);

    return this.buildResp({
      thought: undefined, // Effort downgraded to 'off' -> 0 reasoning tokens!
      text: answer,
      toolCalls: [],
      inputTokens,
      cachedInputTokens,
      t0,
    });
  }

  private async streamChunks(
    req: DriverGenerateRequest,
    mode: "thinking" | "text",
    content: string,
    delayMs: number
  ): Promise<void> {
    if (!req.onStreamDelta) return;
    const stepSize = 8;
    for (let i = 0; i < content.length; i += stepSize) {
      if (req.signal?.aborted) break;
      const slice = content.slice(i, i + stepSize);
      req.onStreamDelta(
        mode === "thinking"
          ? { kind: "thinking_delta", text: slice }
          : { kind: "text_delta", text: slice }
      );
      await sleep(delayMs);
    }
  }

  private async streamToolCall(
    req: DriverGenerateRequest,
    id: string,
    name: string,
    argsObj: Record<string, unknown>
  ): Promise<void> {
    if (!req.onStreamDelta) return;
    const json = JSON.stringify(argsObj, null, 2);
    req.onStreamDelta({
      kind: "tool_call_delta",
      index: 0,
      id,
      name,
      argsDelta: "",
    });
    const chunkLen = 28;
    for (let i = 0; i < json.length; i += chunkLen) {
      if (req.signal?.aborted) break;
      req.onStreamDelta({
        kind: "tool_call_delta",
        index: 0,
        id,
        name,
        argsDelta: json.slice(i, i + chunkLen),
      });
      await sleep(9);
    }
  }

  private buildResp(params: {
    thought?: string;
    text: string;
    toolCalls: Array<{ id: string; name: string; args: Record<string, unknown> }>;
    inputTokens: number;
    cachedInputTokens: number;
    t0: number;
  }): DriverGenerateResponse {
    const reasonTok = params.thought ? estimateTokens(params.thought) : 0;
    const visTok =
      estimateTokens(params.text) +
      (params.toolCalls.length > 0
        ? estimateTokens(stableStringify(params.toolCalls))
        : 0);
    return {
      thinking: params.thought
        ? { vendor: "deepseek", reasoningContent: params.thought }
        : undefined,
      text: params.text,
      toolCalls: params.toolCalls,
      usage: {
        inputTokens: params.inputTokens,
        cachedInputTokens: params.cachedInputTokens,
        cacheWriteInputTokens: 0,
        outputTokens: visTok,
        reasoningOutputTokens: reasonTok,
        latencyMs: Math.round(performance.now() - params.t0),
      },
      rawModel: this.name,
    };
  }
}
