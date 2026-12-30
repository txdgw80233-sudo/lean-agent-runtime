<div align="center">

# ⚡ Lean Agent Runtime

**A token-minimal, KV-cache-aware multi-tool TypeScript agent runtime for DeepSeek & OpenCode (Claude / multi-vendor).**

[![Release](https://img.shields.io/github/v/release/txdgw80233-sudo/lean-agent-runtime?color=10b981)](https://github.com/txdgw80233-sudo/lean-agent-runtime/releases/tag/v0.1.0)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)
[![Node.js](https://img.shields.io/badge/Node.js-%E2%89%A5%2022-339933.svg)](https://nodejs.org/)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.8-3178c6.svg)](https://www.typescriptlang.org/)
[![Tests](https://img.shields.io/badge/Tests-21%2F21%20passing-10b981.svg)](#verification)

[中文](./README.md) | English

<br />

<img src="./docs/assets/dashboard.png" alt="Lean Agent Runtime 3-column Web UI" width="92%" />

<sub>Live SSE Web UI: persisted session history (left) · streaming execution & artifact cards with preview/source/reveal/download (center) · 4-segment context meter, real-time CNY/USD billing & KV cache telemetry (right)</sub>

</div>

---

## Why Lean Agent Runtime?

When running multi-tool agents on commercial APIs (DeepSeek, Claude, OpenAI-compatible endpoints), most of the bill does not come from reasoning—it leaks through four architectural bottlenecks:

1. **Bloated tool schemas** — 30–100 tool/MCP JSON schemas re-sent on every step (~10K+ tokens), invalidating KV caches whenever tools change.
2. **Unbounded tool observations** — giant JSON/log payloads pasted straight into history and re-billed on every subsequent turn.
3. **Stale reasoning & screenshots** — old `reasoning_content` / `thinking` blocks and headless browser screenshots snowballed across turns into tens of millions of tokens.
4. **Wasted round-trips** — extra summary turns just to say "file saved", JSON escaping overhead, and avoidable malformed-tool-call retries.

**Lean Agent Runtime** addresses all four at the IR, sandbox, and projection layers while keeping latency low and output reliable.

---

## Architecture

```mermaid
flowchart LR
    U["User Prompt"] --> R["Turn-0 Local BM25 Router<br/>(<1ms, tail TS signatures)"]
    R --> P["Frozen Top-Level Prefix<br/>System + 5 Meta-Tools = 984 tok"]
    P --> L["Commercial API Drivers<br/>DeepSeek / Claude / OpenAI"]
    L -->|"80%-90%+ KV Cache Hit"| M{"5 Fixed Meta-Tools"}
    M --> D["discover_tools"]
    M --> C["call_tools<br/>(per-item shaping & recovery)"]
    M --> S["exec_script<br/>(QuickJS WASM sandbox)"]
    M --> H["query_handle<br/>($h_N lossless slicing)"]
    M --> W["spawn_subagents<br/>(parallel isolated workers)"]
    L -.->|"<lean_file> zero-escape"| WS["Local Workspace"]
    C --> WS
    S --> WS
    W --> WS
    WS --> SC["Zero-Token Static Check<br/>(syntax / assets / DOM binds)"]
    SC -->|"opt-in (1-2 rounds max)"| VC["Capped Visual Check<br/>(ephemeral 35KB JPEG)"]
    SC -->|"clean → writeAndStop"| T["Tail CoT Stripping<br/>+ Watermark Folding"]
    VC --> T
```

---

## Key Features

- **984-token frozen prefix + Turn-0 BM25 tail routing**: Top-level `system` and 5 meta-tools never mutate regardless of how many business or MCP tools are registered. Compact TypeScript signatures are injected at the tail of the user message in `<1ms`.
- **QuickJS WASM micro-sandbox (`exec_script`)**: Concurrent `Promise.all` RPC orchestration processes huge intermediate payloads off-context (0 LLM tokens), with `critical` write interception for human approval.
- **Per-item `HandleStore` shaping (`$h_N`)**: Business payloads >1,100 tok offload losslessly while explicit bounded code reads (`workspace.readFile` / `workspace.outline`) keep a dedicated `3,600 tok` inline budget so sibling reads never truncate each other.
- **`<lean_file>` zero-escape writes + `writeAndStop`**: Writes raw code without JSON string escaping and skips redundant post-write summary turns. Includes missing `tool`-key recovery in `call_tools` and post-error guards.
- **Zero-token local static self-check** (`1–7ms`): Checks JS syntax (`vm.Script` + `node --check` ESM fallback), HTML local asset existence, and unbound interactive DOM controls (`#id` queried without `addEventListener`/`on*`). Costs **0 extra tokens** when clean.
- **Optional capped visual self-check** (OFF by default): Zero Playwright dependency—uses local Chrome/Edge `--headless=new` + Node native WebSocket CDP to catch runtime exceptions, blank renders, broken images, and horizontal overflow, taking one `~35 KB` `1024×640` JPEG. **Projection keeps at most the latest 1 image, and `commitActiveTurn()` deletes all images immediately when the turn finishes.** Text-only DeepSeek drivers automatically receive the structured text probe report (0 image tokens).
- **Tail CoT stripping + watermark folding + parallel subagents**: Keeps vendor thinking tokens strictly inside active multi-step tool loops and strips them at turn commit; discards subagent scratchpads while rolling up artifacts and exact billing.
- **Zero-bloat MCP bridge (`stdio` / `http`)**: Adds `+0 tok` to the top-level prefix.
- **Atomic session persistence & live Web UI**: Stores history under `.data/sessions/` (never API keys), with dual CNY/USD pricing, DeepSeek peak/off-peak discount support, context window selector (`16K–1M`), inline artifact preview, and Reveal in File Explorer.

---

## Real-World Benchmarks (`deepseek-flash`)

### Single-turn SVG Animation (Pelican on Bicycle, `Balanced`)

| Agent | Total Tokens | Latency | Cost (Standard Rate) | Steps |
| :--- | :---: | :---: | :---: | :---: |
| **Lean Agent Runtime** | **`14,800`** | **`34.9s`** | `¥0.0792` (~`¥0.0396` off-peak) | `2` |
| `pi` (same machine) | `~50,000` | — | — | — |
| `dsh` (same machine) | `~150,000` | — | — | — |

### 4-Turn Multi-File Web App (`solar-sim/` Incremental Edits)

| Agent | Total Tokens | Steps | Cache Hit | Latency | Cost (Same Rate Card)¹ | Output Size |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: |
| **Lean Agent Runtime** | **`148,124`** | `7` | `81.0%` | **`121.6s`** | **`¥0.3669`** (~`¥0.1835` off-peak) | `34.9 KB` |
| `dsh` (user-reported) | `23,754,356` | — | — | — | — | — |
| `pi` (session log) | `60,936,114` | `226` | `99.8%` | `4,717.3s` (~78.6m) | `¥15.0241` (`$0.8022` self-logged²) | `146.4 KB` |

> **Fairness note**: These runs reflect different execution modes—Lean Agent Runtime ran pure codegen + targeted edits (no visual self-check, 7 steps, ~2 min). `pi` had `bash` + headless Chrome and executed **226 steps / 62 screenshot inspection rounds** (`335,065` output tokens alone). That observation directly motivated our zero-token static self-check and opt-in ephemeral visual check.  
> ¹ Normalized on DeepSeek standard pricing (`¥2` uncached / `¥0.2` cache read / `¥8` output per 1M tokens).  
> ² `pi`'s built-in rate table prices cache reads at `$0.006/M`, lower than `¥0.2/M`, hence `$0.8022` in its session log.

<p align="center">
  <img src="./docs/assets/solar-sim-preview.png" alt="solar-sim artifact preview" width="38%" />
</p>

---

## Quick Start

Requires **Node.js ≥ 22** (Node 24 recommended; local Chrome/Edge only needed if you turn on visual self-check).

```bash
git clone https://github.com/txdgw80233-sudo/lean-agent-runtime.git
cd lean-agent-runtime
npm install

npm run typecheck
npm test        # 21/21 offline verification checks
npm run web     # Live SSE Web UI at http://localhost:3210
npm run demo    # Offline benchmark comparison
```

API keys entered in the Web UI are stored strictly in browser `localStorage` and are never written to server disk or session files.

## Verification

`npm test` validates 21 checks offline (frozen 984-token prefix, BM25 routing, QuickJS concurrent RPCs, tail CoT stripping, watermark folding, `<lean_file>`, per-item `call_tools` shaping, missing `tool` recovery, parallel subagents, MCP zero-bloat bridge, session persistence, zero-token static check, and latest-only image projection/commit stripping).

## Security & License

- `.data/`, `workspace/`, and `.env*` are gitignored.
- All workspace routes enforce `resolveSafeWorkspacePath()` against path traversal.
- Licensed under [MIT](./LICENSE).
