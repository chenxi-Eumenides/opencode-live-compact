// OpenCode V2 插件主入口：装配 L1 入站归档、L2 本地确定性小切、L3 Penro 经济折叠、
// `live_compact_context` 工具、`/live-compact` 命令与事件流用量采集。
// 零外部依赖，纯 ESM。
import { createHash } from "node:crypto";
import { statSync } from "node:fs";
import { dirname, resolve as resolvePath } from "node:path";
import { fileURLToPath } from "node:url";
import {
  createConfigLoader,
  resolveModelConfig,
} from "./config.js";
import {
  deleteSessionState,
  loadSessionState,
  saveSessionState,
} from "./session-store.js";
import { PenroSessionController } from "./penro-session.js";
import { appendOnlyReason, sessionPaused } from "./penro-route.js";
import { offloadToolResult } from "./penro-ingress.js";
import { groupsOf, prefixKey } from "./penro-fold.js";
import { estimateRequestCost, normalizeHostCost } from "./penro-rates.js";
import { fidelityContract } from "./penro-presets.js";
import {
  applyShadowGate,
  cutSettings,
  estimateTokens,
  renderCut,
  resolveGuardUserSpans,
  resolveMaxRewriteRatio,
  resolvePressureTokens,
  resolveStartTokens,
  selectCuts,
  textOf,
} from "./plan.js";
import { pinShadowSession, pruneShadow, rememberOriginal, shadowRoot, shadowTarget } from "./shadow.js";
import {
  applySessionProjectionToMessages,
  extractToolResultText,
  replaceExecuteAfterResult,
  toPenroProjectionFromHistory,
  toPenroProjectionFromMessages,
} from "./projection.js";
import { createLiveCompactContextTool } from "./context-tool.js";
import { createLiveCompactCommand } from "./commands.js";
import { logEvent } from "./telemetry.js";

export const PLUGIN_ID = "opencode-live-compact";

const INSTRUCTION_TAG = "<live_compact_instructions>";
const MODEL_REFRESH_MS = 250;
const IMAGE_TOKENS = 1200;
const MAX_SEEN_STEPS = 512;
const DEFAULT_SHADOW_MAX_MB = 512;
const EVENT_LOOP_SHUTDOWN_MS = 250;

const isPlainObject = (value) =>
  value !== null && typeof value === "object" && !Array.isArray(value);

function numberOrZero(value) {
  const num = Number(value);
  return Number.isFinite(num) && num >= 0 ? num : 0;
}

function unwrapData(raw) {
  if (raw && typeof raw === "object" && !Array.isArray(raw) && "data" in raw && !("id" in raw)) {
    return raw.data;
  }
  return raw;
}

function unwrapHistory(raw) {
  if (Array.isArray(raw)) return raw;
  if (raw && Array.isArray(raw.data)) return raw.data;
  if (raw && Array.isArray(raw.history)) return raw.history;
  return [];
}

function normalizeModelRef(value) {
  if (!value) return null;
  if (typeof value === "string") {
    const trimmed = value.trim();
    return trimmed ? { id: trimmed } : null;
  }
  if (!isPlainObject(value)) return null;
  const rawId = value.id ?? value.modelID ?? value.modelId;
  if (typeof rawId !== "string" || rawId.trim() === "") return null;
  const out = { id: rawId.trim() };
  if (typeof value.providerID === "string" && value.providerID.trim() !== "") {
    out.providerID = value.providerID.trim();
  }
  if (typeof value.variant === "string" && value.variant.trim() !== "") {
    out.variant = value.variant.trim();
  }
  return out;
}

function modelRefKey(modelRef) {
  if (!modelRef) return "";
  return `${modelRef.providerID ?? ""}/${modelRef.id ?? ""}#${modelRef.variant ?? ""}`;
}

function mergeModel(modelRef, modelInfo) {
  const merged = { ...(modelRef ?? {}), ...(modelInfo ?? {}) };
  if (!merged.id && modelRef?.id) merged.id = modelRef.id;
  if (!merged.id && modelRef?.modelID) merged.id = modelRef.modelID;
  return merged;
}

function contextWindowOf(modelInfo) {
  const values = [modelInfo?.limit?.input, modelInfo?.limit?.context]
    .map(Number)
    .filter((value) => Number.isFinite(value) && value > 0);
  if (values.length) return Math.min(...values);
  const fallback = Number(modelInfo?.contextWindow);
  return Number.isFinite(fallback) && fallback > 0 ? fallback : 200000;
}

// 归一化并提取一个宿主模型价格对象（兼容数组包装与 { input, output, cache } 形状）。
function hostCostOf(modelInfo) {
  const raw = modelInfo?.cost;
  if (Array.isArray(raw)) {
    if (raw.length === 3 && raw.every((item) => Number.isFinite(Number(item)))) return raw;
    for (const item of raw) {
      const direct = normalizeHostCost(item);
      if (direct) return direct;
    }
    return undefined;
  }
  return normalizeHostCost(raw);
}

// 把 history 中 assistant 条目的原始内容整理成 appendOnlyReason 可识别的消息列表。
function guardMessagesFromHistory(history) {
  const list = unwrapHistory(history);
  const messages = [];
  for (const entry of list) {
    if (!entry || typeof entry !== "object") continue;
    const role = entry.role ?? (entry.type === "assistant" ? "assistant" : entry.type === "user" ? "user" : null);
    if (role !== "assistant") continue;
    messages.push({
      role: "assistant",
      id: entry.id ?? null,
      content: entry.content,
      ...(entry.providerMetadata !== undefined ? { providerMetadata: entry.providerMetadata } : {}),
      ...(entry.provider_metadata !== undefined ? { provider_metadata: entry.provider_metadata } : {}),
    });
  }
  return messages;
}

// 估算单条投影消息的 token 成本；无法识别的块视为无法估价（Infinity）。
function messageTokens(message) {
  const textCost = (value) => (typeof value === "string" ? estimateTokens(value) : Infinity);
  try {
    let total = 0;
    const content = message?.content;
    if (typeof content === "string") return textCost(content);
    if (!Array.isArray(content)) return Infinity;
    for (const block of content) {
      if (!block || typeof block !== "object") return Infinity;
      switch (block.type) {
        case "text":
          total += textCost(block.text);
          break;
        case "thinking":
          total += textCost(block.thinking ?? block.text);
          break;
        case "reasoning":
          total += textCost(block.text);
          break;
        case "image":
          total += IMAGE_TOKENS;
          break;
        case "toolCall":
        case "tool-call":
        case "tool_call":
          total +=
            textCost(block.name ?? block.toolName ?? "") +
            textCost(JSON.stringify(block.arguments ?? block.input ?? {}));
          break;
        default:
          return Infinity;
      }
      if (!Number.isFinite(total)) return Infinity;
    }
    return total;
  } catch {
    return Infinity;
  }
}

function estimateItemsTokens(items) {
  let total = 0;
  for (const item of items ?? []) {
    let tokens = messageTokens(item?.message);
    if (!Number.isFinite(tokens)) {
      const fallback = estimateTokens(textOf(item?.message?.content) || JSON.stringify(item?.message ?? {}));
      tokens = Number.isFinite(fallback) ? fallback : 0;
    }
    total += tokens;
  }
  return total;
}

// 参考 pi-live-compact/src/extension.js::batchCost：统计从首张卡片到结尾的重写成本，
// 非压力状态下若非压力节省无法覆盖重写倍数（maxRewriteRatio），推迟整批小切。
function batchCost(items, accepted, maxRewriteRatio) {
  if (!accepted.length) {
    return { reason: "evaluated", tails: new Map(), tailTokens: 0, netSaved: 0, rewriteTokens: 0, maxRewriteRatio };
  }
  const cards = new Map(
    accepted.map((cut) => [cut.index, cut.cardTokens + (cut.images?.length ?? 0) * IMAGE_TOKENS]),
  );
  const tails = new Map();
  let tokens = 0;
  for (let index = items.length - 1; index >= accepted[0].index; index -= 1) {
    if (cards.has(index)) tails.set(index, tokens);
    const cost = cards.get(index) ?? messageTokens(items[index]?.message);
    tokens = Number.isFinite(tokens) && Number.isFinite(cost) ? tokens + cost : Infinity;
  }
  const netSaved = accepted.reduce((sum, cut) => sum + cut.tokens - cut.cardTokens, 0);
  const deferred =
    maxRewriteRatio > 0 && (!Number.isFinite(tokens) || tokens > maxRewriteRatio * netSaved);
  return {
    reason: deferred ? "cache_rewrite" : "evaluated",
    tails,
    tailTokens: tails.get(accepted[0].index),
    netSaved,
    rewriteTokens: tokens,
    maxRewriteRatio,
  };
}

