export type RuntimeProviderKind =
  | "demo"
  | "deepseek"
  | "opencode-claude"
  | "opencode-other";

export interface ModelDiscoveryRequest {
  provider: RuntimeProviderKind;
  apiKey?: string;
  baseUrl?: string;
  fetchImpl?: typeof fetch;
}

export interface DiscoveredModelItem {
  id: string;
  label: string;
  ownedBy?: string;
  family: "deepseek" | "claude" | "openai-responses" | "other";
  recommendedProvider: RuntimeProviderKind;
  recommendedProtocol?: "chat-completions" | "responses";
}

export interface ModelDiscoveryResult {
  provider: RuntimeProviderKind;
  endpointUsed: string;
  models: DiscoveredModelItem[];
}

function classifyDiscoveredModel(
  id: string,
  requestedProvider: RuntimeProviderKind,
  displayName?: string,
  ownedBy?: string
): DiscoveredModelItem {
  const label =
    displayName && displayName !== id ? `${id} (${displayName})` : id;

  if (requestedProvider === "deepseek") {
    return {
      id,
      label,
      ownedBy,
      family: "deepseek",
      recommendedProvider: "deepseek",
    };
  }

  const lower = id.toLowerCase();
  if (lower.includes("claude")) {
    return {
      id,
      label,
      ownedBy,
      family: "claude",
      recommendedProvider: "opencode-claude",
    };
  }

  const isOpenAiResponsesFamily =
    /(^|\/)(gpt-5|o1|o3|o4|codex)/i.test(lower) && !lower.includes("mini-chat");

  if (isOpenAiResponsesFamily) {
    return {
      id,
      label,
      ownedBy,
      family: "openai-responses",
      recommendedProvider: "opencode-other",
      recommendedProtocol: "responses",
    };
  }

  return {
    id,
    label,
    ownedBy,
    family: "other",
    recommendedProvider: "opencode-other",
    recommendedProtocol: "chat-completions",
  };
}

function parseRawModelsPayload(raw: unknown): Array<{
  id: string;
  displayName?: string;
  ownedBy?: string;
}> {
  let list: unknown[] = [];
  if (Array.isArray(raw)) {
    list = raw;
  } else if (raw && typeof raw === "object") {
    const rec = raw as Record<string, unknown>;
    if (Array.isArray(rec.data)) {
      list = rec.data;
    } else if (Array.isArray(rec.models)) {
      list = rec.models;
    }
  }

  const seen = new Set<string>();
  const parsed: Array<{ id: string; displayName?: string; ownedBy?: string }> =
    [];

  for (const item of list) {
    if (typeof item === "string" && item.trim()) {
      const id = item.trim();
      if (!seen.has(id)) {
        seen.add(id);
        parsed.push({ id });
      }
      continue;
    }
    if (item && typeof item === "object") {
      const obj = item as Record<string, unknown>;
      const rawId =
        typeof obj.id === "string"
          ? obj.id
          : typeof obj.name === "string"
            ? obj.name
            : "";
      const id = rawId.trim();
      if (!id || seen.has(id)) continue;
      seen.add(id);

      const displayName =
        typeof obj.display_name === "string"
          ? obj.display_name
          : typeof obj.displayName === "string"
            ? obj.displayName
            : undefined;
      const ownedBy =
        typeof obj.owned_by === "string" ? obj.owned_by : undefined;
      parsed.push({ id, displayName, ownedBy });
    }
  }

  return parsed;
}

/**
 * Fetches live available models from DeepSeek Official API or OpenCode Gateway.
 */
export async function fetchProviderModels(
  req: ModelDiscoveryRequest
): Promise<ModelDiscoveryResult> {
  if (req.provider === "demo") {
    return {
      provider: "demo",
      endpointUsed: "builtin://demo-sandbox",
      models: [
        {
          id: "deepseek-v3.2-sim",
          label: "deepseek-v3.2-sim (内置 35 工具沙盘模型)",
          family: "deepseek",
          recommendedProvider: "demo",
        },
      ],
    };
  }

  const fetchFn = req.fetchImpl ?? fetch;

  const isDeepSeek = req.provider === "deepseek";
  const resolvedKey =
    req.apiKey?.trim() ||
    (isDeepSeek
      ? process.env.DEEPSEEK_API_KEY
      : process.env.OPENCODE_API_KEY) ||
    "";

  if (!resolvedKey) {
    throw new Error(
      isDeepSeek
        ? "请先输入 DeepSeek API Key"
        : "请先输入 OpenCode API Key"
    );
  }

  const defaultBase = isDeepSeek
    ? process.env.DEEPSEEK_BASE_URL || "https://api.deepseek.com/v1"
    : process.env.OPENCODE_BASE_URL || "https://opencode.ai/zen/v1";

  const cleanBase = (req.baseUrl?.trim() || defaultBase).replace(/\/$/, "");
  const candidateEndpoints = [`${cleanBase}/models`];

  // If user configured a protocol-specific OpenCode path (e.g. /inference/anthropic/v1),
  // add OpenCode Zen catalog endpoint as automatic fallback on 404.
  if (
    !isDeepSeek &&
    cleanBase.includes("opencode.ai") &&
    !cleanBase.endsWith("/zen/v1")
  ) {
    candidateEndpoints.push("https://opencode.ai/zen/v1/models");
  }

  const headers: Record<string, string> = {
    Accept: "application/json",
    Authorization: `Bearer ${resolvedKey}`,
  };

  if (!isDeepSeek) {
    headers["x-api-key"] = resolvedKey;
    headers["anthropic-version"] = "2023-06-01";
  }

  let lastErrorMsg = "";

  for (let i = 0; i < candidateEndpoints.length; i++) {
    const endpoint = candidateEndpoints[i]!;
    const res = await fetchFn(endpoint, {
      method: "GET",
      headers,
      signal: AbortSignal.timeout(8_000),
    });

    if (!res.ok) {
      const errText = (await res.text()).slice(0, 240);
      lastErrorMsg = `HTTP ${res.status} (${endpoint}): ${errText || res.statusText}`;
      if (res.status === 404 && i + 1 < candidateEndpoints.length) {
        continue;
      }
      throw new Error(`拉取模型列表失败 — ${lastErrorMsg}`);
    }

    const json = (await res.json()) as unknown;
    const rawItems = parseRawModelsPayload(json);
    if (rawItems.length === 0) {
      throw new Error(`接口 ${endpoint} 返回成功，但未解析到可用模型列表`);
    }

    const classified = rawItems.map((item) =>
      classifyDiscoveredModel(
        item.id,
        req.provider,
        item.displayName,
        item.ownedBy
      )
    );

    // Sort priority: models matching active provider family come first, then alphabetical
    classified.sort((a, b) => {
      const aMatch = a.recommendedProvider === req.provider ? 0 : 1;
      const bMatch = b.recommendedProvider === req.provider ? 0 : 1;
      if (aMatch !== bMatch) return aMatch - bMatch;
      return a.id.localeCompare(b.id);
    });

    return {
      provider: req.provider,
      endpointUsed: endpoint,
      models: classified,
    };
  }

  throw new Error(`拉取模型列表失败 — ${lastErrorMsg}`);
}
