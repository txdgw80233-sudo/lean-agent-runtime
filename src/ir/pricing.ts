import type { TurnUsageMetrics } from "./types.js";

export interface PerMillionRates {
  uncachedInput: number;
  cacheReadInput: number;
  cacheWriteInput: number;
  output: number;
}

export interface ModelRateCard {
  modelId: string;
  label: string;
  nativeCurrency: "CNY" | "USD";
  offPeakApplied: boolean;
  cnyPerMillion: PerMillionRates;
  usdPerMillion: PerMillionRates;
}

export interface PricingOptions {
  /** Auto-apply DeepSeek Official 50% off-peak discount outside Beijing Mon-Fri 09:00-12:00 & 14:00-18:00 */
  enableDeepSeekOffPeak?: boolean;
  /** Exchange rate for converting USD <-> CNY in dual-currency views (default 7.25) */
  usdToCny?: number;
  /** Optional user override for per-1M rates (in selected overrideCurrency) */
  customOverride?: {
    currency: "CNY" | "USD";
    uncachedInput: number;
    cacheReadInput: number;
    cacheWriteInput?: number;
    output: number;
  };
  now?: Date;
}

export interface TokenAndCostBreakdown {
  totalTokens: number;
  inputTokens: number;
  uncachedInputTokens: number;
  cachedInputTokens: number;
  cacheWriteInputTokens: number;
  totalOutputTokens: number;
  visibleOutputTokens: number;
  reasoningOutputTokens: number;
  costCny: number;
  costUsd: number;
  inputCostCny: number;
  outputCostCny: number;
  inputCostUsd: number;
  outputCostUsd: number;
}

/**
 * Checks whether `date` falls in DeepSeek Official API's Off-Peak 50%-discount window.
 * Peak hours (Beijing UTC+8): Mon-Fri 09:00-12:00 and 14:00-18:00.
 * All other hours and weekends are Off-Peak (50% price).
 */
export function isDeepSeekBeijingOffPeak(date: Date = new Date()): boolean {
  const utcMs = date.getTime() + date.getTimezoneOffset() * 60_000;
  const bj = new Date(utcMs + 8 * 3600_000);
  const day = bj.getDay(); // 0 = Sun, 6 = Sat
  if (day === 0 || day === 6) return true;
  const minutes = bj.getHours() * 60 + bj.getMinutes();
  const inMorningPeak = minutes >= 9 * 60 && minutes < 12 * 60;
  const inAfternoonPeak = minutes >= 14 * 60 && minutes < 18 * 60;
  return !(inMorningPeak || inAfternoonPeak);
}

function scaleRates(r: PerMillionRates, factor: number): PerMillionRates {
  const round4 = (n: number) => Math.round(n * 10_000) / 10_000;
  return {
    uncachedInput: round4(r.uncachedInput * factor),
    cacheReadInput: round4(r.cacheReadInput * factor),
    cacheWriteInput: round4(r.cacheWriteInput * factor),
    output: round4(r.output * factor),
  };
}

/**
 * Resolves per-1M-token CNY & USD pricing for DeepSeek Official & OpenCode (Claude / GPT / Gemini / OSS).
 */
export function resolveModelRateCard(
  modelId: string,
  vendor: "deepseek" | "anthropic" | "openai",
  opts: PricingOptions = {}
): ModelRateCard {
  const fx = opts.usdToCny ?? 7.25;
  const lower = modelId.toLowerCase();

  // 1. User explicit custom price override
  if (opts.customOverride) {
    const o = opts.customOverride;
    const base: PerMillionRates = {
      uncachedInput: o.uncachedInput,
      cacheReadInput: o.cacheReadInput,
      cacheWriteInput: o.cacheWriteInput ?? o.uncachedInput,
      output: o.output,
    };
    return {
      modelId,
      label: `${modelId} (自定义单价)`,
      nativeCurrency: o.currency,
      offPeakApplied: false,
      cnyPerMillion: o.currency === "CNY" ? base : scaleRates(base, fx),
      usdPerMillion: o.currency === "USD" ? base : scaleRates(base, 1 / fx),
    };
  }

  // 2. DeepSeek Official Channel (or Demo Sandbox simulating DeepSeek)
  if (vendor === "deepseek" || lower.includes("deepseek")) {
    const useOffPeak =
      (opts.enableDeepSeekOffPeak ?? false) &&
      isDeepSeekBeijingOffPeak(opts.now);
    const mult = useOffPeak ? 0.5 : 1.0;

    const isPro = lower.includes("pro");
    const peakCny: PerMillionRates = isPro
      ? {
          uncachedInput: 9.0,
          cacheReadInput: 0.3,
          cacheWriteInput: 9.0,
          output: 27.0,
        }
      : {
          uncachedInput: 2.0,
          cacheReadInput: 0.2,
          cacheWriteInput: 2.0,
          output: 8.0,
        };

    const cny = scaleRates(peakCny, mult);
    return {
      modelId,
      label: `${modelId}${useOffPeak ? " (DeepSeek 空闲5折)" : " (DeepSeek 标准价)"}`,
      nativeCurrency: "CNY",
      offPeakApplied: useOffPeak,
      cnyPerMillion: cny,
      usdPerMillion: scaleRates(cny, 1 / fx),
    };
  }

  // 3. Claude Family via OpenCode (/v1/messages with 1.25x 5m Cache Write & 0.1x Cache Read)
  if (vendor === "anthropic" || lower.includes("claude")) {
    let usd: PerMillionRates;
    if (lower.includes("opus")) {
      usd = {
        uncachedInput: 5.0,
        cacheReadInput: 0.5,
        cacheWriteInput: 6.25,
        output: 25.0,
      };
    } else if (lower.includes("haiku")) {
      usd = {
        uncachedInput: 1.0,
        cacheReadInput: 0.1,
        cacheWriteInput: 1.25,
        output: 5.0,
      };
    } else {
      // Default Claude Sonnet (4.5 / 4.6 / 5)
      usd = {
        uncachedInput: 3.0,
        cacheReadInput: 0.3,
        cacheWriteInput: 3.75,
        output: 15.0,
      };
    }

    return {
      modelId,
      label: `${modelId} (Claude 原生缓存计费)`,
      nativeCurrency: "USD",
      offPeakApplied: false,
      usdPerMillion: usd,
      cnyPerMillion: scaleRates(usd, fx),
    };
  }

  // 4. OpenCode Other Vendors (GPT-5 / Codex / o-series / Gemini / Qwen / GLM / Kimi)
  let usd: PerMillionRates;
  if (lower.includes("mini") || lower.includes("flash")) {
    usd = {
      uncachedInput: 0.25,
      cacheReadInput: 0.03,
      cacheWriteInput: 0.25,
      output: 1.5,
    };
  } else if (
    lower.includes("qwen") ||
    lower.includes("glm") ||
    lower.includes("kimi")
  ) {
    usd = {
      uncachedInput: 0.6,
      cacheReadInput: 0.12,
      cacheWriteInput: 0.6,
      output: 2.4,
    };
  } else {
    // GPT-5 / Codex / Gemini Pro frontier tier
    usd = {
      uncachedInput: 1.25,
      cacheReadInput: 0.125,
      cacheWriteInput: 1.25,
      output: 10.0,
    };
  }

  return {
    modelId,
    label: modelId,
    nativeCurrency: "USD",
    offPeakApplied: false,
    usdPerMillion: usd,
    cnyPerMillion: scaleRates(usd, fx),
  };
}