// 判断一条用户消息是否明显由插件自身注入（notice 或 /live-compact 反馈），
// 避免回合中途执行命令时被误当作新的用户回合触发 controller.onUserTurn()。
function isSyntheticPluginUserText(text) {
  if (!text) return false;
  const trimmed = text.trimStart();
  if (trimmed.includes("<live_compact_notice>")) return true;
  if (/^(?:\/live-compact\b|##\s*(?:Live Compact|`\/live-compact`))/i.test(trimmed)) return true;
  if (
    /^(?:✅\s*(?:已清除当前会话的所有覆写|当前会话\s+(?:preset|`(?:localCut|ingressOffload|stageFold)`))|❌\s*(?:用法：\/live-compact|未知子命令|多余参数|`\/live-compact\b)|🧊\s*已冻结当前会话|🔥\s*已解冻当前会话|⏸️\s*已停用当前会话的 Live Compact|▶️\s*已启用当前会话的 Live Compact)/u.test(
      trimmed,
    )
  ) {
    return true;
  }
  return false;
}

function lastUserIdOf(messages) {
  for (let index = (messages?.length ?? 0) - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (message?.role !== "user") continue;
    const text = textOf(message.content);
    if (isSyntheticPluginUserText(text)) continue;
    if (typeof message.id === "string" && message.id) return message.id;
    // 纯图片/文件消息没有文本，回退到对内容做哈希，确保仍能识别用户回合变化。
    const basis = text || JSON.stringify(message.content ?? null);
    return `sha256:${createHash("sha256").update(basis).digest("hex").slice(0, 24)}`;
  }
  return null;
}

function appendSystemInstructions(event, controller) {
  const contract = controller?.tier?.fidelityContract === true ? fidelityContract : "";
  const lines = [
    INSTRUCTION_TAG,
    "Earlier tool outputs may have been archived behind [shadow:ingress:...], [shadow:cut:...] or [shadow:fold:...] markers.",
    'Use live_compact_context with action="read" + target="<id>" (e.g. ingress:<id>, cut:<id>, fold:<id>, fold:<id>:catalog, or fold:index) to recall exact original text (supports offset/limit/charOffset); action="find" with query/queries to search; action="status" to inspect state.',
    'ONLY when a <live_compact_notice> appears in the current turn, call live_compact_context alone with action="fold" and changes=[{start_id, end_id?, text}] in notice order (omit correction/override unless instructed). Never call fold without a current notice, and only retry a rejected fold if a new retry <live_compact_notice> appears.',
  ];
  if (contract) lines.push(contract);
  lines.push("</live_compact_instructions>");
  const text = lines.join("\n");

  const system = event.system;
  if (Array.isArray(system)) {
    const exists = system.some(
      (part) => typeof part?.text === "string" && part.text.includes(INSTRUCTION_TAG),
    );
    if (exists) return false;
    system.push({ type: "text", text });
    return true;
  }
  if (typeof system === "string") {
    if (system.includes(INSTRUCTION_TAG)) return false;
    event.system = system ? `${system}\n\n${text}` : text;
    return true;
  }
  event.system = [{ type: "text", text }];
  return true;
}

function blockedReasonFor({ state, effective, paused, isSubAgent, appendOnly }) {
  if (isSubAgent && effective?.allowSubAgents === false) {
    return "Sub-agent sessions are excluded (allowSubAgents=false)";
  }
  if (paused) {
    if (state?.sessionOverrides?.frozen === true) return "Live Compact is frozen for this session";
    return "Live Compact is disabled or paused for this session";
  }
  if (appendOnly) return `Append-only reasoning guard (${appendOnly})`;
  return undefined;
}

// OpenCode V2 服务端按活跃工作区加载本地插件时，prepareSource 会清除 Bun 模块缓存
// （delete require.cache[t]）并重新 import，导致同一进程内每个工作区各持有一份独立的模块副本，
// 但全局事件流 ctx.event.subscribe() 仍向所有工作区实例广播全部会话的事件。
// 因此必须将进程级共享状态池挂到 globalThis[Symbol.for(...)]，使同进程不同模块副本共享同一状态池；
// 同时记录源码文件指纹（MODULE_CODE_STAMP），在 OpenCode 热重载修改后的源码时平滑升级 controller 实例。
const SHARED_RUNTIME_KEY = Symbol.for("opencode-live-compact.runtime.v1");
const MODULE_FILE = fileURLToPath(import.meta.url);
const MODULE_DIR = dirname(MODULE_FILE);
// 同时兼容单文件打包部署（记录自身文件指纹）与多文件源码直跑（补充核心子模块指纹）。
const MODULE_CODE_STAMP = (() => {
  const targets = [
    ["self", MODULE_FILE],
    ...[
      "index.js",
      "penro-session.js",
      "penro-fold.js",
      "projection.js",
      "plan.js",
      "penro-policy.js",
      "penro-estimators.js",
    ].map(
      (name) => [name, resolvePath(MODULE_DIR, name)],
    ),
  ];
  const seen = new Set();
  const parts = [];
  for (const [label, filePath] of targets) {
    if (seen.has(filePath)) continue;
    seen.add(filePath);
    try {
      const st = statSync(filePath);
      parts.push(`${label}:${Math.floor(st.mtimeMs)}:${st.size}`);
    } catch {
      // 单文件部署时不含分拆的源码文件，跳过不存在的子模块即可。
    }
  }
  return parts.join("|") || "unknown";
})();

function getSharedRuntime() {
  let runtime = globalThis[SHARED_RUNTIME_KEY];
  if (!runtime || typeof runtime !== "object" || !(runtime.pools instanceof Map)) {
    runtime = {
      pools: new Map(),
      nextInstanceSeq: 1,
    };
    globalThis[SHARED_RUNTIME_KEY] = runtime;
  }
  return runtime;
}

function acquireStatePool(stateDir, instanceId) {
  const runtime = getSharedRuntime();
  const key = resolvePath(stateDir);
  let pool = runtime.pools.get(key);
  if (!pool) {
    pool = {
      key,
      refCount: 0,
      liveInstances: new Set(),
      sessions: new Map(),
      pins: new Map(),
      subagentCache: new Map(),
      locationCache: new Map(),
      seenStepIds: new Set(),
      seenCompactions: new Set(),
      deletedSessions: new Set(),
    };
    runtime.pools.set(key, pool);
  }
  if (!(pool.locationCache instanceof Map)) pool.locationCache = new Map();
  if (!(pool.seenStepIds instanceof Set)) pool.seenStepIds = new Set();
  pool.refCount += 1;
  pool.liveInstances.add(instanceId);
  return pool;
}

function normalizeLocationRef(loc) {
  if (!isPlainObject(loc) || typeof loc.directory !== "string" || !loc.directory) return null;
  return {
    directory: resolvePath(loc.directory),
    workspaceID: typeof loc.workspaceID === "string" && loc.workspaceID ? loc.workspaceID : null,
  };
}

function locationsMatch(a, b) {
  if (!a || !b) return true;
  if (a.directory !== b.directory) return false;
  if (a.workspaceID && b.workspaceID && a.workspaceID !== b.workspaceID) return false;
  return true;
}

function lastUserSourceIdOfItems(items) {
  for (let i = items.length - 1; i >= 0; i -= 1) {
    if (items[i]?.message?.role === "user") return items[i].sourceId ?? null;
  }
  return null;
}

function itemContainsToolCall(item, callId) {
  if (!item || item.message?.role !== "assistant") return false;
  const content = Array.isArray(item.message.content) ? item.message.content : [];
  if (!callId) return content.some((part) => part?.type === "toolCall");
  return content.some((part) => part?.type === "toolCall" && part.id === callId);
}

function rememberBounded(set, value, maxSize = 256) {
  if (!value) return;
  set.add(value);
  if (set.size > maxSize) {
    set.delete(set.values().next().value);
  }
}

/**
 * 创建插件实例（便于测试注入 configPath / env）。
 * 返回 OpenCode V2 插件契约 `{ id, setup(ctx) }`。
 */
export function createLiveCompactPlugin(options = {}) {
  const env = options.env ?? process.env;
  const explicitConfigPath = options.configPath;

  return {
    id: PLUGIN_ID,

    async setup(ctx) {
      const runtimeContext = { ctx, pluginUrl: import.meta.url, env };
      let baseTelemetry = { ctx, env };

      const configLogger = (message, error) => {
        logEvent(
          { event: "config_error", message, error: error?.message ?? null },
          baseTelemetry,
        );
        process.stderr.write(
          `[opencode-live-compact] ${message}${error?.message ? `: ${error.message}` : ""}\n`,
        );
      };
      const configLoader = createConfigLoader({
        configPath: explicitConfigPath,
        ctx,
        pluginUrl: import.meta.url,
        env,
        logger: configLogger,
      });

      const sharedRuntime = getSharedRuntime();
      const instanceId = sharedRuntime.nextInstanceSeq++;
      const hostLocation = normalizeLocationRef(ctx?.location);
      const initialPoolDir = resolveModelConfig(
        configLoader.get().config,
        "",
        {},
        runtimeContext,
      ).effective.stateDir;
      baseTelemetry = { ctx, env, stateDir: initialPoolDir };
      const pool = acquireStatePool(initialPoolDir, instanceId);
      const sessions = pool.sessions;
      const pins = pool.pins;
      const subagentCache = pool.subagentCache;
      const registrations = [];
      let lastWarningSignature = "";

      function claimSessionOwnership(entry) {
        if (entry) {
          entry.ownerInstanceId = instanceId;
          if (hostLocation) pool.locationCache.set(entry.sessionID, hostLocation);
        }
        return entry;
      }

      // 跨 await 存活校验：会话被删除或被新 entry 替换后禁止继续写状态/落盘。
      function isEntryAlive(sessionID, entry) {
        return sessions.get(sessionID) === entry && !pool.deletedSessions.has(sessionID);
      }

      function shouldHandleEventForSession(sessionID) {
        const existing = sessions.get(sessionID);
        if (
          existing?.ownerInstanceId &&
          existing.ownerInstanceId !== instanceId &&
          pool.liveInstances.has(existing.ownerInstanceId)
        ) {
          return false;
        }
        if (hostLocation && pool.locationCache.has(sessionID)) {
          if (!locationsMatch(hostLocation, pool.locationCache.get(sessionID))) return false;
        }
        return true;
      }

      async function sessionBelongsToInstance(sessionID) {
        if (!shouldHandleEventForSession(sessionID)) return false;
        if (!hostLocation) return true;
        if (pool.locationCache.has(sessionID)) {
          return locationsMatch(hostLocation, pool.locationCache.get(sessionID));
        }
        if (typeof ctx.session?.get !== "function") return true;
        try {
          const raw = await ctx.session.get({ sessionID });
          const info = raw?.data ?? raw;
          const loc = normalizeLocationRef(info?.location);
          if (loc) {
            pool.locationCache.set(sessionID, loc);
            return locationsMatch(hostLocation, loc);
          }
        } catch {
          // 会话可能已删除或宿主不支持 location 字段，回退到共享池去重。
        }
        return true;
      }

      function telemetryOf(effective) {
        const out = { ...baseTelemetry };
        if (effective?.stateDir) out.stateDir = effective.stateDir;
        if (Number.isFinite(effective?.logMaxKb)) out.logMaxKb = effective.logMaxKb;
        if (effective?.debug === true) out.debug = true;
        return out;
      }

      function logError(message, error, telemetry = baseTelemetry) {
        const detail = {
          event: "plugin_error",
          message,
          error: error?.message ?? String(error),
        };
        if (error?.stack) detail.stack = String(error.stack).slice(0, 2000);
        logEvent(detail, telemetry);
        process.stderr.write(
          `[opencode-live-compact] ${message}: ${error?.message ?? String(error)}\n`,
        );
      }

      function logDebug(event, telemetry = baseTelemetry) {
        logEvent(event, telemetry);
      }

      function maybeLogWarnings(loaded) {
        if (!Array.isArray(loaded?.warnings) || loaded.warnings.length === 0) return;
        const signature = `${loaded.path}:${loaded.mtimeMs}:${loaded.warnings.length}:${loaded.warnings[0]}`;
        if (signature === lastWarningSignature) return;
        lastWarningSignature = signature;
        logEvent(
          { event: "config_warnings", path: loaded.path, warnings: loaded.warnings },
          baseTelemetry,
        );
      }

      // -----------------------------------------------------------------------
      // 模型元数据延迟缓存（解决 setup 加载竞态）
      // -----------------------------------------------------------------------
      const modelCatalog = (() => {
        let cached = null;
        let hasFetched = false;
        let emptyRetries = 0;
        let lastFetch = 0;
        let inflight = null;

        const extractModels = (raw) => {
          if (Array.isArray(raw)) return raw;
          if (Array.isArray(raw?.data)) return raw.data;
          if (Array.isArray(raw?.models)) return raw.models;
          return null;
        };

        const findModel = (models, modelRef) => {
          if (!Array.isArray(models) || !modelRef?.id) return undefined;
          const id = modelRef.id;
          const providerID = modelRef.providerID ?? "";
          return models.find((model) => {
            if (!model || typeof model !== "object") return false;
            const modelId = model.id ?? model.modelID ?? model.modelId ?? "";
            if (modelId !== id && model.modelID !== id) return false;
            if (providerID && model.providerID && model.providerID !== providerID) return false;
            return true;
          });
        };

        const refresh = () => {
          if (typeof ctx.model?.list !== "function") return Promise.resolve();
          if (inflight) return inflight;
          inflight = (async () => {
            try {
              const raw = await ctx.model.list();
              const list = extractModels(raw);
              // 启动阶段若返回空列表，允许有限次重试（最多 3 次），之后仍受 MODEL_REFRESH_MS 节流。
              if (list && list.length > 0) {
                cached = list;
                emptyRetries = 0;
              } else if (list) {
                cached = null;
                emptyRetries += 1;
              } else {
                emptyRetries = 3;
                logEvent(
                  { event: "model_catalog", result: "unexpected_shape", rawType: typeof raw },
                  baseTelemetry,
                );
              }
              hasFetched = true;
              lastFetch = Date.now();
            } catch (error) {
              hasFetched = true;
              emptyRetries = 3;
              lastFetch = Date.now();
              logError("ctx.model.list() 调用失败", error, baseTelemetry);
            }
          })().finally(() => {
            inflight = null;
          });
          return inflight;
        };

        return {
          async get(modelRef) {
            const ref = normalizeModelRef(modelRef);
            if (!ref) return undefined;
            const hit = findModel(cached, ref);
            if (hit) return hit;
            // 缓存未命中或从未刷新：受 MODEL_REFRESH_MS 节流重新拉取（并发调用共享 inflight）。
            const now = Date.now();
            if (
              !hasFetched ||
              (cached === null && emptyRetries > 0 && emptyRetries < 3) ||
              now - lastFetch >= MODEL_REFRESH_MS
            ) {
              await refresh();
              const retry = findModel(cached, ref);
              if (retry) return retry;
              logEvent(
                { event: "model_catalog", result: "miss", modelKey: modelRefKey(ref) },
                baseTelemetry,
              );
            }
            return undefined;
          },
        };
      })();

      // -----------------------------------------------------------------------
      // 会话状态与子代理缓存
      // -----------------------------------------------------------------------
      async function sessionModelOf(sessionID) {
        if (typeof ctx.session?.get !== "function") return null;
        try {
          const raw = await ctx.session.get({ sessionID });
          const session = unwrapData(raw);
          const ref = normalizeModelRef(session?.model ?? session?.modelRef ?? null);
          return ref;
        } catch (error) {
          logError("ctx.session.get() 读取模型失败", error, baseTelemetry);
          return null;
        }
      }

      async function isSubAgent(sessionID) {
        if (!sessionID) return false;
        if (subagentCache.has(sessionID)) return subagentCache.get(sessionID);
        if (typeof ctx.session?.get !== "function") return false;
        try {
          const raw = await ctx.session.get({ sessionID });
          const session = unwrapData(raw);
          const hasParent = Boolean(
            session?.parentID ?? session?.parentId ?? session?.parent_id ?? null,
          );
          subagentCache.set(sessionID, hasParent);
          return hasParent;
        } catch (error) {
          logError("ctx.session.get() 检查子代理失败", error, baseTelemetry);
          return false;
        }
      }

      async function readHistory(sessionID) {
        if (typeof ctx.session?.context !== "function") return [];
        const raw = await ctx.session.context({ sessionID });
        return unwrapHistory(raw);
      }

      function resolveEntryEffective(entry, modelRef) {
        const loaded = configLoader.get();
        maybeLogWarnings(loaded);
        const ref = normalizeModelRef(modelRef) ?? normalizeModelRef(entry.state.lastModelRef);
        const resolved = resolveModelConfig(
          loaded.config,
          ref ?? "",
          entry.state.sessionOverrides ?? {},
          runtimeContext,
        );
        entry.effective = resolved.effective;
        entry.matchedPatterns = resolved.matchedPatterns;
        entry.modelKey = resolved.modelKey;
        entry.loaded = loaded;
        return resolved;
      }

      function syncPaths(entry, effective) {
        const nextShadow = shadowRoot({ stateDir: effective.stateDir });
        if (nextShadow !== entry.shadowPath) {
          if (entry.pinRelease) {
            try {
              entry.pinRelease();
            } catch (error) {
              logError("切换 Shadow 路径时释放 pin 失败", error, telemetryOf(effective));
            }
            entry.pinRelease = undefined;
            pins.delete(entry.sessionID);
          }
          entry.shadowPath = nextShadow;
        }
        entry.stateDir = effective.stateDir;
        return entry.shadowPath;
      }

      function ensureSession(sessionID, modelRef) {
        pool.deletedSessions.delete(sessionID);
        const existing = sessions.get(sessionID);
        if (existing) {
          if (existing.codeStamp !== MODULE_CODE_STAMP) {
            existing.controller = PenroSessionController.fromSnapshot(
              existing.controller.toSnapshot(),
              existing.effective,
              (record) => logEvent({ sessionID, ...record }, telemetryOf(existing.effective)),
            );
            existing.codeStamp = MODULE_CODE_STAMP;
          }
          return existing;
        }

        const loaded = configLoader.get();
        maybeLogWarnings(loaded);
        const initial = resolveModelConfig(
          loaded.config,
          normalizeModelRef(modelRef) ?? "",
          {},
          runtimeContext,
        );
        const stateDir = initial.effective.stateDir;
        const state = loadSessionState(sessionID, stateDir, {
          ctx,
          env,
          debug: initial.effective.debug === true,
          stateDir,
          logMaxKb: initial.effective.logMaxKb,
        });
        if (!isPlainObject(state.sessionOverrides)) state.sessionOverrides = {};
        if (!isPlainObject(state.cuts)) state.cuts = {};
        if (!Array.isArray(state.folds)) state.folds = [];
        if (!isPlainObject(state.receipts)) state.receipts = {};

        const entry = {
          sessionID,
          state,
          stateDir,
          shadowPath: shadowRoot({ stateDir }),
          effective: initial.effective,
          matchedPatterns: initial.matchedPatterns,
          modelKey: initial.modelKey,
          pinRelease: undefined,
          noticeSnapshot: null,
          codeStamp: MODULE_CODE_STAMP,
          controller: PenroSessionController.fromSnapshot(
            state.controllerSnapshot,
            initial.effective,
            (record) => logEvent({ sessionID, ...record }, telemetryOf(entry.effective)),
          ),
        };
        sessions.set(sessionID, entry);
        return entry;
      }

      function persistEntry(entry, effective) {
        const resolvedEffective = effective ?? entry.effective ?? {};
        entry.state.controllerSnapshot = entry.controller.toSnapshot();
        const stateDir = resolvedEffective.stateDir ?? entry.stateDir;
        entry.stateDir = stateDir;
        saveSessionState(entry.state, stateDir, {
          ctx,
          env,
          debug: resolvedEffective.debug === true,
          stateDir,
          logMaxKb: resolvedEffective.logMaxKb,
        });
      }

      function ensurePinned(entry, effective) {
        if (entry.pinRelease) return entry.pinRelease;
        let release;
        try {
          release = pinShadowSession(entry.sessionID, entry.shadowPath);
        } catch (error) {
          logError("pinShadowSession 失败", error, telemetryOf(effective ?? entry.effective));
        }
        if (typeof release === "function") {
          entry.pinRelease = release;
          pins.set(entry.sessionID, { release, entry });
        }
        return release;
      }

      function shadowMaxBytesOf(effective) {
        const mb = Number(effective?.shadowMaxMb);
        const safeMb = Number.isFinite(mb) && mb > 0 ? mb : DEFAULT_SHADOW_MAX_MB;
        return Math.floor(safeMb * 1024 * 1024);
      }

      async function currentModelRef(entry) {
        return (
          normalizeModelRef(entry.state.lastModelRef) ??
          normalizeModelRef(entry.effectiveModelRef) ??
          (await sessionModelOf(entry.sessionID))
        );
      }

      function makeStatusReport({
        sessionID,
        entry,
        effective,
        matchedPatterns,
        modelRef,
        blocked,
        isSubAgent,
        appendOnly,
      }) {
        const state = entry.state;
        const controller = entry.controller;
        const stats = controller?.stats ? { ...controller.stats } : {};
        const cacheHitRate = stats.input > 0 ? stats.cached / stats.input : undefined;
        return {
          sessionId: sessionID,
          model: modelRef ?? state.lastModelRef ?? null,
          matchedPatterns: matchedPatterns ?? [],
          configSources: Array.isArray(entry.loaded?.sources) ? entry.loaded.sources : [],
          preset: effective.preset ?? controller?.settings?.preset ?? null,
          lambda: controller?.policy?.settings?.lambda ?? controller?.tier?.lambda ?? null,
          blocked: blocked ?? null,
          appendOnly: appendOnly ?? null,
          subAgent: isSubAgent === true,
          enabled: effective.enabled !== false,
          frozen: effective.frozen === true || state.sessionOverrides?.frozen === true,
          effective: { ...effective },
          overrides: { ...(state.sessionOverrides ?? {}) },
          cacheHitRate,
          state,
          controller: {
            settings: controller?.settings ? { ...controller.settings } : {},
            stats,
          },
          stats,
          layers: {
            l1Ingress: {
              enabled: effective.ingressOffload !== false,
              minTokens: effective.ingressMinTokens ?? null,
              excludedTools: Array.isArray(effective.ingressExcludedTools)
                ? effective.ingressExcludedTools
                : [],
            },
            l2LocalCut: {
              enabled: effective.localCut !== false,
              cuts: Object.keys(state.cuts ?? {}).length,
              keepRounds: effective.localCutKeepRounds ?? null,
            },
            l3StageFold: {
              enabled: effective.stageFold !== false,
              folds: Array.isArray(state.folds) ? state.folds.length : 0,
              receipts: Object.keys(state.receipts ?? {}).length,
            },
          },
        };
      }

      // -----------------------------------------------------------------------
      // L1：execute.after 入站归档
      // -----------------------------------------------------------------------
      async function onExecuteAfter(event) {
        let telemetry = baseTelemetry;
        try {
          if (!event || event.status !== "completed") return;
          const sessionID = event.sessionID;
          if (!sessionID) return;

          const entry = claimSessionOwnership(ensureSession(sessionID, null));
          const modelRef =
            normalizeModelRef(entry.state.lastModelRef) ?? (await sessionModelOf(sessionID));
          if (!isEntryAlive(sessionID, entry)) return;
          if (modelRef) entry.state.lastModelRef = modelRef;
          const resolved = resolveEntryEffective(entry, modelRef);
          const effective = resolved.effective;
          telemetry = telemetryOf(effective);
          syncPaths(entry, effective);

          const isSub = await isSubAgent(sessionID);
          if (!isEntryAlive(sessionID, entry)) return;
          if (isSub && effective.allowSubAgents === false) {
            logDebug({ event: "ingress", result: "subagent_skipped", sessionID }, telemetry);
            return;
          }
          if (sessionPaused(entry.state, effective)) {
            logDebug({ event: "ingress", result: "paused", sessionID }, telemetry);
            return;
          }
          if (effective.ingressOffload !== true) return;

          const extracted = extractToolResultText(event.result);
          if (extracted.hasNonText && extracted.text.trim() === "") {
            logEvent(
              { event: "ingress", result: "skipped_media_only", sessionID, tool: event.tool ?? null },
              telemetry,
            );
            return;
          }
          if (!extracted.text) return;

          const modelInfo = await modelCatalog.get(modelRef);
          if (!isEntryAlive(sessionID, entry)) return;
          entry.controller.configure({
            modelRef,
            modelInfo,
            effectiveConfig: effective,
            latestTokens: entry.controller.latest || undefined,
          });
          ensurePinned(entry, effective);

          const toolName =
            typeof event.tool === "string" ? event.tool : event.info?.name ?? "";
          const callId = typeof event.id === "string" ? event.id : event.messageID;
          const isError =
            event.result?.isError === true ||
            event.result?.output?.type === "error-text" ||
            event.result?.error === true;
          const fullOutputPath =
            event.result?.output?.fullOutputPath ??
            event.result?.metadata?.fullOutputPath ??
            event.result?.fullOutputPath;

          const offloaded = offloadToolResult({
            toolName,
            callId,
            text: extracted.text,
            isError,
            input: event.input,
            cwd: ctx.location?.directory,
            sessionId: sessionID,
            shadowPath: entry.shadowPath,
            shadowMaxBytes: shadowMaxBytesOf(effective),
            controller: entry.controller,
            effectiveConfig: effective,
            room: entry.controller.room,
            guarded: () => true,
            fullOutputPath,
            ...telemetry,
          });

          if (!offloaded) {
            logEvent(
              {
                event: "ingress",
                result: "kept_original",
                sessionID,
                tool: toolName,
                callId: callId ?? null,
                originalTokens: estimateTokens(extracted.text),
              },
              telemetry,
            );
            return;
          }

          event.result = replaceExecuteAfterResult(event.result, offloaded.preview);
          if (!isEntryAlive(sessionID, entry)) return;
          persistEntry(entry, effective);
          logEvent(
            {
              event: "ingress",
              result: "offloaded",
              sessionID,
              tool: toolName,
              callId,
              target: offloaded.target,
              originalTokens: offloaded.originalTokens,
              previewTokens: offloaded.previewTokens,
              savedTokens: offloaded.savedTokens,
              reason: offloaded.reason,
            },
            telemetry,
          );
        } catch (error) {
          logError("execute.after hook failed", error, telemetry);
        }
      }

      // -----------------------------------------------------------------------
      // L2/L3：context 请求期投影与通知
      // -----------------------------------------------------------------------
      async function onContext(event) {
        let telemetry = baseTelemetry;
        try {
          if (!event || typeof event !== "object") return;
          const sessionID = event.sessionID;
          if (!sessionID) return;
          if (!Array.isArray(event.messages)) event.messages = [];

          const entry = claimSessionOwnership(ensureSession(sessionID, event.model ?? null));
          const state = entry.state;
          const modelRef =
            normalizeModelRef(event.model) ??
            normalizeModelRef(state.lastModelRef) ??
            (await sessionModelOf(sessionID));
          if (!isEntryAlive(sessionID, entry)) return;
          if (modelRef) state.lastModelRef = modelRef;
          if (modelRef) entry.effectiveModelRef = modelRef;

          const resolved = resolveEntryEffective(entry, modelRef);
          const effective = resolved.effective;
          telemetry = telemetryOf(effective);
          if (effective.enabled === false) {
            logDebug({ event: "context", result: "disabled", sessionID }, telemetry);
            return;
          }
          syncPaths(entry, effective);

          const isSub = await isSubAgent(sessionID);
          if (!isEntryAlive(sessionID, entry)) return;
          if (isSub && effective.allowSubAgents === false) {
            logDebug({ event: "context", result: "subagent_skipped", sessionID }, telemetry);
            return;
          }

          const modelInfo = await modelCatalog.get(modelRef);
          if (!isEntryAlive(sessionID, entry)) return;
          const guardModel = mergeModel(modelRef, modelInfo);
          const paused = sessionPaused(state, effective);
          const appendOnly = appendOnlyReason(
            effective.appendOnlyReasoningGuard,
            guardModel,
            event.messages,
          );
          const controller = entry.controller;

          // 步骤 B：应用已落盘的 L3 folds + receipts + L2 cuts（appendOnly 时跳过原地改写，
          // 保护签名推理重放一致性）。
          let projected = {
            messages: event.messages,
            appliedCuts: 0,
            appliedFolds: 0,
            appliedReceipts: 0,
          };
          if (!appendOnly) {
            projected = applySessionProjectionToMessages(event.messages, state, {
              applyLocalCut: effective.localCut === true,
            });
            event.messages.splice(0, event.messages.length, ...projected.messages);
          }

          const items = toPenroProjectionFromMessages(event.messages);
          const latestTokens = estimateItemsTokens(items);
          controller.configure({
            modelRef,
            modelInfo,
            effectiveConfig: effective,
            latestTokens,
          });

          // 步骤 A：系统提示注入（在 controller.configure 之后执行，确保首轮/切模型即拿到 fidelityContract）
          appendSystemInstructions(event, controller);

          // 步骤 C：L3 Penro 经济折叠邀请
          let noticeDelivered = false;
          if (!paused && effective.stageFold === true && !appendOnly) {
            ensurePinned(entry, effective);
            const currentUserId = lastUserIdOf(event.messages);
            if (currentUserId && currentUserId !== state.lastUserMessageId) {
              controller.onUserTurn();
              state.lastUserMessageId = currentUserId;
            }
            const transientNotice = controller.notice(items);
            if (typeof transientNotice === "string" && transientNotice.trim() !== "") {
              event.messages.push({
                role: "user",
                content: [{ type: "text", text: transientNotice }],
              });
              noticeDelivered = true;
            }
          }
          if (noticeDelivered && controller.grant) {
            entry.noticeSnapshot = {
              grantKey: controller.grant.key,
              grantUser: controller.grant.user,
              lastItemSourceId: items.at(-1)?.sourceId ?? null,
              lastUserSourceId: lastUserSourceIdOfItems(items),
              prefixItems: items,
            };
          } else if (!controller.grant) {
            entry.noticeSnapshot = null;
          }

          persistEntry(entry, effective);
          logEvent(
            {
              event: "context",
              result: "ok",
              sessionID,
              paused,
              appendOnly: appendOnly ?? null,
              noticeDelivered,
              appliedCuts: projected.appliedCuts,
              appliedFolds: projected.appliedFolds,
              appliedReceipts: projected.appliedReceipts,
              messages: event.messages.length,
              latestTokens,
            },
            telemetry,
          );
        } catch (error) {
          logError("context hook failed", error, telemetry);
        }
      }

      // -----------------------------------------------------------------------
      // L2：experimental.idle 本地确定性小切
      // -----------------------------------------------------------------------
      async function onIdle(event) {
        let telemetry = baseTelemetry;
        try {
          const sessionID = event?.sessionID;
          if (!sessionID) return;
          const entry = claimSessionOwnership(ensureSession(sessionID, null));
          const state = entry.state;
          const startCompactionCount = state.compactionCount ?? 0;
          const modelRef =
            normalizeModelRef(state.lastModelRef) ?? (await sessionModelOf(sessionID));
          if (!isEntryAlive(sessionID, entry)) return;
          if (modelRef) state.lastModelRef = modelRef;
          if (modelRef) entry.effectiveModelRef = modelRef;

          const resolved = resolveEntryEffective(entry, modelRef);
          const effective = resolved.effective;
          telemetry = telemetryOf(effective);
          if (effective.enabled === false) {
            logDebug({ event: "local_cut", result: "disabled", sessionID }, telemetry);
            return;
          }
          syncPaths(entry, effective);

          const isSub = await isSubAgent(sessionID);
          if (!isEntryAlive(sessionID, entry)) return;
          if (isSub && effective.allowSubAgents === false) {
            logDebug({ event: "local_cut", result: "subagent_skipped", sessionID }, telemetry);
            return;
          }
          if (sessionPaused(state, effective)) {
            logDebug({ event: "local_cut", result: "paused", sessionID }, telemetry);
            return;
          }
          if (effective.localCut !== true) {
            logEvent(
              {
                event: "local_cut",
                result: "disabled_by_model",
                sessionID,
                modelKey: resolved.modelKey,
                matchedPatterns: resolved.matchedPatterns,
              },
              telemetry,
            );
            return;
          }

          const modelInfo = await modelCatalog.get(modelRef);
          if (!isEntryAlive(sessionID, entry)) return;
          const guardModel = mergeModel(modelRef, modelInfo);
          const history = await readHistory(sessionID);
          if (!isEntryAlive(sessionID, entry)) return;
          if ((state.compactionCount ?? 0) !== startCompactionCount) {
            logDebug(
              {
                event: "local_cut",
                result: "stale_after_native_compaction",
                sessionID,
                startCompactionCount,
                compactionCount: state.compactionCount ?? 0,
              },
              telemetry,
            );
            return;
          }
          const appendOnly = appendOnlyReason(
            effective.appendOnlyReasoningGuard,
            guardModel,
            guardMessagesFromHistory(history),
          );
          if (appendOnly) {
            logEvent(
              { event: "local_cut", result: "append_only", reason: appendOnly, sessionID },
              telemetry,
            );
            return;
          }

          const items = toPenroProjectionFromHistory(history, state, { applyLocalCut: true });
          if (!items.length) return;

          const contextWindow = contextWindowOf(modelInfo);
          const totalTokens = estimateItemsTokens(items);
          const startTokens = resolveStartTokens(contextWindow, effective);
          const pressureTokens = resolvePressureTokens(contextWindow, startTokens, effective);
          const guardUserSpans = resolveGuardUserSpans(effective, {
            totalTokens,
            contextWindow,
            startTokens,
          });
          const settings = cutSettings(effective);
          const excluded = new Set(
            Array.isArray(state.excludedTargets) ? state.excludedTargets : [],
          );
          const candidates = selectCuts(items, {
            config: effective,
            totalTokens,
            contextWindow,
            startTokens,
            guardUserSpans,
            settings,
            excluded,
          });
          if (!candidates.length) {
            logEvent(
              {
                event: "local_cut",
                result: "no_candidates",
                sessionID,
                totalTokens,
                startTokens,
                pressureTokens,
                guardUserSpans,
              },
              telemetry,
            );
            return;
          }

          const maxRewriteRatio =
            totalTokens < pressureTokens ? resolveMaxRewriteRatio(effective) : 0;
          const requireBackup = effective.localCutRequireBackup !== false;
          const recallEnabled = true;

          let planned = candidates;
          if (maxRewriteRatio > 0 && requireBackup) {
            planned = candidates
              .map((cut) =>
                renderCut(
                  cut,
                  shadowTarget(sessionID, cut.toolCallId, entry.shadowPath).path,
                  { recallEnabled },
                ),
              )
              .filter(Boolean);
          }
          if (!planned.length) return;
          if (maxRewriteRatio > 0) {
            const quote = batchCost(items, planned, maxRewriteRatio);
            if (quote.reason === "cache_rewrite") {
              logEvent(
                {
                  event: "local_cut",
                  result: "deferred_cache_rewrite",
                  sessionID,
                  netSaved: quote.netSaved,
                  rewriteTokens: Number.isFinite(quote.rewriteTokens)
                    ? quote.rewriteTokens
                    : null,
                  maxRewriteRatio,
                },
                telemetry,
              );
              return;
            }
          }

          entry.controller.configure({
            modelRef,
            modelInfo,
            effectiveConfig: effective,
            latestTokens: totalTokens,
          });
          ensurePinned(entry, effective);

          const gated = applyShadowGate(
            planned,
            (cut) =>
              rememberOriginal(
                {
                  targetId: cut.toolCallId,
                  toolCallId: cut.toolCallId,
                  toolName: cut.toolName,
                  text: cut.text,
                  ...(typeof cut.fullOutputPath === "string" && cut.fullOutputPath
                    ? { fullOutputPath: cut.fullOutputPath }
                    : {}),
                },
                sessionID,
                entry.shadowPath,
                {
                  deferPrune: true,
                  shadowMaxBytes: shadowMaxBytesOf(effective),
                  ...telemetry,
                },
              ),
            requireBackup,
          );
          const accepted = gated.flatMap((cut) => {
            const finished = renderCut(cut, cut.backup?.path, { recallEnabled });
            return finished ? [{ ...finished, backup: cut.backup }] : [];
          });
          if (!accepted.length) {
            logEvent(
              { event: "local_cut", result: "no_accepted", sessionID, candidates: candidates.length },
              telemetry,
            );
            return;
          }

          if (maxRewriteRatio > 0) {
            const cost = batchCost(items, accepted, maxRewriteRatio);
            if (cost.reason === "cache_rewrite") {
              logEvent(
                {
                  event: "local_cut",
                  result: "deferred_cache_rewrite",
                  sessionID,
                  netSaved: cost.netSaved,
                  rewriteTokens: Number.isFinite(cost.rewriteTokens) ? cost.rewriteTokens : null,
                  maxRewriteRatio,
                },
                telemetry,
              );
              return;
            }
          }

          const createdAt = new Date().toISOString();
          let saved = 0;
          for (const cut of accepted) {
            state.cuts[cut.toolCallId] = {
              toolCallId: cut.toolCallId,
              targetId: cut.targetId,
              toolName: cut.toolName,
              cardText: cut.cardText,
              cardTokens: cut.cardTokens,
              tokens: cut.tokens,
              backupStatus: cut.backup?.status ?? null,
              backupPath: cut.backup?.path ?? null,
              createdAt,
            };
            saved += Math.max(0, cut.tokens - cut.cardTokens);
          }

          const cutRecords = accepted.map((cut) => ({
            targetId: cut.targetId,
            tokens: cut.tokens,
            cardTokens: cut.cardTokens,
          }));
          entry.controller.onLocalPrune(cutRecords, items);

          if (!isEntryAlive(sessionID, entry)) return;
          if ((state.compactionCount ?? 0) !== startCompactionCount) {
            logDebug(
              {
                event: "local_cut",
                result: "stale_after_native_compaction",
                sessionID,
                startCompactionCount,
                compactionCount: state.compactionCount ?? 0,
              },
              telemetry,
            );
            return;
          }
          persistEntry(entry, effective);
          pruneShadow(entry.shadowPath, sessionID, undefined, {
            shadowMaxBytes: shadowMaxBytesOf(effective),
            ...telemetry,
          });
          logEvent(
            {
              event: "local_cut",
              result: "applied",
              sessionID,
              cuts: accepted.map((cut) => ({
                toolCallId: cut.toolCallId,
                toolName: cut.toolName,
                originalTokens: cut.tokens,
                cardTokens: cut.cardTokens,
                backup: cut.backup?.status ?? null,
              })),
              saved,
              totalTokens,
              startTokens,
              pressureTokens,
              guardUserSpans,
              maxRewriteRatio,
            },
            telemetry,
          );
        } catch (error) {
          logError("experimental.idle hook failed", error, telemetry);
        }
      }

      // -----------------------------------------------------------------------
      // 事件流：step 用量、原生压缩、会话删除
      // -----------------------------------------------------------------------
      async function handleStepEnded(sessionID, data) {
        if (!(await sessionBelongsToInstance(sessionID))) return;
        const assistantMessageID =
          data.assistantMessageID ?? data.assistantMessageId ?? data.messageID ?? null;
        const poolStepKey =
          typeof assistantMessageID === "string" && assistantMessageID
            ? `${sessionID}:${assistantMessageID}`
            : null;
        if (poolStepKey) {
          if (pool.seenStepIds.has(poolStepKey)) return;
          rememberBounded(pool.seenStepIds, poolStepKey, MAX_SEEN_STEPS * 4);
        }

        let telemetry = baseTelemetry;
        const entry = ensureSession(sessionID, data.model ?? null);
        if (!entry.ownerInstanceId || !pool.liveInstances.has(entry.ownerInstanceId)) {
          claimSessionOwnership(entry);
        }
        const state = entry.state;

        if (typeof assistantMessageID === "string" && assistantMessageID) {
          if (!Array.isArray(state.seenStepIds)) state.seenStepIds = [];
          if (state.seenStepIds.includes(assistantMessageID)) return;
          state.seenStepIds.push(assistantMessageID);
          if (state.seenStepIds.length > MAX_SEEN_STEPS) {
            state.seenStepIds.splice(0, state.seenStepIds.length - MAX_SEEN_STEPS);
          }
        }

        const modelRef =
          normalizeModelRef(data.model) ??
          normalizeModelRef(state.lastModelRef) ??
          (await sessionModelOf(sessionID));
        if (!isEntryAlive(sessionID, entry)) return;
        if (modelRef) state.lastModelRef = modelRef;
        if (modelRef) entry.effectiveModelRef = modelRef;

        const resolved = resolveEntryEffective(entry, modelRef);
        const effective = resolved.effective;
        telemetry = telemetryOf(effective);
        if (effective.enabled === false) {
          logDebug({ event: "usage", result: "disabled", sessionID, stepId: assistantMessageID }, telemetry);
          return;
        }
        syncPaths(entry, effective);

        const isSub = await isSubAgent(sessionID);
        if (!isEntryAlive(sessionID, entry)) return;
        if (isSub && effective.allowSubAgents === false) {
          logDebug({ event: "usage", result: "subagent_skipped", sessionID }, telemetry);
          return;
        }

        const tokens = isPlainObject(data.tokens) ? data.tokens : null;
        if (!tokens) {
          logEvent(
            { event: "usage", result: "missing_tokens", sessionID, stepId: assistantMessageID },
            telemetry,
          );
          return;
        }

        const input = numberOrZero(tokens.input);
        const outputRaw = numberOrZero(tokens.output);
        const reasoning = numberOrZero(tokens.reasoning);
        const cacheRead = numberOrZero(tokens.cache?.read ?? tokens.cacheRead);
        const cacheWrite = numberOrZero(tokens.cache?.write ?? tokens.cacheWrite);
        const totalInput = input + cacheRead + cacheWrite;
        const output = outputRaw + reasoning;

        // 中断/失败且无任何输入的步不覆盖 latest，也不写入用量统计。
        if (["aborted", "error"].includes(data.finish) && totalInput === 0) {
          logDebug(
            {
              event: "usage",
              result: "skipped_empty_error_step",
              sessionID,
              stepId: assistantMessageID,
              finish: data.finish,
            },
            telemetry,
          );
          return;
        }

        const modelInfo = await modelCatalog.get(modelRef);
        if (!isEntryAlive(sessionID, entry)) return;
        entry.controller.configure({
          modelRef,
          modelInfo,
          effectiveConfig: effective,
          latestTokens: entry.controller.latest || undefined,
        });

        let estimatedCost = 0;
        const hostCost = Number(data.cost ?? 0);
        if (Number.isFinite(hostCost) && hostCost > 0) {
          estimatedCost = hostCost;
        } else {
          const costSpec = hostCostOf(modelInfo);
          if (costSpec) {
            try {
              estimatedCost = estimateRequestCost(
                {
                  input,
                  output: outputRaw,
                  reasoning,
                  cache: { read: cacheRead, write: cacheWrite },
                },
                costSpec,
              );
            } catch (error) {
              logError("estimateRequestCost 失败", error, telemetry);
            }
          }
        }

        state.lastUsage = {
          input,
          output: outputRaw,
          reasoning,
          cached: cacheRead,
          cacheWrite,
          totalInput,
          totalOutput: output,
          estimatedCost,
          modelRef,
          stepId: assistantMessageID,
        };

        try {
          entry.controller.observeStepUsage({
            input: totalInput,
            output,
            cached: cacheRead,
            estimatedCost,
          });
        } catch (error) {
          logError("observeStepUsage 失败", error, telemetry);
        }

        persistEntry(entry, effective);
        logEvent(
          {
            event: "usage",
            result: "recorded",
            sessionID,
            stepId: assistantMessageID,
            totalInput,
            output,
            cached: cacheRead,
            estimatedCost,
            hostCost: Number.isFinite(hostCost) ? hostCost : null,
          },
          telemetry,
        );
      }

      async function handleCompactionEnded(sessionID, data, event) {
        if (!(await sessionBelongsToInstance(sessionID))) return;
        const compactionKey =
          event?.id ??
          event?.durable?.seq ??
          data?.messageID ??
          data?.messageId ??
          data?.id ??
          null;
        const dedupKey = compactionKey !== null ? `${sessionID}:${compactionKey}` : null;
        if (dedupKey && pool.seenCompactions.has(dedupKey)) return;
        if (dedupKey) rememberBounded(pool.seenCompactions, dedupKey);

        let telemetry = baseTelemetry;
        const entry = ensureSession(sessionID, data.model ?? null);
        if (!entry.ownerInstanceId || !pool.liveInstances.has(entry.ownerInstanceId)) {
          claimSessionOwnership(entry);
        }
        const state = entry.state;
        const modelRef =
          normalizeModelRef(data.model) ??
          normalizeModelRef(state.lastModelRef) ??
          (await sessionModelOf(sessionID));
        if (!isEntryAlive(sessionID, entry)) return;
        if (modelRef) state.lastModelRef = modelRef;

        const resolved = resolveEntryEffective(entry, modelRef);
        const effective = resolved.effective;
        telemetry = telemetryOf(effective);
        if (effective.enabled === false) {
          logDebug({ event: "native_compaction", result: "disabled", sessionID }, telemetry);
          return;
        }
        syncPaths(entry, effective);

        state.compactionCount =
          (Number.isSafeInteger(state.compactionCount) && state.compactionCount >= 0
            ? state.compactionCount
            : 0) + 1;
        entry.controller.onNativeCompacted();
        entry.noticeSnapshot = null;
        // 宿主原生压缩截断了历史，旧 cut/fold/receipt 的目标来源已失效。
        state.cuts = {};
        state.folds = [];
        state.receipts = {};
        state.lastUserMessageId = null;

        persistEntry(entry, effective);
        logEvent(
          {
            event: "native_compaction",
            result: "recorded",
            sessionID,
            compactionCount: state.compactionCount,
            reason: data.reason ?? null,
          },
          telemetry,
        );
      }

      async function handleSessionDeleted(sessionID) {
        if (!shouldHandleEventForSession(sessionID)) return;
        if (!sessions.has(sessionID) && pool.deletedSessions.has(sessionID)) return;
        rememberBounded(pool.deletedSessions, sessionID);
        let telemetry = baseTelemetry;
        const entry = sessions.get(sessionID);
        try {
          let stateDir = entry?.stateDir;
          if (entry?.pinRelease) {
            try {
              entry.pinRelease();
            } catch (error) {
              logError("释放 session pin 失败", error, telemetryOf(entry?.effective));
            }
            entry.pinRelease = undefined;
          }
          pins.delete(sessionID);
          sessions.delete(sessionID);
          subagentCache.delete(sessionID);
          pool.locationCache.delete(sessionID);

          if (!stateDir) {
            const loaded = configLoader.get();
            const resolved = resolveModelConfig(loaded.config, "", {}, runtimeContext);
            stateDir = resolved.effective.stateDir;
            telemetry = telemetryOf(resolved.effective);
          } else if (entry?.effective) {
            telemetry = telemetryOf(entry.effective);
          }
          const removed = deleteSessionState(sessionID, stateDir, {
            ctx,
            env,
            stateDir,
          });
          logEvent(
            { event: "session_deleted", result: removed ? "removed" : "absent", sessionID },
            telemetry,
          );
        } catch (error) {
          logError("session.deleted 清理失败", error, telemetry);
        }
      }

      async function handleEvent(event) {
        const type = typeof event?.type === "string" ? event.type : "";
        const data = isPlainObject(event?.data) ? event.data : event;
        const sessionID =
          typeof data?.sessionID === "string" && data.sessionID
            ? data.sessionID
            : typeof event?.durable?.aggregateID === "string"
              ? event.durable.aggregateID
              : null;
        if (!sessionID) return;
        if (type === "session.step.ended") return handleStepEnded(sessionID, data);
        if (type === "session.compaction.ended") return handleCompactionEnded(sessionID, data, event);
        if (type === "session.deleted") return handleSessionDeleted(sessionID);
      }

      const eventAbort = new AbortController();
      let eventLoop = null;
      if (typeof ctx.event?.subscribe === "function") {
        eventLoop = (async () => {
          try {
            for await (const event of ctx.event.subscribe({ signal: eventAbort.signal })) {
              try {
                await handleEvent(event);
              } catch (error) {
                logError("事件处理失败", error, baseTelemetry);
              }
            }
          } catch (error) {
            if (eventAbort.signal.aborted) return;
            logError("事件流订阅终止", error, baseTelemetry);
          }
        })();
      } else {
        logEvent({ event: "event_stream", result: "unavailable" }, baseTelemetry);
      }

      // -----------------------------------------------------------------------
      // live_compact_context 工具 access
      // -----------------------------------------------------------------------
      async function access(toolCtx, action) {
        const sessionID = toolCtx?.sessionID;
        if (!sessionID) throw new Error("live_compact_context requires toolCtx.sessionID");

        const entry = claimSessionOwnership(ensureSession(sessionID, null));
        const state = entry.state;
        const modelRef = await currentModelRef(entry);
        if (!isEntryAlive(sessionID, entry)) throw new Error("会话已删除或已被替换");
        if (modelRef) state.lastModelRef = modelRef;
        if (modelRef) entry.effectiveModelRef = modelRef;

        const resolved = resolveEntryEffective(entry, modelRef);
        const effective = resolved.effective;
        const telemetry = telemetryOf(effective);
        syncPaths(entry, effective);

        const modelInfo = await modelCatalog.get(modelRef);
        if (!isEntryAlive(sessionID, entry)) throw new Error("会话已删除或已被替换");
        entry.controller.configure({
          modelRef,
          modelInfo,
          effectiveConfig: effective,
          latestTokens: entry.controller.latest || undefined,
        });

        const isSub = await isSubAgent(sessionID);
        const history = await readHistory(sessionID);
        if (!isEntryAlive(sessionID, entry)) throw new Error("会话已删除或已被替换");
        const guardModel = mergeModel(modelRef, modelInfo);
        const appendOnly = appendOnlyReason(
          effective.appendOnlyReasoningGuard,
          guardModel,
          guardMessagesFromHistory(history),
        );
        let items = toPenroProjectionFromHistory(history, state, {
          applyLocalCut: effective.localCut === true && !appendOnly,
        });
        const write = action === "fold" || action === "replace";

        // 方案 A：若 context 阶段发放 grant 时缓存了权威投影前缀，且本轮 fold 前的
        // 尾部锚点（前一条消息 ID 与最新用户轮 ID）完全未变化，但 history 重建前缀因宿主
        // 内部过滤差异（或上游插件改写）与 grant.key 不一致，则复用当次 context 的权威前缀
        // 拼接当前 fold 调用条目，并显式记录 fold_prefix_reconciled 供审计。
        const snap = entry.noticeSnapshot;
        const activeGrant = entry.controller.grant;
        if (
          write &&
          activeGrant &&
          snap &&
          snap.grantKey === activeGrant.key &&
          Array.isArray(snap.prefixItems) &&
          items.length >= 2
        ) {
          const historyPrefix = items.slice(0, -1);
          const currentFoldItem = items[items.length - 1];
          const historyPrefixKey = prefixKey(groupsOf(historyPrefix));
          if (historyPrefixKey !== activeGrant.key) {
            const callId = toolCtx?.id ?? toolCtx?.callID ?? toolCtx?.toolCallId ?? null;
            const tailMatches =
              itemContainsToolCall(currentFoldItem, callId) &&
              (historyPrefix[historyPrefix.length - 1]?.sourceId ?? null) ===
                snap.lastItemSourceId &&
              lastUserSourceIdOfItems(historyPrefix) === snap.lastUserSourceId;
            if (tailMatches) {
              items = [
                ...snap.prefixItems,
                { ...currentFoldItem, index: snap.prefixItems.length },
              ];
              logEvent(
                {
                  event: "fold_prefix_reconciled",
                  sessionID,
                  historyPrefixCount: historyPrefix.length,
                  contextPrefixCount: snap.prefixItems.length,
                  tailSourceId: snap.lastItemSourceId,
                },
                telemetry,
              );
            }
          }
        }

        const paused = sessionPaused(state, effective);
        const blocked = blockedReasonFor({
          state,
          effective,
          paused,
          isSubAgent: isSub,
          appendOnly: write ? appendOnly : paused ? undefined : appendOnly,
        });
        if (write && !blocked) ensurePinned(entry, effective);

        logDebug(
          { event: "context_tool", action, sessionID, blocked: Boolean(blocked), items: items.length },
          telemetry,
        );

        return {
          sessionId: sessionID,
          state,
          controller: entry.controller,
          items,
          effectiveConfig: effective,
          shadowPath: entry.shadowPath,
          shadowMaxBytes: shadowMaxBytesOf(effective),
          blocked,
          groupsOf,
          saveState: async () => {
            if (!entry.controller.grant) entry.noticeSnapshot = null;
            persistEntry(entry, effective);
          },
          buildStatusReport: async () =>
            makeStatusReport({
              sessionID,
              entry,
              effective,
              matchedPatterns: resolved.matchedPatterns,
              modelRef,
              blocked,
              isSubAgent: isSub,
              appendOnly,
            }),
        };
      }

      // -----------------------------------------------------------------------
      // 命令处理器
      // -----------------------------------------------------------------------
      const feedbackShapes = [];
      let preferredShapeIndex = 0;
      async function sendFeedback(sessionID, text) {
        const synthetic = ctx.session?.synthetic;
        if (typeof synthetic !== "function") {
          const error = new Error("ctx.session.synthetic 不可用，无法输出 /live-compact 反馈");
          logEvent(
            { event: "command_feedback_unavailable", sessionID, error: error.message },
            baseTelemetry,
          );
          process.stderr.write(`[opencode-live-compact] ${error.message}\n`);
          throw error;
        }
        if (feedbackShapes.length === 0) {
          feedbackShapes.push(
            (sid, body) => synthetic.call(ctx.session, { sessionID: sid, text: body }),
            (sid, body) => synthetic.call(ctx.session, { sessionID: sid, content: body }),
            (sid, body) =>
              synthetic.call(ctx.session, { sessionID: sid, parts: [{ type: "text", text: body }] }),
          );
        }
        let lastError;
        const shapeCount = feedbackShapes.length;
        for (let attempt = 0; attempt < shapeCount; attempt += 1) {
          const index = (preferredShapeIndex + attempt) % shapeCount;
          try {
            const result = await feedbackShapes[index](sessionID, text);
            preferredShapeIndex = index;
            return result;
          } catch (error) {
            lastError = error;
            logEvent(
              {
                event: "command_feedback_attempt_failed",
                sessionID,
                attempt: index + 1,
                error: error?.message ?? String(error),
              },
              baseTelemetry,
            );
          }
        }
        logEvent(
          {
            event: "command_feedback_failed",
            sessionID,
            error: lastError?.message ?? String(lastError),
          },
          baseTelemetry,
        );
        process.stderr.write(
          `[opencode-live-compact] /live-compact 反馈发送失败: ${lastError?.message ?? String(lastError)}\n`,
        );
        throw lastError;
      }

      function syncControllerWithEffective(entry, effective, telemetry) {
        const controller = entry.controller;
        const preset = effective.preset;
        entry.noticeSnapshot = null;
        try {
          if (preset && controller.settings?.preset !== preset) {
            controller.setPreset(preset);
          }
        } catch (error) {
          logError("同步 controller preset 失败", error, telemetry);
        }
        controller.invalidate();
        if (effective.frozen === true || effective.enabled === false) {
          controller.invalidateProjection();
        }
      }

      async function commandGetSession(sessionID) {
        const entry = ensureSession(sessionID, null);
        const modelRef = await currentModelRef(entry);
        const resolved = resolveEntryEffective(entry, modelRef);
        syncPaths(entry, resolved.effective);
        return { overrides: { ...(entry.state.sessionOverrides ?? {}) } };
      }

      async function setSessionOverrides(sessionID, overrides) {
        const entry = claimSessionOwnership(ensureSession(sessionID, null));
        const next = isPlainObject(overrides) ? { ...overrides } : {};
        entry.state.sessionOverrides = next;
        const modelRef = await currentModelRef(entry);
        const resolved = resolveEntryEffective(entry, modelRef);
        syncPaths(entry, resolved.effective);
        syncControllerWithEffective(entry, resolved.effective, telemetryOf(resolved.effective));
        persistEntry(entry, resolved.effective);
      }

      async function clearOverrides(sessionID) {
        await setSessionOverrides(sessionID, {});
      }

      async function commandStatusReport(sessionID) {
        const entry = ensureSession(sessionID, null);
        const modelRef = await currentModelRef(entry);
        if (modelRef) entry.state.lastModelRef = modelRef;
        const resolved = resolveEntryEffective(entry, modelRef);
        const effective = resolved.effective;
        const telemetry = telemetryOf(effective);
        syncPaths(entry, effective);
        const modelInfo = await modelCatalog.get(modelRef);
        entry.controller.configure({
          modelRef,
          modelInfo,
          effectiveConfig: effective,
          latestTokens: entry.controller.latest || undefined,
        });
        const isSub = await isSubAgent(sessionID);
        const paused = sessionPaused(entry.state, effective);
        const history = await readHistory(sessionID);
        const appendOnly = appendOnlyReason(
          effective.appendOnlyReasoningGuard,
          mergeModel(modelRef, modelInfo),
          guardMessagesFromHistory(history),
        );
        const blocked = blockedReasonFor({
          state: entry.state,
          effective,
          paused,
          isSubAgent: isSub,
          appendOnly,
        });
        logDebug({ event: "command", action: "status", sessionID }, telemetry);
        return makeStatusReport({
          sessionID,
          entry,
          effective,
          matchedPatterns: resolved.matchedPatterns,
          modelRef,
          blocked,
          isSubAgent: isSub,
          appendOnly,
        });
      }

      // -----------------------------------------------------------------------
      // 注册工具、命令与钩子
      // -----------------------------------------------------------------------
      if (typeof ctx.tool?.transform === "function") {
        try {
          const contextTool = createLiveCompactContextTool(access, { groupsOf });
          const registration = await ctx.tool.transform((editor) => {
            editor.add(contextTool);
          });
          if (registration) registrations.push(registration);
          if (typeof ctx.tool.reload === "function") {
            try {
              await ctx.tool.reload();
            } catch (error) {
              logEvent(
                { event: "tool_reload", result: "failed", error: error?.message ?? String(error) },
                baseTelemetry,
              );
              process.stderr.write(
                `[opencode-live-compact] ctx.tool.reload() 失败: ${error?.message ?? String(error)}\n`,
              );
            }
          }
        } catch (error) {
          logError("注册 live_compact_context 工具失败", error, baseTelemetry);
        }
      } else {
        logEvent({ event: "tool_transform", result: "unavailable" }, baseTelemetry);
      }

      if (typeof ctx.command?.transform === "function") {
        try {
          const command = createLiveCompactCommand({
            sendFeedback,
            getSession: commandGetSession,
            setSessionOverrides,
            clearOverrides,
            getStatusReport: commandStatusReport,
          });
          const registration = await ctx.command.transform((editor) => {
            if (typeof editor.add === "function") editor.add(command);
            else if (typeof editor.register === "function") editor.register(command);
            else throw new Error("ctx.command.transform editor 缺少 add/register 方法");
          });
          if (registration) registrations.push(registration);
        } catch (error) {
          logError("注册 /live-compact 命令失败", error, baseTelemetry);
        }
      } else {
        logEvent({ event: "command_transform", result: "unavailable" }, baseTelemetry);
      }

      if (typeof ctx.tool?.hook === "function") {
        try {
          const registration = await ctx.tool.hook("execute.after", onExecuteAfter);
          if (registration) registrations.push(registration);
        } catch (error) {
          logError("注册 execute.after 钩子失败", error, baseTelemetry);
        }
      } else {
        logEvent({ event: "tool_hook", result: "unavailable", hook: "execute.after" }, baseTelemetry);
      }

      if (typeof ctx.session?.hook === "function") {
        try {
          const registration = await ctx.session.hook("context", onContext);
          if (registration) registrations.push(registration);
        } catch (error) {
          logError("注册 context 钩子失败", error, baseTelemetry);
        }
        try {
          const registration = await ctx.session.hook("experimental.idle", onIdle);
          if (registration) registrations.push(registration);
        } catch (error) {
          logEvent(
            {
              event: "session_hook",
              result: "unavailable",
              hook: "experimental.idle",
              warning: "宿主不支持 experimental.idle，已跳过 L2 空闲钩子注册",
              error: error?.message ?? String(error),
            },
            baseTelemetry,
          );
          process.stderr.write(
            `[opencode-live-compact] experimental.idle 钩子不可用（已跳过）: ${error?.message ?? String(error)}\n`,
          );
        }
      } else {
        logEvent({ event: "session_hook", result: "unavailable", hook: "context" }, baseTelemetry);
      }

      // -----------------------------------------------------------------------
      // 清理
      // -----------------------------------------------------------------------
      return async () => {
        eventAbort.abort();
        if (eventLoop) {
          await Promise.race([
            eventLoop.catch(() => {}),
            new Promise((resolve) => {
              const timer = setTimeout(resolve, EVENT_LOOP_SHUTDOWN_MS);
              timer.unref?.();
            }),
          ]);
        }
        for (const registration of registrations) {
          try {
            if (typeof registration?.dispose === "function") await registration.dispose();
          } catch (error) {
            logError("cleanup 释放注册句柄失败", error, baseTelemetry);
          }
        }
        registrations.length = 0;

        pool.liveInstances.delete(instanceId);
        pool.refCount = Math.max(0, pool.refCount - 1);
        if (pool.refCount === 0) {
          for (const [sessionID, { release }] of [...pins.entries()]) {
            try {
              if (typeof release === "function") release();
            } catch (error) {
              logError("cleanup 释放 pin 失败", error, baseTelemetry);
            }
            pins.delete(sessionID);
          }
          for (const entry of sessions.values()) {
            entry.pinRelease = undefined;
          }
          sessions.clear();
          subagentCache.clear();
          pool.locationCache.clear();
          pool.seenStepIds.clear();
          pool.seenCompactions.clear();
          pool.deletedSessions.clear();
          sharedRuntime.pools.delete(pool.key);
        }
        logEvent({ event: "plugin_cleanup", result: "done" }, baseTelemetry);
      };
    },
  };
}

export default createLiveCompactPlugin();
