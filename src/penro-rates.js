// Derived from Penro Loop v1.2.0 by Xiangjin Xie (muzhi-xie/penro-loop).
// Apache-2.0, see NOTICE and LICENSE-PENRO. Adapted for OpenCode Live Compact.
// 模型价格卡与宿主价格归一化：用于把 token 用量换算成 USD 成本估算。
// [uncachedIn, cachedIn, output] per 1M tokens (USD).

/** Built-in reference cards: standard USD per million text tokens [input, cache read, output].
 * Host-supplied priceRates or cost always take precedence.
 * DeepSeek uses off-peak rates. Pass actual host prices for unlisted models or other tiers.
 * https://developers.openai.com/api/docs/pricing
 * https://platform.claude.com/docs/en/about-claude/pricing
 * https://ai.google.dev/gemini-api/docs/pricing
 * https://api-docs.deepseek.com/quick_start/pricing
 */
const MODEL_CATALOG = {
  // GPT-6 / GPT-5 family
  "gpt-6.3-astra": { rates: [8, 0.4, 40] },
  "gpt-6.2-sol": { rates: [2, 0.1, 10] },
  "gpt-6.1-terra": { rates: [1, 0.05, 5] },
  "gpt-6-luna": { rates: [0.1, 0.01, 0.5] },
  "gpt-5.4": { rates: [2.5, 0.25, 15], pricingCliffTokens: 272000 },
  "gpt-5.4-mini": { rates: [0.75, 0.075, 4.5] },
  "gpt-4.1-mini": { rates: [0.4, 0.1, 1.6] },
  "gpt-4o": { rates: [2.5, 1.25, 10] },
  // Gemini family
  "gemini-4-carbon": { rates: [4, 0.2, 20] },
  "gemini-4-neon": { rates: [3, 0.15, 15] },
  "gemini-4-hydrogen": { rates: [1.5, 0.075, 7.5] },
  "gemini-4-pro": { rates: [1.25, 0.125, 10] },
  "gemini-4-flash": { rates: [0.3, 0.03, 2.5] },
  "gemini-helium": { rates: [1.5, 0.075, 7.5] },
  "gemini-pro-orchestrator-neon": { rates: [1.25, 0.125, 10] },
  "gemini-2.5-flash-lite": { rates: [0.1, 0.01, 0.4] },
  "gemini-2.5-flash": { rates: [0.3, 0.03, 2.5] },
  "gemini-2.5-pro": { rates: [1.25, 0.125, 10], pricingCliffTokens: 200000 },
  // GLM family
  "glm-5": { rates: [1, 0.2, 3.2] },
  "glm-5.3": { rates: [1.4, 0.26, 4.4] },
  "glm-5.4": { rates: [1.4, 0.26, 4.4] },
  "glm-5.3-flash": { rates: [0.15, 0.03, 0.5] },
  "glm-5.3-flashx": { rates: [0.37, 0.075, 1.25] },
  // Claude family
  "claude-opus-4-6": { rates: [5, 0.5, 25] },
  "claude-opus-4-7": { rates: [5, 0.5, 25] },
  "claude-sonnet-4-5": { rates: [3, 0.3, 15] },
  "claude-sonnet-4-6": { rates: [3, 0.3, 15] },
  // DeepSeek family
  "deepseek-flash": { rates: [0.15, 0.003, 0.6] },
  "deepseek-v4-flash": { rates: [0.15, 0.003, 0.6] },
  "deepseek-v4.1-flash": { rates: [0.15, 0.003, 0.6] },
  "deepseek-v4-pro": { rates: [0.66, 0.022, 1.98] },
  // DSH bundled pi-ai reference cards (zai, opencode-go, openrouter).
  "qwen3.8-flash": { rates: [0.15, 0.016, 0.47] },
  hy3: { rates: [0.14, 0.035, 0.58] },
  "hy4-preview": { rates: [0.834, 0.042, 2.501] },
  "step-3.7-flash": { rates: [0.2, 0.04, 1.15] },
  "mimo-v2.6-flash": { rates: [0.14, 0.0028, 0.28] },
};

// Strict calendar/preview snapshot suffixes: YYYY-MM-DD, YYYYMMDD, preview/exp-MM-DD, or MMDD.
const SNAPSHOT_SUFFIX =
  /-(?:20\d{2}-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01])|20\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])|(?:preview|exp)-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01])|(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01]))$/;

/** 归一化模型 id：小写、去掉 provider 前缀、去掉 [1m] 类变体后缀与快照日期后缀。 */
export function normalizeModelId(model) {
  const bare = (model?.toLowerCase().split("/").at(-1) ?? "").replace(/\[[0-9]+[km]\]$/, "");
  if (!bare || Object.hasOwn(MODEL_CATALOG, bare)) return bare;
  return bare.replace(SNAPSHOT_SUFFIX, "");
}

