<div align="center">

# ⚡ Lean Agent Runtime

**专为多工具业务流与商业 API 打造的极简省流、KV 缓存友好型 TypeScript Agent 运行时**

[![Release](https://img.shields.io/github/v/release/txdgw80233-sudo/lean-agent-runtime?color=10b981)](https://github.com/txdgw80233-sudo/lean-agent-runtime/releases/tag/v0.1.0)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)
[![Node.js](https://img.shields.io/badge/Node.js-%E2%89%A5%2022-339933.svg)](https://nodejs.org/)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.8-3178c6.svg)](https://www.typescriptlang.org/)
[![Tests](https://img.shields.io/badge/Tests-21%2F21%20passing-10b981.svg)](#验证与测试)

中文 | [English](./README.en.md)

<br />

<img src="./docs/assets/dashboard.png" alt="Lean Agent Runtime 三栏透视控制台" width="92%" />

<sub>实拍界面：左侧持久化历史会话 · 中间 SSE 流式执行与产物卡片（一键预览 / 源码 / 打开位置 / 下载）· 右侧上下文 4 段占用、实时双币种账单与 KV 缓存命中率</sub>

</div>

---

## 为什么做这个项目？

用商业 API（DeepSeek、Claude、GPT 等）跑多工具 Agent 时，大多数消耗并不是模型“变聪明了”，而是白白浪费在 **4 个结构性漏水点**上：

1. **顶层工具 Schema 膨胀**：注册 30–100 个业务 API / MCP 工具，每轮请求都要重发 10,000+ Token 的 JSON Schema，而且动态增删工具会直接击穿前缀缓存。
2. **中间数据污染上下文**：查询接口返回的巨型 JSON / 日志原封不动塞进对话历史，后续每一轮都在为早已过期的旧数据重复付费。
3. **思维链与多轮截图驻留**：旧轮次的 `reasoning_content` / `thinking` 或调试截图长期留在历史里，让一次简单改网页变成上千万 Token 的滚雪球。
4. **低价值往返轮次**：写完文件后还要再调一次 LLM 重复一句“已保存”，或者因为 JSON 转义 / 漏字段报错白白重试。

**Lean Agent Runtime** 从协议层和运行时内核出发，在不牺牲速度、尽量保证准确的前提下，把商业 API 的 Token 成本压到极致。

---

## 整体架构

```mermaid
flowchart LR
    U["用户输入"] --> R["Turn-0 本地 BM25 预路由<br/>(<1ms, 尾部注入 TS 签名)"]
    R --> P["冻结顶层前缀<br/>System + 5 元工具 = 984 tok"]
    P --> L["商业 API 驱动层<br/>DeepSeek / Claude / OpenAI"]
    L -->|"KV Cache 命中 80%-90%+"| M{"5 个固定元工具"}
    M --> D["discover_tools"]
    M --> C["call_tools<br/>(逐项整形 + 漏字段自愈)"]
    M --> S["exec_script<br/>(QuickJS WASM 沙盒)"]
    M --> H["query_handle<br/>($h_N 无损切片)"]
    M --> W["spawn_subagents<br/>(并行隔离 + 弃草稿)"]
    L -.->|"<lean_file> 零转义直写"| WS["本地 Workspace"]
    C --> WS
    S --> WS
    W --> WS
    WS --> SC["零 Token 静态自检<br/>(语法 / 引用 / DOM 绑定)"]
    SC -->|"可选开关 (上限 1-2 轮)"| VC["限轮视觉自检<br/>(用后即弃 35KB JPEG)"]
    SC -->|"0 问题 → writeAndStop"| T["尾部 CoT 剥离<br/>+ 经济水线折叠"]
    VC --> T
```

---

## 8 大核心机制详解

| 机制 | 解决的痛点 | 实现与效果 |
| :--- | :--- | :--- |
| **1. 冻结前缀 + 尾部 BM25 预路由** | 工具增多导致每轮前缀暴涨、KV 缓存失效 | 顶层永远只有 `system` + 5 个固定元工具（实测 **`984 tok`**）；中英文 BM25 路由在 `<1ms` 内把相关工具的紧凑 TypeScript 签名注入到用户消息尾部，长期吃满 **80%–90%+** 缓存折扣。 |
| **2. QuickJS WASM 微沙盒编排** | 多接口串联与过滤产生大量中间 JSON | `exec_script` 在隔离的 WASM 沙盒内执行 `Promise.all` 并发 RPC，中间数据**零进入大模型上下文**，同时支持 `critical` 高危写操作人工审批挂起。 |
| **3. 逐项整形 + 无损 `HandleStore` (`$h_N`)** | 大返回撑爆上下文，或批量读取互相拖累截断 | 默认超 `1,100 tok` 的业务数据无损卸载至 `$h_N` 指针供切片/grep；`call_tools` 批量调用改为**逐项独立整形**，明确有界的代码读取（`workspace.readFile` / `outline`）拥有 `3,600 tok` 独立内联预算，避免误卸载逼出多余补读轮次。 |
| **4. `<lean_file>` 零转义直写 + `writeAndStop`** | JSON 转义费 Token + 写完文件多余复述轮次 | 模型可直接输出 `<lean_file path="...">...</lean_file>` 绕过转义（省约 18% 输出 Token）；纯写入步骤成功后跳过冗余总结轮次。另含 `call_tools` 漏写 `tool` 字段自动恢复与异常后禁早停守卫。 |
| **5. 零 Token 本地静态自检** | 省掉自检后偶尔出现语法错、漏文件、按钮没绑事件 | 本地 Node.js（`1–7ms`）校验 JS 语法（`vm.Script` + ESM 回退 `node --check`）、HTML 本地引用存在性与交互控件 `addEventListener` 绑定。**0 问题时 0 额外 Token**；发现缺陷才精准回传修复提示（上限 2 次）。 |
| **6. 可选限轮次视觉自检** | 无头截图循环动辄烧掉几千万 Token | **默认关闭**；开启后复用本机 Chrome/Edge `--headless=new` + Node 原生 WebSocket CDP（零 Playwright 依赖），检查 JS 异常、白屏、坏图、横向溢出并抓 1 张 `1024×640` JPEG（`~35 KB`）。**投影层仅保留最新 1 张图，回合提交即销毁**；纯文本 DeepSeek 自动降级为文本探针，0 图片 Token。 |
| **7. 尾部 CoT 剥离 + 经济水线折叠** | 历史思维链和旧观测值反复计费 | 单轮工具循环内原样保留 DeepSeek `reasoning_content` 与 Claude `thinking.signature`（防 `400`）；回合提交瞬间在尾部剥离废旧思维链；陈旧工具输出达经济水线自动折叠为单行桩。 |
| **8. 零膨胀 MCP 桥接 + 并行子代理** | 接入外部 MCP 服务会直接炸掉顶层 Schema | 支持 `stdio` / `http` MCP（顶层前缀增量 **`+0 tok`**）；`spawn_subagents` 支持多文件并发构建，子代理中间草稿自动丢弃，仅汇总最终结果与账单。 |

---

## 实测对比基准（`deepseek-flash`）

### 场景 A：单轮创意动画（SVG 鹈鹕骑自行车，`Balanced`）

| Agent | 总 Token | 耗时 | 费用（标准价） | LLM 步数 |
| :--- | :---: | :---: | :---: | :---: |
| **Lean Agent Runtime** | **`14,800`** | **`34.9s`** | `¥0.0792`（谷时约 `¥0.0396`） | `2` |
| `pi`（同机实测） | `~50,000` | — | — | — |
| `dsh`（同机实测） | `~150,000` | — | — | — |

### 场景 B：4 轮多文件长任务（`solar-sim/` 增量开发）

提示词流程：① 创建多文件太阳系模拟器 → ② 加土星双层倾斜光环与虚线辉光轨道 → ③ 右上角加昼夜星空密度 & 跟随行星开关 → ④ 底部加实时时间轴与 DPR 缩放适配。

| Agent | 总 Token | 步数 | 缓存命中率 | 耗时 | 费用（同价卡折算）¹ | 产物体积 |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: |
| **Lean Agent Runtime** | **`148,124`** | `7` | `81.0%` | **`121.6s`** | **`¥0.3669`**（谷时 ~`¥0.1835`） | `34.9 KB` |
| `dsh`（同机实测） | `23,754,356` | — | — | — | — | — |
| `pi`（日志实测） | `60,936,114` | `226` | `99.8%` | `4,717.3s` (~78.6m) | `¥15.0241`（自记账 `$0.8022`²） | `146.4 KB` |

<details>
<summary><b>展开查看 Lean Agent Runtime vs <code>pi</code> 分轮明细与公平口径说明</b></summary>

#### Lean Agent Runtime（`solar-sim/`，无视觉自检，纯代码生成 + 局部补丁）

| 轮次 | 步数 | 输入 (缓存命中) | 输出正文 | 思考 | 总 Token | 费用 (标准价) | 耗时 |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: |
| #1 创建项目 | 1 | `1,846` (`1,024`) | `10,972` | `13,156` | `25,974` | `¥0.1949` | `75.4s` |
| #2 光环与轨道 | 1 | `13,341` (`1,792`) | `1,415` | `2,201` | `16,957` | `¥0.0524` | `11.7s` |
| #3 两个开关 | 1 | `15,281` (`13,312`) | `1,496` | `1,377` | `18,154` | `¥0.0296` | `9.6s` |
| #4 时间轴与 DPR | 4 | `79,226` (`72,704`) | `1,933` | `5,880` | `87,039` | `¥0.0901` | `24.9s` |
| **总计** | **7** | **`109,694` (`88,832`)** | **`15,816`** | **`22,614`** | **`148,124`** | **`¥0.3669`** | **`121.6s`** |

#### `pi`（日志实测，含 `bash` + 无头 Chrome 62 张截图循环）

| 轮次 | 步数 | 工具调用 | 读入截图 | 未命中输入 | 缓存读取 | 输出 (含思考) | 总 Token | 耗时 |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: |
| #1 创建项目 | 94 | 93 | 33 张 | `57,521` | `15,621,376` | `177,777` | `15,856,674` | `1,435.3s` |
| #2 光环与轨道 | 15 | 14 | 3 张 | `7,246` | `3,545,728` | `15,692` | `3,568,666` | `278.0s` |
| #3 两个开关 | 77 | 76 | 18 张 | `39,872` | `24,921,216` | `93,733` | `25,054,821` | `1,906.7s` |
| #4 时间轴与 DPR | 40 | 39 | 8 张 | `19,482` | `16,388,608` | `47,863` | `16,455,953` | `1,097.3s` |
| **总计** | **226** | **222** | **62 张** | **`124,121`** | **`60,476,928`** | **`335,065`** | **`60,936,114`** | **`4,717.3s`** |

- **口径说明**：本对比并非完全相同的执行模式——`pi` 自动编写 CDP 脚本并执行了 62 次无头截图视觉打磨（因此产物体积更大、耗时约 79 分钟、仅输出 Token 就达 `335,065`）；本运行时采用纯代码生成 + 局部补丁，2 分钟直出。这也是我们随后专门设计**「零 Token 静态自检」+「可选限轮用完即弃视觉自检」**的原因。
- ¹ 同价卡按 DeepSeek 官方标准价（未命中 `¥2` / 缓存命中 `¥0.2` / 输出 `¥8` 每百万 Token）统一折算。
- ² `pi` 日志内置 `cacheRead` 单价为 `$0.006/M`（低于上述标准价 `¥0.2/M`），故其自记账显示 `$0.8022`。

</details>

<p align="center">
  <img src="./docs/assets/solar-sim-preview.png" alt="solar-sim 生成产物预览" width="38%" />
  <br />
  <sub>由本运行时生成的 <code>solar-sim/</code> 实拍预览（土星双层倾斜光环、虚线辉光轨道、行星参数卡、星空密度与跟随视角开关、底部实时时间轴）</sub>
</p>

---

## 工程踩坑实录（已内置修复）

这个内核不是纸上谈兵，以下每个优化都来自真实 DeepSeek 官方 API 压测后的日志复盘：

1. **DeepSeek 思考模式共享 `max_tokens`**：官方 API 只有二元 `thinking` 开关，`reasoning_content` 与正文共用 `max_tokens`；曾把 `Balanced` 设为 `16,384` 导致思维链阶段被截断（`outputTokens: 0`），现思考模式固定保底 `32,768`。
2. **`exec_script` 后过早关思考导致质量下滑**：第 1 步做几何计算、第 2 步写 SVG 时如果贸然切回 `effort: "off"`，会导致细节错位（如鹈鹕嘴遮住眼睛），现已加入构建步骤思考守卫。
3. **`HandleStore` 误卸载 `workspace.readFile`**：早期把 `call_tools` 整包数组送进 `1,100 tok` 阈值，导致合并的 `outline + readFile` 被截断成 `$h_1`，逼出 3 次补读。现改为逐项独立整形 + 代码读取专用预算。
4. **`call_tools` 截断重试漏写 `tool` 字段**：模型在长补丁失败后拆分重试时偶发漏写 `"tool"`，引发无意义报错；现支持按 `name/toolId/id` 及参数结构自动推断，并在本轮发生过错误时禁止 `writeAndStop` 过早截断后续拆步修改。

---

## 模型与协议支持

| 渠道 | 协议端点 | 思考 / 缓存特性 | 多模态视觉自检 |
| :--- | :--- | :--- | :--- |
| **DeepSeek 官方** | `/chat/completions` | 动态 `thinking` 开关 + 北京时间空闲 5 折计费 | 自动降级纯文本探针（0 图 Token） |
| **OpenCode Claude** | 原生 `/messages` | 滑动 `cache_control` 断点 + `signature_delta` 回传 | ✅ 单张低成本 JPEG |
| **OpenCode 其他厂商** | `/chat/completions` & `/responses` | 自动模型拉取 + 404 回退 + `reasoning_effort` 映射 | ✅ `detail: "low"` JPEG |
| **免 Key 体验沙盘** | 内置 35 工具仿真器 | 7 个一键实测场景（核账 / 句柄 / 审批 / 子代理 / 热改） | 仿真演示 |

---

## 快速开始

环境要求：**Node.js ≥ 22**（推荐 Node 24；仅开启可选视觉自检时需要本机安装 Chrome 或 Edge）。

```powershell
# 1. 克隆并安装依赖
git clone https://github.com/txdgw80233-sudo/lean-agent-runtime.git
cd lean-agent-runtime
npm install

# 2. 类型检查 & 全量验证测试 (21/21)
npm run typecheck
npm test

# 3. 启动 Web UI + SSE 实时控制台 (http://localhost:3210)
npm run web

# 4. 运行离线基准对比脚本
npm run demo
```

### 命令行直连真实 API

```powershell
# DeepSeek 官方渠道
$env:DEEPSEEK_API_KEY="sk-xxx"
npm run live

# OpenCode Claude（原生 /messages）
$env:PROVIDER="opencode-claude"
$env:OPENCODE_API_KEY="xxx"
$env:OPENCODE_BASE_URL="https://opencode.ai/zen/v1"
$env:OPENCODE_MODEL="claude-sonnet-4-5"
npm run live
```

也可以直接在 Web UI 的 `⚙️ API 与策略` 抽屉填入 API Key（**仅保存在浏览器 `localStorage`，绝不写入服务端磁盘或会话文件**），支持自动拉取可用模型列表、一键切换思考档位（`Turbo` / `Balanced` / `Deep`）、上下文窗口（`16K–1M`）、币种（`¥ / $`）与可选视觉自检（默认关闭，上限 1–2 轮）。

---

## 目录结构

```text
src/
  ir/         # 规范消息 IR、稳定 JSON 序列化、精确双币种计费、尾部 CoT 剥离与投影
  shaper/     # HandleStore 无损句柄卸载与确定性切片/grep
  tools/      # 工具注册表、BM25 预路由、代码大纲、<lean_file>、静态/视觉自检、工作区工具
  sandbox/    # QuickJS WASM 隔离微沙盒 (Promise.all 并发 RPC)
  mcp/        # 零膨胀 MCP 桥接 (stdio / http，顶层前缀 +0 tok)
  drivers/    # DeepSeek 官方 / Anthropic 原生 / OpenAI 兼容 (Chat & Responses) 驱动
  loop/       # Agent 核心主循环、writeAndStop、并行子代理、错误恢复
  server/     # Web UI HTTP + SSE 服务端、原子会话持久化、模型自动发现
public/       # 零构建依赖的三栏 Web 控制台前端
docs/assets/  # README 实拍界面与产物预览图
tests/        # 端到端与回归验证套件 (21 项)
```

---

## 验证与测试

`npm test` 覆盖 21 项核心验证（无需真实 API Key，纯本地秒级跑完）：

- 冻结前缀 `984 tok` 断言、Zod 紧凑 TS 生成与 snake/camelCase 零 Token 修复
- 中英文 BM25 路由与停用词过滤、QuickJS 11 并发 RPC（9.4 KB 零进上下文）
- 尾部 CoT 剥离、经济水线折叠、上下文窗口切换与超窗安全裁剪
- `<lean_file>` 双模式解析、`writeAndStop`、逐项 `call_tools` 整形、漏 `tool` 字段自愈
- 并行 `spawn_subagents` 递归守卫、零膨胀 MCP `stdio` 桥接、会话持久化与 Fork
- 零 Token 静态自检（语法/引用/漏绑 DOM）、视觉自检单图投影与回合末清空验证

---

## 安全性

- `.data/`、`workspace/`、`.env*` 默认由 `.gitignore` 排除，避免本地会话、缓存截图与生成产物被误提交。
- 所有工作区读写、源码查看、文件管理器定位接口均强制经过 `resolveSafeWorkspacePath()` 边界校验，拒绝目录穿越。
- 标记为 `critical` 的高危工具支持人工审批挂起；所有 API Key 仅存浏览器 `localStorage` 或运行时环境变量，绝不落盘。

## Roadmap

- [ ] 补齐「开启 1 轮视觉自检」条件下的 `solar-sim` 复测对比数据
- [ ] 支持更多 OpenCode 多厂商模型与 Claude 原生 `/messages` 实测基线
- [ ] 提供 CLI 一键可复现基准脚本与 GitHub Actions 自动 `typecheck + test`

## 贡献与开源协议

欢迎提交 Issue、实测基准数据或 Pull Request！本项目采用 [MIT License](./LICENSE) 开源。
