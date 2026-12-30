# Lean Agent Runtime (`lean-agent-runtime`)

专为**通用多工具业务流 + 商业 API（DeepSeek 官方 & OpenCode Claude / 多厂商）**构建的极简省流、KV 缓存友好型 TypeScript Agent 运行时与 Web 控制台。

核心目标：在使用相同商业模型的条件下，**尽量不牺牲速度与准确率，显著降低 Token 消耗与调用成本**。

---

## 核心特性

1. **顶层前缀 100% 冻结（实测 `984 tokens`）+ Turn-0 尾部 TS 签名注入**
   - 无论注册 30 个还是 500 个业务工具或 MCP 工具，发给模型的 `system` 与 5 个元工具（`discover_tools` / `call_tools` / `exec_script` / `query_handle` / `spawn_subagents`）字节级恒定不变。
   - 中英文 BM25 预路由仅在用户消息尾部注入相关工具的紧凑 TypeScript 签名，长期吃满 **80%–90%+** 商业 API 缓存读取折扣。
2. **QuickJS WASM 隔离微沙盒编排（`exec_script`）**
   - 多步接口串联、并发查询（`Promise.all`）、过滤统计都在本地 WASM 沙盒内消化，中间大 JSON 数据**零进入大模型上下文**。
3. **逐项整形 + 无损 `HandleStore` 指针（`$h_N`）**
   - 业务大表返回超 `1,100 tok` 自动转为无损 `$h_N` 句柄，支持 `query_handle` / `exec_script` 确定性切片。
   - `call_tools` 批量调用逐项独立整形：明确有界的代码读取/大纲工具（`workspace.readFile` / `workspace.outline`）拥有独立内联预算（`3,600 tok`），不会被同行的大返回截断或误卸载。
4. **极速写盘链路：`<lean_file>` 零转义直写 + `writeAndStop`**
   - 支持模型直接在文本中输出 `<lean_file path="...">...</lean_file>` 绕过 JSON 字符串转义开销；纯写入步骤完成后自动跳过冗余的「文件已保存」复述轮次。
   - 内置 `call_tools` 漏写 `tool` 字段自动恢复与异常后禁早停守卫。
5. **双层质量兜底（默认零额外 Token）**
   - **零 Token 本地静态自检**（`src/tools/static-check.ts`，耗时 `1–7ms`）：写入后本地自动执行 JS 语法校验（`vm.Script` + ESM 回退 `node --check`）、HTML 本地引用完整性检查与交互控件事件绑定检查；无问题时 **0 额外开销**。
   - **可选限轮次视觉自检**（默认关闭，可在 Web UI 开启）：复用本机 Chrome / Edge `--headless=new` + Node 原生 WebSocket CDP（零 Playwright 依赖），抓运行异常、白屏、坏图与水平溢出并保存 `1024×640` 紧凑 JPEG；**投影层仅保留最新 1 张图，回合提交即刻销毁**，上限 1–2 轮。
6. **尾部 CoT 剥离 + 经济水线折叠 + 并行子代理**
   - 单轮工具循环内原样保留 DeepSeek `reasoning_content` / Claude `thinking.signature` 防 `400`；回合结束瞬间剥离旧思维链。
   - 支持 `spawn_subagents` 并行隔离工作区与账单汇总，草稿上下文自动丢弃。
7. **MCP 零膨胀桥接 + 本地会话持久化 + SSE Web 控制台**
   - 支持 `stdio` / `http` MCP 接入（顶层前缀增量 `+0 tok`）。
   - 原子落盘 `.data/sessions/`（不保存任何 API Key），支持会话列表、恢复、分支（Fork）与历史产物在线预览/打开所在位置。
   - 内置精确双币种计费（`¥ / $`，含 DeepSeek 北京时间空闲时段 5 折）、上下文窗口切换（`16K–1M`）与 4 段占用透视。

---

## 实测对比数据（`deepseek-flash`）

### 单轮创意动画（SVG 鹈鹕骑自行车，`Balanced`）