// Only for models lacking exact cards. These are family estimates for
// decisions, never billed rates. Explicit and host prices take precedence.
function family(key) {
  const card = (id) => [...MODEL_CATALOG[id].rates];
  if (/^gpt-6(?:[.-]|$)/.test(key)) {
    if (key.includes("astra") || /^gpt-6\.3$/.test(key)) return card("gpt-6.3-astra");
    if (key.includes("terra")) return card("gpt-6.1-terra");
    if (key.includes("luna")) return card("gpt-6-luna");
    return card("gpt-6.2-sol");
  }
  if (/^gemini-(?:4|helium|pro-orchestrator-neon)(?:[.-]|$)/.test(key)) {
    if (key.includes("carbon")) return card("gemini-4-carbon");
    if (key.includes("helium") || key.includes("hydrogen") || key.includes("flash")) return card("gemini-helium");
    return card("gemini-4-neon");
  }
  if (/^glm-5(?:[.-]|$)/.test(key)) {
    if (key.includes("flashx")) return card("glm-5.3-flashx");
    if (key.includes("flash")) return card("glm-5.3-flash");
    if (/^glm-5\.4(?:[.-]|$)/.test(key) || key.includes("5.4")) return card("glm-5.4");
    return card("glm-5.3");
  }
  if (/^step-5\b/.test(key)) return card("step-3.7-flash");
  if (/^(?:tencent-)?hy4\b/.test(key)) return card("hy4-preview");
  if (/^gpt-5/.test(key)) return [2.5, 0.25, 15];
  if (/^o3/.test(key)) return [2, 0.5, 8];
  if (/^o4/.test(key)) return [1.1, 0.275, 4.4];
  if (key.startsWith("claude-")) {
    if (key.includes("opus")) return [5, 0.5, 25];
    return key.includes("haiku") ? [1, 0.1, 5] : [3, 0.3, 15];
  }
  if (key.startsWith("deepseek-")) return card(key.includes("flash") ? "deepseek-v4-flash" : "deepseek-v4-pro");
  return [10, 1, 50];
}

/** 价格悬崖（超过后单价跳升的 token 阈值）。 */
export function resolvePricingCliff(model) {
  const key = normalizeModelId(model);
  if (/^gpt-(?:6(?:[.-]|$)|5)/.test(key)) return 272000;
  if (key.startsWith("claude-")) return 200000;
  return Object.hasOwn(MODEL_CATALOG, key) ? MODEL_CATALOG[key].pricingCliffTokens : undefined;
}

/**
 * 归一化宿主模型价格（USD / 1M tokens）。
 * 兼容 pi 风格 { input, cacheRead, cacheWrite?, output }、OpenCode 风格
 * { input, output, cache: { read, write } } 以及 [input, cacheRead, output] 数组。
 * 无法解析时返回 undefined。
 */
export function normalizeHostCost(modelCost) {
  if (Array.isArray(modelCost) && modelCost.length === 3) {
    const [input, cacheRead, output] = modelCost.map(Number);
    if ([input, cacheRead, output].every(Number.isFinite)) {
      return { input, cacheRead, cacheWrite: 0, output };
    }
    return undefined;
  }
  if (!modelCost || typeof modelCost !== "object") return undefined;
  const input = Number(modelCost.input);
  const output = Number(modelCost.output);
  const cacheRead = Number(
    modelCost.cacheRead ?? modelCost.cache?.read ?? modelCost.cachedInput ?? modelCost.cached_input,
  );
  const cacheWriteRaw = Number(
    modelCost.cacheWrite ?? modelCost.cache?.write ?? modelCost.cache_write ?? 0,
  );
  if (![input, output, cacheRead].every(Number.isFinite)) return undefined;
  return {
    input,
    cacheRead,
    cacheWrite: Number.isFinite(cacheWriteRaw) ? cacheWriteRaw : 0,
    output,
  };
}

/** 解析有效费率 [uncachedIn, cachedIn, output]：显式 priceRates > 宿主 cost > 内置卡/家族代理。 */
export function resolvePriceRates(model, explicit, cost) {
  const valid = (p) => p.length === 3 && p.every((n) => Number.isFinite(n) && n >= 0) && p[1] > 0 && p[0] >= p[1];
  if (explicit) {
    if (!valid(explicit)) throw Error("Invalid priceRates");
    return [...explicit];
  }
  const hostCost = normalizeHostCost(cost);
  if (hostCost) {
    const host = [hostCost.input, hostCost.cacheRead, hostCost.output];
    if (valid(host)) return host;
  }
  const key = normalizeModelId(model);
  return Object.hasOwn(MODEL_CATALOG, key) ? [...MODEL_CATALOG[key].rates] : family(key);
}

/**
 * 按 token 用量与模型价格估算单次请求成本（USD）。
 * 用于宿主上报 cost=0 的补算场景；结果为估算值，不是账单。
 * tokens 支持 { input, output, reasoning?, cache: { read, write } } 或
 * { input, output, cacheRead, cacheWrite }；output 与 reasoning 分开上报时视为相加。
 */
export function estimateRequestCost(tokens, modelCost) {
  if (!tokens || typeof tokens !== "object") throw Error("Invalid token usage");
  const cost = normalizeHostCost(modelCost);
  if (!cost) throw Error("Invalid model cost");
  const input = Number(tokens.input ?? 0);
  const output = Number(tokens.output ?? 0);
  const reasoning = Number(tokens.reasoning ?? 0);
  const cacheRead = Number(tokens.cacheRead ?? tokens.cache?.read ?? tokens.cachedInput ?? tokens.cached_input ?? 0);
  const cacheWrite = Number(tokens.cacheWrite ?? tokens.cache?.write ?? tokens.cache_write ?? 0);
  const values = [input, output, reasoning, cacheRead, cacheWrite];
  if (!values.every((value) => Number.isFinite(value) && value >= 0)) throw Error("Invalid token usage");
  const total =
    input * cost.input +
    (output + reasoning) * cost.output +
    cacheRead * cost.cacheRead +
    cacheWrite * cost.cacheWrite;
  return total / 1_000_000;
}
