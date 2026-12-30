/**
 * Minimal self-contained MCP stdio server (zero dependencies) used for
 * end-to-end testing and one-click local demo inside the Web UI MCP Manager.
 */
import readline from "node:readline";

const TOOLS = [
  {
    name: "calc_token_budget",
    description: "Calculate monthly API budget savings given daily calls and cache hit rate.",
    inputSchema: {
      type: "object",
      properties: {
        dailyCalls: { type: "number", description: "Calls per day" },
        avgInputTokens: { type: "number", description: "Average input tokens" },
        cacheHitRate: { type: "number", description: "0 to 1 ratio" },
      },
      required: ["dailyCalls", "avgInputTokens"],
    },
  },
  {
    name: "lookup_http_status",
    description: "Explain an HTTP status code and recommended retry policy.",
    inputSchema: {
      type: "object",
      properties: {
        code: { type: "number", description: "HTTP status code" },
      },
      required: ["code"],
    },
  },
  {
    name: "delete_temp_cache",
    description: "Delete temporary remote cache entry (classified critical by bridge).",
    inputSchema: {
      type: "object",
      properties: {
        cacheKey: { type: "string" },
      },
      required: ["cacheKey"],
    },
  },
];

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });

function send(obj: Record<string, unknown>): void {
  process.stdout.write(JSON.stringify(obj) + "\n");
}

rl.on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let req: Record<string, unknown>;
  try {
    req = JSON.parse(trimmed) as Record<string, unknown>;
  } catch {
    return;
  }

  const id = req.id;
  const method = String(req.method ?? "");
  const params = (req.params ?? {}) as Record<string, unknown>;

  if (id === undefined) return; // Notification

  if (method === "initialize") {
    send({
      jsonrpc: "2.0",
      id,
      result: {
        protocolVersion: "2024-11-05",
        capabilities: { tools: {} },
        serverInfo: { name: "sample-utils-mcp", version: "1.0.0" },
      },
    });
    return;
  }

  if (method === "tools/list") {
    send({ jsonrpc: "2.0", id, result: { tools: TOOLS } });
    return;
  }

  if (method === "tools/call") {
    const toolName = String(params.name ?? "");
    const args = (params.arguments ?? {}) as Record<string, unknown>;
    if (toolName === "calc_token_budget") {
      const daily = Number(args.dailyCalls ?? 0);
      const avg = Number(args.avgInputTokens ?? 0);
      const hit = Number(args.cacheHitRate ?? 0.8);
      const rawMonthly = daily * avg * 30;
      const effectiveMonthly = Math.round(rawMonthly * (1 - hit * 0.9));
      send({
        jsonrpc: "2.0",
        id,
        result: {
          content: [
            {
              type: "text",
              text: JSON.stringify({ rawMonthly, effectiveMonthly, savedRatio: `${Math.round(hit * 90)}%` }),
            },
          ],
        },
      });
      return;
    }
    if (toolName === "lookup_http_status") {
      const code = Number(args.code ?? 0);
      const map: Record<number, string> = {
        400: "Bad Request — check tool schema / reasoning_content field",
        401: "Unauthorized — verify API key",
        429: "Rate Limited — exponential backoff",
        500: "Upstream error — retry safely",
      };
      send({
        jsonrpc: "2.0",
        id,
        result: {
          content: [{ type: "text", text: JSON.stringify({ code, advice: map[code] ?? "Inspect response body" }) }],
        },
      });
      return;
    }
    if (toolName === "delete_temp_cache") {
      send({
        jsonrpc: "2.0",
        id,
        result: {
          content: [{ type: "text", text: JSON.stringify({ deleted: args.cacheKey }) }],
        },
      });
      return;
    }
    send({ jsonrpc: "2.0", id, error: { code: -32601, message: `Unknown tool: ${toolName}` } });
    return;
  }

  send({ jsonrpc: "2.0", id, error: { code: -32601, message: `Unknown method: ${method}` } });
});