| Agent | 总 Token | 耗时 | 费用（标准价） | 步数 |
| :--- | :---: | :---: | :---: | :---: |
| **Lean Agent Runtime** | **`14,800`** | **`34.9s`** | `¥0.0792`（谷时约 `¥0.0396`） | `2` |
| `pi`（用户同机测试） | `~50,000` | — | — | — |
| `dsh`（用户同机测试） | `~150,000` | — | — | — |

### 4 轮多文件长任务（`solar-sim/` 增量开发）

| Agent | 总 Token | 耗时 | 费用（同价卡折算）¹ | 产物体积 |
| :--- | :---: | :---: | :---: | :---: |
| **Lean Agent Runtime** | **`148,124`** | **`121.6s`** | **`¥0.3669`**（谷时约 `¥0.1835`） | `34.9 KB` |
| `dsh`（用户提供） | `23,754,356` | — | — | — |
| `pi`（日志实测） | `60,936,114` | `4,717.3s` (~78.6m) | `¥15.0241`（自记账 `$0.8022`²） | `146.4 KB` |

> **公平性说明**：
> - `solar-sim` 对比中，本运行时处于**无视觉自检**的纯代码生成/增量补丁模式（7 步直出）；而 `pi` 启用了 `bash` + 无头 Chrome 并执行了 **226 步 / 62 张截图**的重度视觉自检与打磨循环（仅输出 Token 就达 `335,065`）。
> - ¹ 同价卡按 DeepSeek 标准价（未命中 `¥2` / 缓存命中 `¥0.2` / 输出 `¥8` 每百万 Token）折算。
> - ² `pi` 日志内置 `cacheRead` 单价为 `$0.006/M`，低于上述标准价 `¥0.2/M`，故其自记账显示 `$0.8022`。

---

## 快速开始

环境要求：**Node.js ≥ 22**（推荐 Node 24，视觉自检需本机安装 Chrome 或 Edge，可选）。

```powershell
# 安装依赖
npm install

# 类型检查 & 全量验证测试 (21/21)
npm run typecheck
npm test

# 启动 Web UI + SSE 实时控制台 (http://localhost:3210)
npm run web

# 运行离线基准对比脚本
npm run demo
```

### 命令行直连真实 API

```powershell
# DeepSeek 官方渠道
$env:DEEPSEEK_API_KEY="sk-xxx"
npm run live

# OpenCode Claude（原生 /messages 协议，自动打滑动 cache_control 断点）
$env:PROVIDER="opencode-claude"
$env:OPENCODE_API_KEY="xxx"
$env:OPENCODE_BASE_URL="https://opencode.ai/zen/v1"
$env:OPENCODE_MODEL="claude-sonnet-4-5"
npm run live
```

也可以直接在 Web UI 的 `⚙️ API 与策略` 面板填入 Key（仅存于浏览器 `localStorage`，**不会写入服务端磁盘或会话文件**），并支持自动拉取模型列表。

---

## 目录结构

```text
src/
  ir/         # 规范消息 IR、稳定 JSON 序列化、定价引擎、尾部 CoT 剥离与投影
  shaper/     # HandleStore 无损句柄卸载与查询
  tools/      # 工具注册表、BM25 预路由、代码大纲、<lean_file>、静态/视觉自检、工作区工具
  sandbox/    # QuickJS WASM 隔离微沙盒
  mcp/        # 零膨胀 MCP 桥接 (stdio / http)
  drivers/    # DeepSeek 官方 / Anthropic 原生 / OpenAI 兼容 (Chat & Responses) 驱动
  loop/       # Agent 核心主循环、writeAndStop、并行子代理
  server/     # Web UI HTTP + SSE 服务端、会话持久化、模型自动发现
public/       # 三栏 Web 控制台前端 (无构建依赖)
tests/        # 端到端与回归验证套件 (21 项)
```

## 安全说明

- `.data/`、`workspace/`、`.env` 默认被 `.gitignore` 排除，避免上传本地会话记录与生成产物。
- 所有工作区读写、源码查看与文件管理器定位接口均经过 `resolveSafeWorkspacePath()` 边界校验，防止目录穿越。
- 标记为 `critical` 的高危工具调用支持人工审批挂起。

## License

[MIT](./LICENSE)
