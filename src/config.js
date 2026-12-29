// 配置引擎：JSONC 解析、字段校验、按模型覆盖解析与 mtime 热重载。
// 零外部依赖，纯 ESM。
//
// 约定：
// - 配置文件不存在时返回默认配置，绝不自动创建文件。
// - 校验失败的字段写入 warnings 并回落默认值，不静默丢弃。
// - 解析失败必须显式记录错误（logger 或 stderr）并返回默认配置 + error。

import { readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

// ---------------------------------------------------------------------------
// 默认配置
// ---------------------------------------------------------------------------

export const DEFAULT_CONFIG = Object.freeze({
  // 全局控制
  enabled: true,
  debug: false,
  allowSubAgents: false,

  // 三层主开关：L1 入站归档 / L2 本地确定性小切 / L3 Penro 阶段折叠
  ingressOffload: true,
  localCut: true,
  stageFold: true,

  // Penro Loop v1.2.0 策略参数
  preset: "latest",
  foldConservatism: "auto",
  activeWorkHysteresis: 2,
  appendOnlyReasoningGuard: "auto",
  reserveTokens: "auto",
  priceRates: null,
  pricingCliffTokens: null,
  cacheWriteMultiplier: null,

  // L1 细粒度参数
  ingressMinTokens: 0,
  ingressExcludedTools: [],

  // L2 细粒度参数
  localCutStartTokens: "auto",
  localCutPressureTokens: "auto",
  localCutKeepRounds: 3,
  localCutKeepTokens: 0,
  localCutChunkMin: 1000,
  localCutMaxRewriteRatio: 8,
  localCutCutFailed: false,
  localCutFailedMin: 4000,
  localCutGuardUserSpans: "auto",
  localCutRequireBackup: true,

  // 存储与日志
  stateDir: null,
  shadowMaxMb: 512,
  logMaxKb: 1024,

  // 按模型覆盖映射：键为模型匹配规则，值为部分配置对象
  models: {},
});

/** 返回一份深拷贝的默认配置（models 为独立空对象）。 */
export function cloneDefaults() {
  return structuredClone(DEFAULT_CONFIG);
}

// ---------------------------------------------------------------------------
// OpenCode 运行时路径解析（不定义/依赖自定义插件环境变量）
// ---------------------------------------------------------------------------

function nonEmptyString(value) {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : null;
}

function normalizePathContext(input) {
  if (!input || typeof input !== "object") return { env: process.env };
  if ("ctx" in input || "pluginUrl" in input || "env" in input) {
    return {
      ctx: input.ctx ?? null,
      pluginUrl: input.pluginUrl ?? null,
      env: input.env ?? process.env,
    };
  }
  // 兼容直接传入 OpenCode ctx（含 location/options/paths/app）或标准 env 对象
  if (
    "location" in input ||
    "options" in input ||
    "paths" in input ||
    "app" in input ||
    "storage" in input
  ) {
    return { ctx: input, pluginUrl: null, env: process.env };
  }
  return { ctx: null, pluginUrl: null, env: input };
}

/**
 * 从插件模块自身路径反推 OpenCode 配置目录。
 * 当插件位于 `<configDir>/plugins/<file>`、`<configDir>/plugin/<file>`
 * 或 `<configDir>/plugins/<pkg>/<file>`（且不在 node_modules / .cache 下）时，
 * 直接返回 `<configDir>`，从而自然跟随 OpenCode 实际加载目录。
 */
export function deriveConfigDirFromPluginUrl(pluginUrl) {
  if (typeof pluginUrl !== "string" || !pluginUrl.trim()) return null;
  let filePath;
  try {
    filePath = pluginUrl.startsWith("file://") ? fileURLToPath(pluginUrl) : resolve(pluginUrl);
  } catch {
    return null;
  }

  const parent = dirname(filePath);
  const grandParent = dirname(parent);
  let candidate = null;
  if (basename(parent) === "plugins" || basename(parent) === "plugin") {
    candidate = grandParent;
  } else if (basename(grandParent) === "plugins" || basename(grandParent) === "plugin") {
    candidate = dirname(grandParent);
  }
  if (!candidate || candidate === dirname(candidate)) return null;

  const segments = candidate.split(/[\\/]+/).filter(Boolean);
  if (segments.includes("node_modules") || segments.includes(".cache")) return null;
  return candidate;
}

/**
 * 解析 OpenCode 配置目录：
 * 1. OpenCode ctx 提供的路径字段（若宿主版本暴露）
 * 2. OpenCode 宿主标准配置目录环境变量 OPENCODE_CONFIG_DIR
 * 3. 从当前插件路径（plugins/ 目录）反推所属配置目录
 * 4. 与 OpenCode Global.Path.config 一致的标准 XDG 配置目录（$XDG_CONFIG_HOME/opencode 或 ~/.config/opencode）
 */
export function resolveOpenCodeConfigDir(contextOrEnv = {}) {
  const { ctx, pluginUrl, env } = normalizePathContext(contextOrEnv);
  const fromCtx =
    nonEmptyString(ctx?.paths?.config) ||
    nonEmptyString(ctx?.config?.dir) ||
    nonEmptyString(ctx?.app?.paths?.config);
  if (fromCtx) return fromCtx;

  const fromHostEnv = nonEmptyString(env?.OPENCODE_CONFIG_DIR);
  if (fromHostEnv) return fromHostEnv;

  const fromPlugin = deriveConfigDirFromPluginUrl(pluginUrl);
  if (fromPlugin) return fromPlugin;

  const xdgConfigHome = nonEmptyString(env?.XDG_CONFIG_HOME);
  const base = xdgConfigHome || join(homedir(), ".config");
  return join(base, "opencode");
}

/**
 * 解析 OpenCode 状态目录：
 * 1. OpenCode ctx 提供的状态/数据目录（若宿主版本暴露）
 * 2. 与 OpenCode Global.Path.state 一致的标准 XDG 状态目录（$XDG_STATE_HOME/opencode 或 ~/.local/state/opencode）
 */
export function resolveOpenCodeStateDir(contextOrEnv = {}) {
  const { ctx, env } = normalizePathContext(contextOrEnv);
  const fromCtxState =
    nonEmptyString(ctx?.paths?.state) || nonEmptyString(ctx?.app?.paths?.state);
  if (fromCtxState) return fromCtxState;

  const fromCtxData =
    nonEmptyString(ctx?.paths?.data) || nonEmptyString(ctx?.app?.paths?.data);
  if (fromCtxData) return join(fromCtxData, "storage");

  const xdgStateHome = nonEmptyString(env?.XDG_STATE_HOME);
  const base = xdgStateHome || join(homedir(), ".local", "state");
  return join(base, "opencode");
}

/** 默认配置文件路径：<OpenCode 配置目录>/live-compact.jsonc。 */
export function defaultConfigPath(contextOrEnv = {}) {
  return join(resolveOpenCodeConfigDir(contextOrEnv), "live-compact.jsonc");
}

/** 工作区/项目级配置文件路径：<ctx.location.directory>/.opencode/live-compact.jsonc。 */
export function projectConfigPath(ctx) {
  const dir = nonEmptyString(ctx?.location?.directory);
  if (!dir) return null;
  return join(resolve(dir), ".opencode", "live-compact.jsonc");
}

/** 默认状态目录：<OpenCode 状态目录>/live-compact。 */
export function defaultStateDir(contextOrEnv = {}) {
  return join(resolveOpenCodeStateDir(contextOrEnv), "live-compact");
}

// ---------------------------------------------------------------------------
// JSONC 解析
// ---------------------------------------------------------------------------

/**
 * 剥离 JSONC 中的 `//` 行注释、`/* *\/` 块注释与尾随逗号。
 * 使用状态机拷贝字符串字面量，字符串内部的 `//`、`/*`、`,` 不会被破坏。
 */
export function stripJsonc(text) {
  if (typeof text !== "string") {
    throw new TypeError("stripJsonc 需要字符串输入");
  }
  // 去掉 UTF-8 BOM，避免 JSON.parse 报错
  if (text.charCodeAt(0) === 0xfeff) {
    text = text.slice(1);
  }

  // 第一遍：剥离注释（字符串字面量原样拷贝）
  let noComments = "";
  let i = 0;
  const len = text.length;
  while (i < len) {
    const ch = text[i];
    const next = text[i + 1];

    if (ch === '"') {
      // 拷贝整个字符串字面量，处理转义
      let j = i + 1;
      noComments += ch;
      while (j < len) {
        const c = text[j];
        noComments += c;
        if (c === "\\") {
          if (j + 1 < len) {
            noComments += text[j + 1];
            j += 2;
            continue;
          }
          j += 1;
          break;
        }
        if (c === '"') {
          j += 1;
          break;
        }
        j += 1;
      }
      i = j;
      continue;
    }

    if (ch === "/" && next === "/") {
      // 行注释：跳到行尾，保留换行符
      i += 2;
      while (i < len && text[i] !== "\n" && text[i] !== "\r") i += 1;
      continue;
    }

    if (ch === "/" && next === "*") {
      // 块注释：保留其中的换行符，便于错误定位
      i += 2;
      let closed = false;
      while (i < len) {
        if (text[i] === "*" && text[i + 1] === "/") {
          i += 2;
          closed = true;
          break;
        }
        if (text[i] === "\n" || text[i] === "\r") {
          noComments += text[i];
        }
        i += 1;
      }
      if (!closed) {
        throw new SyntaxError("未闭合的块注释 /* ... */");
      }
      continue;
    }

    noComments += ch;
    i += 1;
  }

  // 第二遍：去除尾随逗号（只处理字符串外部、后面只有空白 + } 或 ] 的逗号）
  let out = "";
  i = 0;
  const n = noComments.length;
  while (i < n) {
    const ch = noComments[i];
    if (ch === '"') {
      let j = i + 1;
      out += ch;
      while (j < n) {
        const c = noComments[j];
        out += c;
        if (c === "\\") {
          if (j + 1 < n) {
            out += noComments[j + 1];
            j += 2;
            continue;
          }
          j += 1;
          break;
        }
        if (c === '"') {
          j += 1;
          break;
        }
        j += 1;
      }
      i = j;
      continue;
    }
    if (ch === ",") {
      let j = i + 1;
      while (j < n && /\s/.test(noComments[j])) j += 1;
      if (j < n && (noComments[j] === "}" || noComments[j] === "]")) {
        // 跳过尾随逗号
        i += 1;
        continue;
      }
    }
    out += ch;
    i += 1;
  }
  return out;
}

// ---------------------------------------------------------------------------
// 字段校验与规范化
// ---------------------------------------------------------------------------

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function ok(value) {
  return { ok: true, value };
}

function fail(issue) {
  return { ok: false, issue };
}

function normalizeBoolean(value) {
  return typeof value === "boolean" ? ok(value) : fail("必须是布尔值 true/false");
}

function normalizePositiveFiniteNumber(value) {
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? ok(value)
    : fail("必须是正的有限数字");
}

function normalizeNonNegativeFiniteNumber(value) {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? ok(value)
    : fail("必须是非负的有限数字");
}

function normalizePositiveInteger(value) {
  return Number.isInteger(value) && value > 0 ? ok(value) : fail("必须是正整数");
}

function normalizeNonNegativeInteger(value) {
  return Number.isInteger(value) && value >= 0 ? ok(value) : fail("必须是非负整数");
}

function normalizeAutoOrNonNegativeInteger(value) {
  if (value === "auto") return ok("auto");
  return Number.isInteger(value) && value >= 0
    ? ok(value)
    : fail("必须是 \"auto\" 或非负整数");
}

function normalizeStateDir(value) {
  if (value === null) return ok(null);
  if (typeof value === "string" && value.trim() !== "") return ok(value);
  return fail("必须是 null 或非空路径字符串");
}

const PRESET_ALIASES = new Map([
  ["latest", "latest"],
  ["vnext", "latest"], // 旧名归一为 latest
  ["paper-v1", "paper-v1"],
  ["experimental", "experimental"],
]);

function normalizePreset(value) {
  if (typeof value !== "string") {
    return fail("必须是 \"latest\" | \"vnext\" | \"paper-v1\" | \"experimental\"");
  }
  const normalized = PRESET_ALIASES.get(value.trim().toLowerCase());
  if (normalized) return ok(normalized);
  return fail("必须是 \"latest\" | \"vnext\" | \"paper-v1\" | \"experimental\"");
}

function normalizeFoldConservatism(value) {
  if (typeof value === "string") {
    const lower = value.trim().toLowerCase();
    if (lower === "auto" || lower === "light" || lower === "standard") {
      return ok(lower);
    }
    return fail("必须是 \"auto\" | \"light\" | \"standard\" 或正的有限数字 λ");
  }
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? ok(value)
    : fail("必须是 \"auto\" | \"light\" | \"standard\" 或正的有限数字 λ");
}

function normalizeTriState(value) {
  if (typeof value === "string") {
    const lower = value.trim().toLowerCase();
    if (lower === "auto" || lower === "on" || lower === "off") return ok(lower);
  }
  return fail("必须是 \"auto\" | \"on\" | \"off\"");
}

function normalizePriceRates(value) {
  if (value === null) return ok(null);
  if (!Array.isArray(value) || value.length !== 3) {
    return fail("必须是 null 或 [uncachedIn, cachedIn, output] 三项数组");
  }
  const [uncachedIn, cachedIn, output] = value;
  for (const [name, item] of [
    ["uncachedIn", uncachedIn],
    ["cachedIn", cachedIn],
    ["output", output],
  ]) {
    if (typeof item !== "number" || !Number.isFinite(item) || item < 0) {
      return fail(`${name} 必须是有限非负数字`);
    }
  }
  if (!(cachedIn > 0)) {
    return fail("cachedIn 必须大于 0");
  }
  if (uncachedIn < cachedIn) {
    return fail("uncachedIn 必须大于等于 cachedIn");
  }
  return ok([uncachedIn, cachedIn, output]);
}

function normalizeNullablePositiveInteger(value) {
  if (value === null) return ok(null);
  return normalizePositiveInteger(value);
}

function normalizeNullablePositiveFiniteNumber(value) {
  if (value === null) return ok(null);
  return normalizePositiveFiniteNumber(value);
}

/**
 * L2 阈值：允许 "auto"、不小于 1000 的整数，或 (0, 100] 的百分比字符串（如 "25%"）。
 */
function normalizeCutThreshold(value) {
  if (value === "auto") return ok("auto");
  if (typeof value === "number") {
    if (!Number.isInteger(value)) {
      return fail("必须是 \"auto\"、>= 1000 的整数或百分比字符串（如 \"25%\"）");
    }
    if (value < 1000) {
      return fail("整数阈值必须 >= 1000");
    }
    return ok(value);
  }
  if (typeof value === "string") {
    const match = /^(\d+(?:\.\d+)?)%$/.exec(value.trim());
    if (match) {
      const num = Number(match[1]);
      if (!Number.isFinite(num) || num <= 0 || num > 100) {
        return fail("百分比必须在 (0, 100] 范围内");
      }
      return ok(`${match[1]}%`);
    }
  }
  return fail("必须是 \"auto\"、>= 1000 的整数或百分比字符串（如 \"25%\"）");
}

function isStringArray(value) {
  return Array.isArray(value) && value.every((item) => typeof item === "string");
}

/**
 * ingressExcludedTools 支持两种写法：
 * - 字符串数组：整体覆盖（默认语义，模型覆盖时替换基线数组）
 * - { append: [...] }：在已生效列表后追加（合并语义）
 */
function normalizeExcludedTools(value) {
  if (isStringArray(value)) return ok([...value]);
  if (isPlainObject(value)) {
    const keys = Object.keys(value);
    if (keys.length === 1 && keys[0] === "append" && isStringArray(value.append)) {
      return ok({ append: [...value.append] });
    }
    return fail("对象形式只支持 {\"append\": [\"tool\", ...]}");
  }
  return fail("必须是字符串数组，或 {\"append\": [...]} 合并对象");
}

const FIELD_NORMALIZERS = {
  enabled: normalizeBoolean,
  debug: normalizeBoolean,
  allowSubAgents: normalizeBoolean,

  ingressOffload: normalizeBoolean,
  localCut: normalizeBoolean,
  stageFold: normalizeBoolean,

  preset: normalizePreset,
  foldConservatism: normalizeFoldConservatism,
  activeWorkHysteresis: normalizePositiveFiniteNumber,
  appendOnlyReasoningGuard: normalizeTriState,
  reserveTokens: normalizeAutoOrNonNegativeInteger,
  priceRates: normalizePriceRates,
  pricingCliffTokens: normalizeNullablePositiveInteger,
  cacheWriteMultiplier: normalizeNullablePositiveFiniteNumber,

  ingressMinTokens: normalizeNonNegativeInteger,
  ingressExcludedTools: normalizeExcludedTools,

  localCutStartTokens: normalizeCutThreshold,
  localCutPressureTokens: normalizeCutThreshold,
  localCutKeepRounds: normalizeNonNegativeInteger,
  localCutKeepTokens: normalizeNonNegativeInteger,
  localCutChunkMin: normalizePositiveInteger,
  localCutMaxRewriteRatio: normalizeNonNegativeFiniteNumber,
  localCutCutFailed: normalizeBoolean,
  localCutFailedMin: normalizePositiveInteger,
  localCutGuardUserSpans: normalizeAutoOrNonNegativeInteger,
  localCutRequireBackup: normalizeBoolean,

  stateDir: normalizeStateDir,
  shadowMaxMb: normalizePositiveFiniteNumber,
  logMaxKb: normalizePositiveFiniteNumber,
};

function normalizeField(key, value, { allowFrozen = false } = {}) {
  if (Object.hasOwn(FIELD_NORMALIZERS, key)) {
    const result = FIELD_NORMALIZERS[key](value);
    return { ...result, known: true };
  }
  if (allowFrozen && key === "frozen") {
    const result = normalizeBoolean(value);
    return { ...result, known: true };
  }
  return { ok: false, known: false, issue: "未知配置项" };
}

function normalizeModelOverride(pattern, rawOverride, warnings) {
  const label = `models[${JSON.stringify(pattern)}]`;
  if (!isPlainObject(rawOverride)) {
    warnings.push(`${label}：必须是部分配置对象，已忽略`);
    return null;
  }
  const cleaned = {};
  let accepted = false;
  for (const key of Object.keys(rawOverride)) {
    if (key === "models") {
      warnings.push(`${label}.models：不支持嵌套 models，已忽略`);
      continue;
    }
    const result = normalizeField(key, rawOverride[key]);
    if (!result.known) {
      warnings.push(`${label}.${key}：未知配置项，已忽略`);
      continue;
    }
    if (!result.ok) {
      // 模型覆盖中的非法字段直接忽略，回落到全局/默认值
      warnings.push(`${label}.${key}：${result.issue}，已忽略该覆盖项`);
      continue;
    }
    cleaned[key] = result.value;
    accepted = true;
  }
  // 空对象 {} 也保留，表示该规则被匹配但不改变任何字段
  return accepted || Object.keys(rawOverride).length === 0 ? cleaned : null;
}

/**
 * 校验/规范化一份原始配置对象。
 * 返回 { config, warnings }，config 为补全默认值后的完整配置。
 */
// 标记经 normalizeRawConfig 规范化后的配置对象，resolveModelConfig 热路径可跳过重复全量规范化。
const NORMALIZED_CONFIGS = new WeakSet();

function markNormalizedConfig(config) {
  NORMALIZED_CONFIGS.add(config);
  return config;
}

function normalizeRawConfig(raw) {
  const config = cloneDefaults();
  config.models = {};
  const warnings = [];

  if (raw === undefined) {
    return { config: markNormalizedConfig(config), warnings };
  }
  if (!isPlainObject(raw)) {
    warnings.push("配置根节点必须是 JSON 对象，已整体回落默认配置");
    return { config: markNormalizedConfig(config), warnings };
  }

  for (const key of Object.keys(raw)) {
    if (key === "models") continue;
    const result = normalizeField(key, raw[key]);
    if (!result.known) {
      warnings.push(`未知配置项 "${key}"，已忽略`);
      continue;
    }
    if (!result.ok) {
      warnings.push(
        `${key}：${result.issue}，已回落默认值 ${JSON.stringify(DEFAULT_CONFIG[key])}`,
      );
      continue;
    }
    // 顶层 ingressExcludedTools 的 { append: [...] } 展平为普通数组；
    // 顶层不存在“低层基线”之外还要保留的合并语义，避免后续模型/会话合并时继续嵌套对象。
    if (
      key === "ingressExcludedTools" &&
      isPlainObject(result.value) &&
      Array.isArray(result.value.append)
    ) {
      config[key] = [...result.value.append];
      continue;
    }
    config[key] = result.value;
  }

  if (Object.hasOwn(raw, "models")) {
    if (!isPlainObject(raw.models)) {
      warnings.push("models：必须是对象（键为模型匹配规则），已回落默认空对象 {}");
    } else {
      const models = {};
      for (const pattern of Object.keys(raw.models)) {
        if (typeof pattern !== "string" || pattern.trim() === "") {
          warnings.push("models：存在空匹配键，已忽略");
          continue;
        }
        const cleaned = normalizeModelOverride(pattern, raw.models[pattern], warnings);
        if (cleaned !== null) {
          models[pattern] = cleaned;
        }
      }
      config.models = models;
    }
  }

  return { config: markNormalizedConfig(config), warnings };
}

// ---------------------------------------------------------------------------
// 加载与错误日志
// ---------------------------------------------------------------------------

function logError(logger, message, error) {
  if (logger) {
    if (typeof logger.error === "function") {
      logger.error(message, error);
      return;
    }
    if (typeof logger === "function") {
      logger(message, error);
      return;
    }
  }
  process.stderr.write(`[opencode-live-compact] ${message}\n`);
}

function readJsoncConfigFile(path, logger) {
  let stat;
  try {
    stat = statSync(path);
  } catch (err) {
    if (err && (err.code === "ENOENT" || err.code === "ENOTDIR")) {
      return {
        exists: false,
        mtimeMs: 0,
        size: 0,
        raw: null,
        warnings: [],
      };
    }
    const message = `读取配置文件状态失败 (${path}): ${err?.message ?? err}`;
    const error = new Error(message);
    error.cause = err;
    error.transient = true;
    logError(logger, message, error);
    return {
      exists: false,
      mtimeMs: 0,
      size: 0,
      raw: null,
      error,
      warnings: [message],
    };
  }

  if (!stat.isFile()) {
    const message = `配置路径不是普通文件 (${path})`;
    const error = new Error(message);
    error.transient = true;
    logError(logger, message, error);
    return {
      exists: false,
      mtimeMs: 0,
      size: 0,
      raw: null,
      error,
      warnings: [message],
    };
  }

  let text;
  try {
    text = readFileSync(path, "utf8");
  } catch (err) {
    const message = `读取配置文件失败 (${path}): ${err?.message ?? err}`;
    const error = new Error(message);
    error.cause = err;
    error.transient = true;
    logError(logger, message, error);
    return {
      exists: true,
      mtimeMs: stat.mtimeMs,
      size: stat.size,
      raw: null,
      error,
      warnings: [message],
    };
  }

  let raw;
  try {
    raw = JSON.parse(stripJsonc(text));
  } catch (err) {
    const message = `配置文件 JSONC 解析失败 (${path}): ${err?.message ?? err}`;
    const error = new Error(message);
    error.cause = err;
    logError(logger, message, error);
    return {
      exists: true,
      mtimeMs: stat.mtimeMs,
      size: stat.size,
      raw: null,
      error,
      warnings: [message],
    };
  }

  if (!isPlainObject(raw)) {
    const message = `配置文件根节点必须是 JSON 对象 (${path})`;
    const error = new Error(message);
    logError(logger, message, error);
    return {
      exists: true,
      mtimeMs: stat.mtimeMs,
      size: stat.size,
      raw: null,
      error,
      warnings: [message],
    };
  }

  return {
    exists: true,
    mtimeMs: stat.mtimeMs,
    size: stat.size,
    raw,
    warnings: [],
  };
}

// 合并 ingressExcludedTools：仅当高层是 { append: [...] } 时追加到低层已有数组/append 对象；
// 其他形状按高层覆盖处理。
function mergeIngressExcludedTools(prior, incoming) {
  const clone = structuredClone(incoming);
  if (!isPlainObject(clone) || !Array.isArray(clone.append)) return clone;
  if (Array.isArray(prior)) return [...prior, ...clone.append];
  if (isPlainObject(prior) && Array.isArray(prior.append)) {
    return { ...clone, append: [...prior.append, ...clone.append] };
  }
  return clone;
}

/**
 * 合并多层原始配置对象（低优先级 → 高优先级）。
 * - 标量/数组字段：高层覆盖低层；
 * - ingressExcludedTools：高层 { append: [...] } 时追加到低层已有列表；
 * - models 映射：按匹配键合并，相同键内的字段做浅合并，避免高层 options 清空配置文件中的其他模型规则。
 */
export function mergeRawConfigs(...layers) {
  const merged = {};
  let mergedModels = null;

  for (const layer of layers) {
    if (!isPlainObject(layer)) continue;
    for (const [key, value] of Object.entries(layer)) {
      if (value === undefined) continue;
      if (key === "models") {
        if (isPlainObject(value)) {
          if (!mergedModels) mergedModels = {};
          for (const [pattern, override] of Object.entries(value)) {
            if (isPlainObject(override) && isPlainObject(mergedModels[pattern])) {
              const prior = mergedModels[pattern];
              const next = { ...structuredClone(prior), ...structuredClone(override) };
              if (Object.hasOwn(override, "ingressExcludedTools")) {
                next.ingressExcludedTools = mergeIngressExcludedTools(
                  prior.ingressExcludedTools,
                  override.ingressExcludedTools,
                );
              }
              mergedModels[pattern] = next;
            } else {
              mergedModels[pattern] = structuredClone(override);
            }
          }
        } else {
          // 保留非法 models 类型，交给 normalizeRawConfig 产生明确告警
          merged.models = structuredClone(value);
          mergedModels = null;
        }
        continue;
      }
      if (key === "ingressExcludedTools") {
        merged[key] = mergeIngressExcludedTools(merged[key], value);
        continue;
      }
      merged[key] = structuredClone(value);
    }
  }

  if (mergedModels) {
    merged.models = mergedModels;
  }
  return merged;
}

function extractHostOptions(hostOptions, ctx) {
  const candidate = hostOptions !== undefined ? hostOptions : ctx?.options;
  if (!isPlainObject(candidate)) return { configPath: null, raw: null };
  const keys = Object.keys(candidate);
  if (keys.length === 0) return { configPath: null, raw: null };
  const explicitPath = nonEmptyString(candidate.configPath);
  const rest = {};
  for (const [key, value] of Object.entries(candidate)) {
    if (key === "configPath") continue;
    rest[key] = value;
  }
  return {
    configPath: explicitPath,
    raw: Object.keys(rest).length > 0 ? rest : null,
  };
}

function resolveConfigPaths({ configPath, projectConfigPath: explicitProjectPath, hostOptions, ctx, pluginUrl, env }) {
  const pathCtx = { ctx, pluginUrl, env };
  const openCodeConfigDir = resolveOpenCodeConfigDir(pathCtx);
  const extracted = extractHostOptions(hostOptions, ctx);

  let primaryPath = nonEmptyString(configPath);
  if (!primaryPath && extracted.configPath) {
    primaryPath = isAbsolute(extracted.configPath)
      ? extracted.configPath
      : resolve(openCodeConfigDir, extracted.configPath);
  }
  if (!primaryPath) {
    primaryPath = defaultConfigPath(pathCtx);
  }

  let secondaryPath =
    explicitProjectPath !== undefined
      ? nonEmptyString(explicitProjectPath)
      : projectConfigPath(ctx);
  if (secondaryPath && resolve(secondaryPath) === resolve(primaryPath)) {
    secondaryPath = null;
  }

  return {
    path: primaryPath,
    projectPath: secondaryPath,
    hostRaw: extracted.raw,
  };
}

/**
 * 加载配置（按低 → 高优先级合并）：
 *   内置默认 < OpenCode 配置目录 live-compact.jsonc < 工作区 .opencode/live-compact.jsonc < ctx.options
 * - 配置文件不存在时返回默认配置（叠加 ctx.options），绝不自动创建文件。
 * - 解析/校验失败时显式记录错误，返回安全配置 + error + warnings。
 */
export function loadConfig({
  configPath,
  projectConfigPath: explicitProjectPath,
  hostOptions,
  ctx,
  pluginUrl,
  env = process.env,
  logger,
} = {}) {
  const { path, projectPath, hostRaw } = resolveConfigPaths({
    configPath,
    projectConfigPath: explicitProjectPath,
    hostOptions,
    ctx,
    pluginUrl,
    env,
  });

  const userLoaded = readJsoncConfigFile(path, logger);
  const projectLoaded = projectPath ? readJsoncConfigFile(projectPath, logger) : null;

  const warnings = [
    ...userLoaded.warnings,
    ...(projectLoaded?.warnings ?? []),
  ];
  const error = userLoaded.error ?? projectLoaded?.error;
  const sources = [];
  const layers = [];

  if (userLoaded.raw) {
    layers.push(userLoaded.raw);
    sources.push({ type: "user-file", path });
  }
  if (projectLoaded?.raw) {
    layers.push(projectLoaded.raw);
    sources.push({ type: "project-file", path: projectPath });
  }
  if (hostRaw) {
    layers.push(hostRaw);
    sources.push({ type: "ctx.options" });
  }

  const mtimeMs = Math.max(userLoaded.mtimeMs || 0, projectLoaded?.mtimeMs || 0);
  const exists = Boolean(userLoaded.exists || projectLoaded?.exists);

  if (layers.length === 0) {
    return {
      config: markNormalizedConfig(cloneDefaults()),
      path,
      ...(projectPath ? { projectPath } : {}),
      exists,
      mtimeMs,
      ...(error ? { error } : {}),
      warnings,
      sources,
    };
  }

  const mergedRaw = mergeRawConfigs(...layers);
  const normalized = normalizeRawConfig(mergedRaw);
  return {
    config: normalized.config,
    path,
    ...(projectPath ? { projectPath } : {}),
    exists,
    mtimeMs,
    ...(error ? { error } : {}),
    warnings: [...warnings, ...normalized.warnings],
    sources,
  };
}

function statSignature(filePath) {
  if (!filePath) return "none";
  try {
    const st = statSync(filePath);
    if (!st.isFile()) return "not-file";
    return `file:${st.mtimeMs}:${st.ctimeMs}:${st.size}`;
  } catch (err) {
    if (err && (err.code === "ENOENT" || err.code === "ENOTDIR")) return "missing";
    return `err:${err?.code ?? "unknown"}`;
  }
}

/**
 * 基于 mtimeMs 的轻量热重载加载器。
 * 每次 get() 检查用户级与项目级配置文件 stat：mtimeMs / size 变化时重新加载并与 ctx.options 合并；
 * 文件被删除时回落到默认配置（仍保留 ctx.options）。
 */
export function createConfigLoader({
  configPath,
  projectConfigPath: explicitProjectPath,
  hostOptions,
  ctx,
  pluginUrl,
  env = process.env,
  logger,
} = {}) {
  const { path, projectPath } = resolveConfigPaths({
    configPath,
    projectConfigPath: explicitProjectPath,
    hostOptions,
    ctx,
    pluginUrl,
    env,
  });
  let cached = null;
  let cachedSignature = null;

  function computeSignature() {
    return `${statSignature(path)}|${statSignature(projectPath)}`;
  }

  function get() {
    const sig = computeSignature();
    if (cached && cachedSignature === sig) {
      return cached;
    }

    const loaded = loadConfig({
      configPath: path,
      projectConfigPath: projectPath,
      hostOptions,
      ctx,
      pluginUrl,
      env,
      logger,
    });
    // JSONC 语法/根节点错误按签名缓存，避免每个钩子重复同步重读并刷屏日志；
    // 仅对非 ENOENT 的瞬时 stat/IO 异常跳过缓存，便于修复权限后立即生效。
    if (loaded.error && loaded.error.transient === true) {
      cached = null;
      cachedSignature = null;
    } else {
      cached = loaded;
      cachedSignature = sig;
    }
    return loaded;
  }

  function reload() {
    cached = null;
    cachedSignature = null;
    return get();
  }

  return {
    get,
    reload,
    get path() {
      return path;
    },
    get projectPath() {
      return projectPath;
    },
  };
}

// ---------------------------------------------------------------------------
// 按模型覆盖解析
// ---------------------------------------------------------------------------

/**
 * 解析 modelRef 为规范标识。
 * - 对象：{ providerID, id, variant }（兼容 modelID 字段）
 * - 字符串：`providerID/modelID#variant` 或 `modelID#variant`
 *
 * 字符串歧义说明：modelID 本身可能含 `/`（如聚合网关下的
 * `opencode-go/deepseek-v4.1-flash`）。这里约定：至少三段（两个及以上 `/`）时
 * 第一段视为 providerID，其余作为 modelID；否则整体视为 modelID、providerID 为空。
 * 两种情况下的 fullKey 字符串一致，因此匹配结果不受该歧义影响。
 */
function parseModelRef(modelRef) {
  let providerID = "";
  let modelID = "";
  let variant = "";

  if (typeof modelRef === "string") {
    let rest = modelRef.trim();
    const hashIndex = rest.lastIndexOf("#");
    if (hashIndex !== -1) {
      variant = rest.slice(hashIndex + 1).trim();
      rest = rest.slice(0, hashIndex).trim();
    }
    const segments = rest.split("/").filter((segment) => segment !== "");
    if (segments.length >= 3) {
      providerID = segments[0];
      modelID = segments.slice(1).join("/");
    } else {
      modelID = rest;
    }
  } else if (isPlainObject(modelRef)) {
    providerID =
      typeof modelRef.providerID === "string" ? modelRef.providerID.trim() : "";
    const rawID =
      typeof modelRef.id === "string"
        ? modelRef.id
        : typeof modelRef.modelID === "string"
          ? modelRef.modelID
          : "";
    modelID = rawID.trim();
    variant = typeof modelRef.variant === "string" ? modelRef.variant.trim() : "";
  }

  const fullKey = providerID ? `${providerID}/${modelID}` : modelID;
  const fullVariantKey = variant && fullKey ? `${fullKey}#${variant}` : "";
  const bareModelID = modelID ? modelID.split("/").at(-1) : "";

  return {
    providerID,
    modelID,
    variant,
    fullKey,
    fullVariantKey,
    bareModelID,
  };
}

function globToRegExp(glob) {
  const escaped = glob
    .replace(/[.+^${}()|[\]\\?]/g, "\\$&")
    .replace(/\*/g, ".*");
  return new RegExp(`^${escaped}$`, "i");
}

function applyOverride(effective, override) {
  if (!override) return;
  for (const key of Object.keys(override)) {
    if (key === "models") continue;
    const value = override[key];
    if (
      key === "ingressExcludedTools" &&
      isPlainObject(value) &&
      Array.isArray(value.append)
    ) {
      // 合并语义：追加到当前已生效列表
      const current = Array.isArray(effective.ingressExcludedTools)
        ? effective.ingressExcludedTools
        : [];
      effective.ingressExcludedTools = [...current, ...value.append];
    } else {
      effective[key] = structuredClone(value);
    }
  }
}

/**
 * 解析指定模型最终生效的配置。
 * 优先级（低 → 高）：
 *   全局基线 < 通配符规则（按非 * 字符数升序）< bareModelID 精确
 *   < modelID 精确 < fullKey 精确 < fullVariantKey 精确 < sessionOverrides
 *
 * @param {object} config 已加载的配置（loadConfig(...).config 或等价对象）
 * @param {object|string} modelRef 模型引用
 * @param {object} [sessionOverrides] 运行时覆盖（如 /live-compact 命令设置；可含 frozen）
 * @param {object} [stateDirContext] 用于解析默认 stateDir 的 OpenCode 运行时上下文或标准环境（{ ctx, env }）
 */
export function resolveModelConfig(
  config,
  modelRef,
  sessionOverrides = {},
  stateDirContext = process.env,
) {
  // 已规范化的配置跳过重复全量清洗；直接传入部分/未清洗对象时仍防御性再规范化。
  const base =
    config && typeof config === "object" && NORMALIZED_CONFIGS.has(config)
      ? config
      : normalizeRawConfig(config).config;

  const parsed = parseModelRef(modelRef);
  const { providerID, modelID, variant, fullKey, fullVariantKey, bareModelID } = parsed;

  const targets = {
    fullVariantKey: fullVariantKey.toLowerCase(),
    fullKey: fullKey.toLowerCase(),
    modelID: modelID.toLowerCase(),
    bareModelID: bareModelID.toLowerCase(),
  };

  const wildcardEntries = [];
  const exactEntries = [];

  Object.keys(base.models).forEach((pattern, index) => {
    const trimmed = pattern.trim();
    if (!trimmed) return;
    const lower = trimmed.toLowerCase();

    if (lower.includes("*")) {
      const regex = globToRegExp(lower);
      const candidates = [
        targets.fullVariantKey,
        targets.fullKey,
        targets.modelID,
        targets.bareModelID,
      ];
      if (candidates.some((target) => target && regex.test(target))) {
        // 非 * 字符越多越具体，越晚应用（覆盖泛通配）
        const specificity = [...lower].filter((ch) => ch !== "*").length;
        wildcardEntries.push({ pattern, specificity, index });
      }
      return;
    }

    // 精确规则：同一条规则只应用一次，归入命中的最具体层级
    let level = -1;
    if (targets.bareModelID && lower === targets.bareModelID) level = 0;
    else if (targets.modelID && lower === targets.modelID) level = 1;
    else if (targets.fullKey && lower === targets.fullKey) level = 2;
    else if (targets.fullVariantKey && lower === targets.fullVariantKey) level = 3;
    if (level >= 0) {
      exactEntries.push({ pattern, level, index });
    }
  });

  wildcardEntries.sort(
    (a, b) => a.specificity - b.specificity || a.index - b.index,
  );
  exactEntries.sort((a, b) => a.level - b.level || a.index - b.index);

  const effective = structuredClone(base);
  delete effective.models;
  const matchedPatterns = [];

  for (const entry of wildcardEntries) {
    applyOverride(effective, base.models[entry.pattern]);
    matchedPatterns.push(entry.pattern);
  }
  for (const entry of exactEntries) {
    applyOverride(effective, base.models[entry.pattern]);
    matchedPatterns.push(entry.pattern);
  }

  // 最高优先级：运行时会话覆盖（复用 applyOverride 处理 ingressExcludedTools 的 { append } 语义）
  if (isPlainObject(sessionOverrides)) {
    const normalizedOverrides = {};
    for (const key of Object.keys(sessionOverrides)) {
      if (key === "models") continue;
      const result = normalizeField(key, sessionOverrides[key], { allowFrozen: true });
      if (!result.known || !result.ok) continue;
      normalizedOverrides[key] = result.value;
    }
    applyOverride(effective, normalizedOverrides);
  }

  // stateDir：null/未设置时解析为 OpenCode 状态目录下的 live-compact
  if (effective.stateDir === null || effective.stateDir === undefined || effective.stateDir === "") {
    effective.stateDir = defaultStateDir(stateDirContext);
  }

  return {
    effective,
    matchedPatterns,
    modelKey: fullVariantKey || fullKey,
    providerID,
    modelID,
    variant,
  };
}
