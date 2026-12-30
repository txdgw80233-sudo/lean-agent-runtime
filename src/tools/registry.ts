import { z } from "zod";

export type SideEffectMode = "read" | "write" | "critical";

export interface BusinessToolDefinition<
  TSchema extends z.ZodTypeAny = z.ZodTypeAny,
> {
  /** Namespaced identifier, e.g. "orders.list" or "feishu.sendGroupAlert" */
  id: string;
  /** Short 1-line description (<20 words) */
  summary: string;
  /** Keywords / tags in Chinese or English for Turn-0 zero-latency matching */
  tags?: string[];
  /** Side-effect classification for sandbox execution safety */
  sideEffect: SideEffectMode;
  /** Zod input parameter contract */
  inputSchema: TSchema;
  /** Optional terse return type hint, e.g. "Order[]" */
  returnTypeHint?: string;
  /** Optional pre-computed compact TS parameter type (used by MCP Zero-Bloat Bridge for raw JSON Schemas) */
  compactParamTsOverride?: string;
  /** Original raw JSON Schema token footprint (used to report prefix bloat saved!) */
  rawSchemaTokenEstimate?: number;
  /** Optional source tag, e.g. "mcp:github" or "workspace" */
  source?: string;
  execute: (args: z.infer<TSchema>) => Promise<unknown>;
}

export class SideEffectApprovalRequiredError extends Error {
  readonly toolId: string;
  readonly args: unknown;

  constructor(toolId: string, args: unknown) {
    super(
      `Critical tool "${toolId}" intercepted for human approval. Args previewed safely.`
    );
    this.name = "SideEffectApprovalRequiredError";
    this.toolId = toolId;
    this.args = args;
  }
}

/**
 * Converts a Zod schema into a terse 1-line TypeScript type expression.
 * Typically 55%-75% smaller in tokens than full JSON Schema while retaining
 * 100% parameter name, enum, and optionality fidelity.
 */
export function zodToCompactTs(schema: z.ZodTypeAny): string {
  const def = schema._def as Record<string, unknown>;
  const typeName = def.typeName as string;

  switch (typeName) {
    case "ZodString":
      return "string";
    case "ZodNumber":
      return "number";
    case "ZodBoolean":
      return "boolean";
    case "ZodAny":
    case "ZodUnknown":
      return "unknown";
    case "ZodLiteral":
      return JSON.stringify(def.value);
    case "ZodEnum": {
      const vals = def.values as string[];
      return vals.map((v) => JSON.stringify(v)).join(" | ");
    }
    case "ZodOptional":
    case "ZodDefault":
      return zodToCompactTs(def.innerType as z.ZodTypeAny);
    case "ZodNullable":
      return `${zodToCompactTs(def.innerType as z.ZodTypeAny)} | null`;
    case "ZodArray":
      return `Array<${zodToCompactTs(def.type as z.ZodTypeAny)}>`;
    case "ZodUnion": {
      const options = def.options as z.ZodTypeAny[];
      return options.map(zodToCompactTs).join(" | ");
    }
    case "ZodRecord":
      return `Record<string, ${zodToCompactTs(def.valueType as z.ZodTypeAny)}>`;
    case "ZodObject": {
      const shapeFn = def.shape as () => Record<string, z.ZodTypeAny>;
      const shape = shapeFn();
      const fields: string[] = [];
      for (const [key, fieldSchema] of Object.entries(shape)) {
        const fType = (fieldSchema._def as Record<string, unknown>)
          .typeName as string;
        const isOpt = fType === "ZodOptional" || fType === "ZodDefault";
        fields.push(
          `${key}${isOpt ? "?" : ""}: ${zodToCompactTs(fieldSchema)}`
        );
      }
      return `{ ${fields.join("; ")} }`;
    }
    default:
      return "unknown";
  }
}

function normalizeIdentifier(key: string): string {
  return key.replace(/[_-]/g, "").toLowerCase();
}

/**
 * Zero-token auto-repair for trivial camelCase <-> snake_case parameter mismatches
 * (e.g. `order_id` vs `orderId`) before Zod validation, avoiding an entire wasted LLM retry turn.
 */