/**
 * Computes exact itemized Token counts + CNY & USD monetary costs.
 */
export function calculateUsageCost(
  u: TurnUsageMetrics,
  rateCard: ModelRateCard
): TokenAndCostBreakdown {
  const inputTokens = u.inputTokens;
  const cachedInputTokens = u.cachedInputTokens;
  const cacheWriteInputTokens = u.cacheWriteInputTokens;
  const uncachedInputTokens = Math.max(
    0,
    inputTokens - cachedInputTokens - cacheWriteInputTokens
  );
  const visibleOutputTokens = u.outputTokens;
  const reasoningOutputTokens = u.reasoningOutputTokens;
  const totalOutputTokens = visibleOutputTokens + reasoningOutputTokens;
  const totalTokens = inputTokens + totalOutputTokens;

  const calc = (r: PerMillionRates) => {
    const inCost =
      (uncachedInputTokens * r.uncachedInput +
        cachedInputTokens * r.cacheReadInput +
        cacheWriteInputTokens * r.cacheWriteInput) /
      1_000_000;
    const outCost = (totalOutputTokens * r.output) / 1_000_000;
    return { inCost, outCost, total: inCost + outCost };
  };

  const cny = calc(rateCard.cnyPerMillion);
  const usd = calc(rateCard.usdPerMillion);

  return {
    totalTokens,
    inputTokens,
    uncachedInputTokens,
    cachedInputTokens,
    cacheWriteInputTokens,
    totalOutputTokens,
    visibleOutputTokens,
    reasoningOutputTokens,
    costCny: cny.total,
    costUsd: usd.total,
    inputCostCny: cny.inCost,
    outputCostCny: cny.outCost,
    inputCostUsd: usd.inCost,
    outputCostUsd: usd.outCost,
  };
}

export function createEmptyBreakdown(): TokenAndCostBreakdown {
  return {
    totalTokens: 0,
    inputTokens: 0,
    uncachedInputTokens: 0,
    cachedInputTokens: 0,
    cacheWriteInputTokens: 0,
    totalOutputTokens: 0,
    visibleOutputTokens: 0,
    reasoningOutputTokens: 0,
    costCny: 0,
    costUsd: 0,
    inputCostCny: 0,
    outputCostCny: 0,
    inputCostUsd: 0,
    outputCostUsd: 0,
  };
}

export function addBreakdowns(
  a: TokenAndCostBreakdown,
  b: TokenAndCostBreakdown
): TokenAndCostBreakdown {
  return {
    totalTokens: a.totalTokens + b.totalTokens,
    inputTokens: a.inputTokens + b.inputTokens,
    uncachedInputTokens: a.uncachedInputTokens + b.uncachedInputTokens,
    cachedInputTokens: a.cachedInputTokens + b.cachedInputTokens,
    cacheWriteInputTokens: a.cacheWriteInputTokens + b.cacheWriteInputTokens,
    totalOutputTokens: a.totalOutputTokens + b.totalOutputTokens,
    visibleOutputTokens: a.visibleOutputTokens + b.visibleOutputTokens,
    reasoningOutputTokens: a.reasoningOutputTokens + b.reasoningOutputTokens,
    costCny: a.costCny + b.costCny,
    costUsd: a.costUsd + b.costUsd,
    inputCostCny: a.inputCostCny + b.inputCostCny,
    outputCostCny: a.outputCostCny + b.outputCostCny,
    inputCostUsd: a.inputCostUsd + b.inputCostUsd,
    outputCostUsd: a.outputCostUsd + b.outputCostUsd,
  };
}
