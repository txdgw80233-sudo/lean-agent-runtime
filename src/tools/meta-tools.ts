/**
 * Frozen Top-Level System Prompt & Meta-Tools (<850 tokens total).
 *
 * CRITICAL INVARIANT FOR COMMERCIAL API KV CACHING:
 * Neither `FROZEN_SYSTEM_PROMPT` nor `FROZEN_META_TOOLS` may ever mutate across
 * turns or sessions, regardless of whether 5 or 500 business APIs are registered.
 */

export interface FrozenToolSchema {
  description: string;
  inputSchema: Record<string, unknown>;
  name: string;
}

export const FROZEN_SYSTEM_PROMPT = `You are a fast, token-minimal software & workflow agent with workspace tools and APIs behind 5 fixed meta-tools.

RULES:
1. Relevant API TypeScript signatures appear in <available_business_apis> on user messages; call discover_tools if missing.
2. ZERO-ESCAPE FILE CREATION: To create/overwrite a full file (HTML/CSS/JS/SVG/PY/TS/MD), prefer emitting a raw text tag directly in your assistant message (NOT as a tool call):
   <lean_file path="dir/file.ext">...raw unescaped code...</lean_file>
   (Saves ~18% output tokens vs JSON escaping. Runtime writes it to disk and stops with a receipt card!)
3. COMPUTE BEFORE WRITING: If math/IK/coordinate/API checks are needed via \`exec_script\`, run \`exec_script\` FIRST while context is tiny, THEN write the file. Never run post-write verification loops that re-read giant generated files.
4. SURGICAL EDITS: To modify an existing file, call \`workspace.outline\` -> targeted \`workspace.readFile\` -> \`workspace.multiEdit\`.
5. PARALLEL PROJECTS: For multi-file apps/exploration, prefer \`spawn_subagents\` to build independent modules concurrently.
6. Keep reasoning concise. Zero filler after saving files.`;

export const FROZEN_META_TOOLS: readonly FrozenToolSchema[] = [
  {
    name: "discover_tools",
    description:
      "Search the business API catalog by keywords and return compact TypeScript signatures.",
    inputSchema: {
      additionalProperties: false,
      properties: {
        limit: {
          description: "Max signatures to return (default 8).",
          type: "number",
        },
        query: {
          description: "Keywords describing needed business APIs.",
          type: "string",
        },
      },
      required: ["query"],
      type: "object",
    },
  },
  {
    name: "call_tools",
    description:
      "Invoke one or multiple independent business APIs concurrently in a single turn.",
    inputSchema: {
      additionalProperties: false,
      properties: {
        calls: {
          items: {
            additionalProperties: false,
            properties: {
              args: { type: "object" },
              tool: {
                description: "Business tool ID, e.g. 'orders.get'",
                type: "string",
              },
            },
            required: ["tool", "args"],
            type: "object",
          },
          type: "array",
        },
      },
      required: ["calls"],
      type: "object",
    },
  },
  {
    name: "exec_script",
    description:
      "Execute an async JavaScript body in an isolated QuickJS sandbox with `api.<ns>.<fn>(args)` and `handles.get('$h_x')`. Return only concise final results.",
    inputSchema: {
      additionalProperties: false,
      properties: {
        code: {
          description:
            "Async JS function body ending with `return ...;` (no outer function wrapper needed).",
          type: "string",
        },
      },
      required: ["code"],
      type: "object",
    },
  },
  {
    name: "query_handle",
    description:
      "Slice, filter, project, or grep an oversized payload stored in HandleStore ($h_x).",
    inputSchema: {
      additionalProperties: false,
      properties: {
        filterEq: { type: "object" },
        grep: { type: "string" },
        handleId: { type: "string" },
        limit: { type: "number" },
        offset: { type: "number" },
        path: { type: "string" },
        selectFields: { items: { type: "string" }, type: "array" },
      },
      required: ["handleId"],
      type: "object",
    },
  },
  {
    name: "spawn_subagents",
    description:
      "Run 1-6 independent tasks concurrently in isolated fresh contexts (e.g. parallel HTML/CSS/JS module writers or multi-file explorers). Discards subagent scratchpads and returns only terse summaries.",
    inputSchema: {
      additionalProperties: false,
      properties: {
        tasks: {
          items: {
            additionalProperties: false,
            properties: {
              effort: { enum: ["high", "low", "off"], type: "string" },
              id: { type: "string" },
              prompt: {
                description:
                  "Self-contained task brief including exact target file path(s) and interface contract (IDs/exports).",
                type: "string",
              },
              role: { type: "string" },
            },
            required: ["role", "prompt"],
            type: "object",
          },
          type: "array",
        },
      },
      required: ["tasks"],
      type: "object",
    },
  },
] as const;