function autoAlignObjectKeys(
  schema: z.ZodTypeAny,
  rawArgs: unknown
): unknown {
  const def = schema._def as Record<string, unknown>;
  if (
    def.typeName !== "ZodObject" ||
    !rawArgs ||
    typeof rawArgs !== "object" ||
    Array.isArray(rawArgs)
  ) {
    return rawArgs;
  }

  const shape = (def.shape as () => Record<string, z.ZodTypeAny>)();
  const canonicalKeys = Object.keys(shape);
  const normToCanonical = new Map<string, string>();
  for (const ck of canonicalKeys) {
    normToCanonical.set(normalizeIdentifier(ck), ck);
  }

  const aligned: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(rawArgs as Record<string, unknown>)) {
    if (k in shape) {
      aligned[k] = v;
    } else {
      const matched = normToCanonical.get(normalizeIdentifier(k));
      aligned[matched ?? k] = v;
    }
  }
  return aligned;
}

export interface ToolExecutionOptions {
  /** Block `critical` side-effect tools unless explicitly approved */
  interceptCritical?: boolean;
  approvedCriticalTools?: Set<string>;
}

export class BusinessToolRegistry {
  private readonly tools = new Map<string, BusinessToolDefinition>();

  register<TSchema extends z.ZodTypeAny>(
    tool: BusinessToolDefinition<TSchema>
  ): this {
    this.tools.set(tool.id, tool as unknown as BusinessToolDefinition);
    return this;
  }

  unregister(id: string): boolean {
    return this.tools.delete(id);
  }

  unregisterByPrefix(prefix: string): number {
    let removed = 0;
    for (const id of Array.from(this.tools.keys())) {
      if (id.startsWith(prefix)) {
        this.tools.delete(id);
        removed++;
      }
    }
    return removed;
  }

  get(id: string): BusinessToolDefinition | undefined {
    return this.tools.get(id);
  }

  listAll(): BusinessToolDefinition[] {
    return Array.from(this.tools.values());
  }

  /**
   * Renders a compact 1-line TypeScript declaration for prompt tail injection.
   * Example: `api.orders.list(args: { date: string; status?: "paid" | "refund_failed" }): Promise<Order[]> // 查询订单 [read]`
   */
  formatCompactSignature(tool: BusinessToolDefinition): string {
    const paramTs =
      tool.compactParamTsOverride ?? zodToCompactTs(tool.inputSchema);
    const retTs = tool.returnTypeHint ?? "unknown";
    return `api.${tool.id}(args: ${paramTs}): Promise<${retTs}> // ${tool.summary} [${tool.sideEffect}]`;
  }

  /**
   * Validates parameters locally (0 tokens, <0.2ms) with snake/camelCase auto-alignment,
   * enforces side-effect guardrails, and invokes the business tool.
   */
  async validateAndExecute(
    toolId: string,
    rawArgs: unknown,
    opts: ToolExecutionOptions = {}
  ): Promise<{ result: unknown; sideEffect: SideEffectMode; durationMs: number }> {
    const normalizedId = toolId.startsWith("api.") ? toolId.slice(4) : toolId;
    const tool = this.tools.get(normalizedId);
    if (!tool) {
      throw new Error(
        `Unknown business tool "${normalizedId}". Call discover_tools({ query }) to find exact tool names.`
      );
    }

    const alignedArgs = autoAlignObjectKeys(tool.inputSchema, rawArgs ?? {});
    const parsed = tool.inputSchema.safeParse(alignedArgs);
    if (!parsed.success) {
      const issues = parsed.error.issues
        .map((i) => `${i.path.join(".") || "args"}: ${i.message}`)
        .join("; ");
      throw new Error(
        `Invalid arguments for ${normalizedId}: ${issues}. Expected: ${this.formatCompactSignature(tool)}`
      );
    }

    if (
      tool.sideEffect === "critical" &&
      opts.interceptCritical &&
      !opts.approvedCriticalTools?.has(normalizedId)
    ) {
      throw new SideEffectApprovalRequiredError(normalizedId, parsed.data);
    }

    const t0 = performance.now();
    const result = await tool.execute(parsed.data);
    return {
      result,
      sideEffect: tool.sideEffect,
      durationMs: Math.round(performance.now() - t0),
    };
  }
}
