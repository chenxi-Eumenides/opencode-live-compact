// Adapted from the Penro Loop integration in DSH Live Compact.
// Apache-2.0 portions by Xiangjin Xie. See NOTICE and LICENSE.
// 适配 OpenCode V2：去掉 pi-compaction 依赖，补齐跨进程序列化/恢复与立即 commitFoldNow。
import { basename } from "node:path";
import { failedCalls, readTargets } from "./penro-read-targets.js";
import { DEFAULT_ACTIVE_WORK_HYSTERESIS, resolvePreset } from "./penro-presets.js";
import { verifyFold } from "./shadow.js";
import {
  POLICY_PRIORS,
  PolicyController,
  inventoryContext,
  resolveModelConservatism,
  resolvePriceRates,
  resolvePricingCliff,
} from "./penro-policy.js";
import { normalizeHostCost } from "./penro-rates.js";
import {
  archivePlans,
  groupsOf,
  makeGrant,
  planFold,
  planUrgentWork,
  prefixKey,
  soloCall,
} from "./penro-fold.js";
import { estimateTokens, textOf } from "./plan.js";

export const PAUSED =
  "Stage fold paused after repeated rejections. Do not retry fold. Continue the task normally.";
const URGENT_GAP = 4;
const POST_FOLD_GAP = 8;
const MIN_URGENT_RELIEF = 256;

const EMPTY_STATS = Object.freeze({
  peak: 0,
  saved: 0,
  input: 0,
  cached: 0,
  cuts: 0,
  folds: 0,
  native: 0,
  offloads: 0,
  miss: 0,
  reread: 0,
  estimatedCost: 0,
});

const isPlainObject = (value) =>
  value !== null && typeof value === "object" && !Array.isArray(value);

/**
 * 预留 token：auto 时取 min(16384, floor(contextWindow / 2))；显式非负整数原样使用。
 */
export function computeReserveTokens(contextWindow, configReserve = "auto") {
  const window =
    Number.isFinite(contextWindow) && contextWindow > 0 ? Math.floor(contextWindow) : 200000;
  if (Number.isSafeInteger(configReserve) && configReserve >= 0) return configReserve;
  return Math.min(16384, Math.floor(window / 2));
}

/**
 * 剩余可压缩空间（room）。缺少有效窗口/预留/最新用量时返回 0。
 */
export function computeCompactionRoom(contextWindow, reserve, latestTokens) {
  if (!Number.isFinite(contextWindow) || contextWindow <= 0) return 0;
  if (!Number.isFinite(reserve) || reserve < 0) return 0;
  if (!Number.isSafeInteger(latestTokens) || latestTokens < 0) return 0;
  return Math.max(0, Math.floor(contextWindow) - Math.floor(reserve) - latestTokens);
}

function hostCostOf(modelInfo) {
  const raw = modelInfo?.cost;
  const direct = normalizeHostCost(raw);
  if (direct) return direct;
  if (Array.isArray(raw)) {
    for (const item of raw) {
      const cost = normalizeHostCost(item);
      if (cost) return cost;
    }
  }
  return undefined;
}

function contextWindowOf(modelInfo) {
  const values = [modelInfo?.limit?.input, modelInfo?.limit?.context]
    .map(Number)
    .filter((value) => Number.isFinite(value) && value > 0);
  if (values.length) return Math.min(...values);
  const fallback = Number(modelInfo?.contextWindow);
  return Number.isFinite(fallback) && fallback > 0 ? fallback : 200000;
}

const TOOL_CALL_TYPES = new Set(["toolCall", "tool_call", "tool-call"]);
const callArgs = (call) => call?.arguments ?? call?.input ?? {};

function toolCallsOf(message) {
  if (!Array.isArray(message?.content)) return [];
  return message.content.filter((block) => block && TOOL_CALL_TYPES.has(block.type));
}

// Capture only immutable identifiers and restrictions. The live grant is
// revoked at turn_end, before any pending projection edits are applied.
function followUpScope({ user, revisionOnly, bypass, spans, blocks }) {
  return { user, revisionOnly, bypass, spans: new Map(spans ?? []), blocks: new Map(blocks ?? []) };
}

// ---------------------------------------------------------------------------
// 快照序列化辅助（Map / Set / PolicyController）
// ---------------------------------------------------------------------------

function entriesOf(value) {
  if (value instanceof Map) return [...value.entries()];
  if (Array.isArray(value)) return value;
  return [];
}

function serializeScope(scope) {
  if (!scope) return null;
  return {
    user: scope.user,
    revisionOnly: scope.revisionOnly === true,
    bypass: scope.bypass === true,
    spans: entriesOf(scope.spans),
    blocks: entriesOf(scope.blocks),
  };
}

function restoreScope(scope) {
  if (!isPlainObject(scope)) return undefined;
  return {
    user: scope.user,
    revisionOnly: scope.revisionOnly === true,
    bypass: scope.bypass === true,
    spans: new Map(Array.isArray(scope.spans) ? scope.spans : []),
    blocks: new Map(Array.isArray(scope.blocks) ? scope.blocks : []),
  };
}

function serializeGrant(grant) {
  if (!grant) return null;
  return {
    ...grant,
    spans: entriesOf(grant.spans),
    blocks: entriesOf(grant.blocks),
    aliases: entriesOf(grant.aliases),
    displayIds: entriesOf(grant.displayIds),
    decision: grant.decision ?? undefined,
  };
}

function restoreGrant(grant) {
  if (!isPlainObject(grant)) return undefined;
  return {
    ...grant,
    spans: new Map(Array.isArray(grant.spans) ? grant.spans : []),
    blocks: new Map(Array.isArray(grant.blocks) ? grant.blocks : []),
    aliases: new Map(Array.isArray(grant.aliases) ? grant.aliases : []),
    displayIds: new Map(Array.isArray(grant.displayIds) ? grant.displayIds : []),
  };
}

const POLICY_NUMBER_FIELDS = ["rentDone", "rentActive", "rentSummary", "rentMixed"];
const EST_NUMBER_FIELDS = [
  "tau",
  "baseTau",
  "offloadAlpha",
  "offloadBeta",
  "ewmaCompactOut",
  "ewmaSummaryRatio",
  "ewmaFoldRatio",
  "stageCalls",
  "doneCompactions",
  "archiveMisses",
  "mixedRatio",
  "carrySteps",
  "intervalSteps",
  "offloadDiscounts",
];
const EST_BOOL_FIELDS = ["paper", "experimental", "missedThisTurn"];

function serializePolicy(policy) {
  if (!policy) return null;
  const cfg = { ...(policy.cfg ?? {}) };
  delete cfg.planUrgentWork;
  const est = {};
  if (policy.est) {
    for (const key of [...EST_NUMBER_FIELDS, ...EST_BOOL_FIELDS, "prevLatest"]) {
      if (policy.est[key] !== undefined) est[key] = policy.est[key];
    }
    if (Array.isArray(policy.est.deltas)) est.deltas = [...policy.est.deltas];
  }
  const snapshot = {
    cfg,
    settings: {
      preset: policy.settings?.preset,
      lambda: policy.settings?.lambda,
      activeWorkHysteresis: policy.settings?.activeWorkHysteresis,
    },
    est,
    justCompacted: policy.justCompacted === true,
    activeSplitUnlocked: policy.activeSplitUnlocked === true,
    foldAuthorized: policy.foldAuthorized === true,
    foldOnlyLatch: policy.foldOnlyLatch === true,
  };
  for (const key of POLICY_NUMBER_FIELDS) {
    if (Number.isFinite(policy[key])) snapshot[key] = policy[key];
  }
  if (Number.isFinite(policy.lastUrgentHeadroom)) snapshot.lastUrgentHeadroom = policy.lastUrgentHeadroom;
  if (Number.isFinite(policy.lastCliffHeadroom)) snapshot.lastCliffHeadroom = policy.lastCliffHeadroom;
  if (Number.isInteger(policy.emergencyTailCount)) snapshot.emergencyTailCount = policy.emergencyTailCount;
  return snapshot;
}

function restorePolicy(snapshotPolicy, log) {
  if (!isPlainObject(snapshotPolicy) || !isPlainObject(snapshotPolicy.cfg)) return undefined;
  try {
    const cfg = { ...snapshotPolicy.cfg };
    delete cfg.planUrgentWork;
    cfg.rates = Array.isArray(cfg.rates) ? [...cfg.rates] : [10, 1, 50];
    if (cfg.preset === undefined) cfg.preset = snapshotPolicy.settings?.preset ?? "latest";
    cfg.planUrgentWork = planUrgentWork;
    const policy = new PolicyController(cfg);
    if (isPlainObject(snapshotPolicy.settings)) {
      const settings = snapshotPolicy.settings;
      policy.settings = {
        preset: policy.settings.preset,
        lambda: Number.isFinite(settings.lambda) ? settings.lambda : policy.settings.lambda,
        activeWorkHysteresis: Number.isFinite(settings.activeWorkHysteresis)
          ? settings.activeWorkHysteresis
          : policy.settings.activeWorkHysteresis,
        rentCost: undefined,
      };
    }
    if (isPlainObject(snapshotPolicy.est)) {
      const est = snapshotPolicy.est;
      for (const key of EST_NUMBER_FIELDS) {
        if (Number.isFinite(est[key])) policy.est[key] = est[key];
      }
      for (const key of EST_BOOL_FIELDS) {
        if (typeof est[key] === "boolean") policy.est[key] = est[key];
      }
      policy.est.prevLatest = Number.isFinite(est.prevLatest) ? est.prevLatest : undefined;
      if (Array.isArray(est.deltas)) {
        policy.est.deltas = est.deltas.filter((value) => Number.isFinite(value));
      }
    }
    for (const key of POLICY_NUMBER_FIELDS) {
      if (Number.isFinite(snapshotPolicy[key])) policy[key] = snapshotPolicy[key];
    }
    if (typeof snapshotPolicy.justCompacted === "boolean") {
      policy.justCompacted = snapshotPolicy.justCompacted;
    }
    if (typeof snapshotPolicy.activeSplitUnlocked === "boolean") {
      policy.activeSplitUnlocked = snapshotPolicy.activeSplitUnlocked;
    }
    if (typeof snapshotPolicy.foldAuthorized === "boolean") {
      policy.foldAuthorized = snapshotPolicy.foldAuthorized;
    }
    if (typeof snapshotPolicy.foldOnlyLatch === "boolean") {
      policy.foldOnlyLatch = snapshotPolicy.foldOnlyLatch;
    }
    policy.lastUrgentHeadroom = Number.isFinite(snapshotPolicy.lastUrgentHeadroom)
      ? snapshotPolicy.lastUrgentHeadroom
      : undefined;
    policy.lastCliffHeadroom = Number.isFinite(snapshotPolicy.lastCliffHeadroom)
      ? snapshotPolicy.lastCliffHeadroom
      : undefined;
    policy.emergencyTailCount = Number.isInteger(snapshotPolicy.emergencyTailCount)
      ? snapshotPolicy.emergencyTailCount
      : undefined;
    return policy;
  } catch (error) {
    if (typeof log === "function") {
      log({
        event: "session_state",
        result: "policy_restore_failed",
        error: error?.message ?? String(error),
      });
    }
    return undefined;
  }
}

export class PenroSessionController {
  steps = 0;
  pending = new Map();
  resolved = new Map();
  recalledThisTurn = new Set();
  receipts = new Set();
  stats = { ...EMPTY_STATS };
  lastRead = new Map();
  latest = 0;

  constructor(settings = {}, log) {
    const preset = resolvePreset(settings?.preset ?? "latest");
    this.settings = { ...settings, preset, stageFold: settings?.stageFold !== false };
    this.log = log;
    this.resetRejections();
  }

  setPreset(value) {
    const preset = resolvePreset(value);
    if (preset === this.settings.preset) return;
    this.settings.preset = preset;
    this.invalidate();
    this.policy = this.proposed = undefined;
    this.steps = 0;
    this.resetRejections();
    this.pending.clear();
    this.resolved.clear();
    this.receipts.clear();
    this.lastRead.clear();
    this.recalledThisTurn.clear();
  }

  /**
   * 根据 OpenCode V2 模型信息与生效配置刷新路由/价格/策略。
   * @param {object} input
   * @param {{providerID?: string, id?: string, modelID?: string, variant?: string}} [input.modelRef]
   * @param {object} [input.modelInfo] OpenCode ctx.model.list() 条目（limit/cost）
   * @param {object} [input.effectiveConfig] resolveModelConfig 的生效配置
   * @param {number} [input.latestTokens] 当前上下文 token 估算
   */
  configure({ modelRef, modelInfo, effectiveConfig, latestTokens } = {}) {
    const config = isPlainObject(effectiveConfig) ? effectiveConfig : {};
    const modelId = String(
      modelRef?.id ?? modelRef?.modelID ?? modelInfo?.id ?? modelInfo?.modelID ?? "",
    );
    const providerID = String(modelRef?.providerID ?? modelInfo?.providerID ?? "");
    const api = String(
      modelInfo?.api ?? modelInfo?.package ?? modelRef?.api ?? modelRef?.package ?? "",
    );
    const window = contextWindowOf(modelInfo);
    const reserve = computeReserveTokens(window, config.reserveTokens);
    const room = computeCompactionRoom(window, reserve, latestTokens);

    const preset = resolvePreset(config.preset ?? this.settings.preset ?? "latest");
    if (preset !== this.settings.preset) this.setPreset(preset);
    this.settings.stageFold = config.stageFold !== false;

    this.window = window;
    this.reserve = reserve;
    this.room = room;
    const route = JSON.stringify([providerID, api, modelId, window, reserve]);
    if (route !== this.route) this.invalidate();
    this.route = route;
    if (Number.isSafeInteger(latestTokens) && latestTokens >= 0) {
      this.latest = latestTokens;
      this.stats.peak = Math.max(this.stats.peak, latestTokens);
    }

    const modelCost = hostCostOf(modelInfo);
    const explicitRates = Array.isArray(config.priceRates) ? config.priceRates : undefined;
    this.rates = resolvePriceRates(modelId, explicitRates, modelCost);

    const hysteresis =
      Number.isFinite(config.activeWorkHysteresis) && config.activeWorkHysteresis > 0
        ? config.activeWorkHysteresis
        : DEFAULT_ACTIVE_WORK_HYSTERESIS;
    this.tier = {
      preset,
      ...resolveModelConservatism(
        modelId,
        config.foldConservatism ?? "auto",
        preset,
        hysteresis,
      ),
    };

    const configuredCw = config.cacheWriteMultiplier;
    const ratio = modelCost && modelCost.input > 0 ? modelCost.cacheWrite / modelCost.input : NaN;
    this.cacheWriteMultiplier =
      Number.isFinite(configuredCw) && configuredCw > 0
        ? configuredCw
        : Number.isFinite(ratio) && ratio > 0
          ? ratio
          : 1;

    const configuredCliff = config.pricingCliffTokens;
    const cliff =
      Number.isFinite(configuredCliff) && configuredCliff > 0
        ? configuredCliff
        : resolvePricingCliff(modelId);

    const policyConfig = {
      ...this.tier,
      usableWindow: Math.max(1, window - reserve),
      rates: this.rates,
      cliff,
      cacheWriteMultiplier: this.cacheWriteMultiplier,
      planUrgentWork,
    };
    if (this.policy) this.policy.updateConfig(policyConfig);
    else this.policy = new PolicyController(policyConfig);
    return this;
  }

  invalidate() {
    this.followUp = this.lastRequest = undefined;
    this.invalidateProjection();
  }

  // An L2 edit revokes the current projection, but the next request must
  // still be restricted to the fingerprints of the original invitation.
  invalidateProjection() {
    this.grant = this.intent = undefined;
    this.noticeDelivered = false;
  }

  resetIgnores() {
    this.noticeDelivered = false;
    this.ignoreStreak = this.noticeCooldown = this.urgentCooldown = 0;
  }

  resetRejections() {
    this.resetIgnores();
    this.postFoldUntil = 0;
    this.exchangeTokens = 0;
    this.strikes = this.consecutive = this.cooldown = 0;
    this.paused = false;
    this.pauseNotified = false;
  }

  foldPaused() {
    return this.paused || this.steps < this.cooldown;
  }

  reject(reason) {
    this.strikes++;
    this.consecutive++;
    if (/shadow backup is full|unavailable session archive/i.test(reason)) {
      this.paused = true;
      this.cooldown = this.steps + 12;
    } else if (this.strikes >= 2 || this.consecutive >= 3) {
      this.paused = true;
      this.cooldown = this.steps + Math.min(32, 8 * (this.consecutive - 1));
    }
    if (this.paused) this.invalidate();
    this.log?.({
      event: "fold_rejected",
      reason,
      strikes: this.strikes,
      paused: this.paused,
      cooldown: this.cooldown,
    });
  }

  onUserTurn() {
    this.prepared = undefined;
    this.invalidate();
    this.resetIgnores();
    this.strikes = 0;
    this.paused = false;
    // A cooldown spanning user turns is still the same pause.
    if (!this.foldPaused()) this.pauseNotified = false;
    this.lastRead.clear();
    this.recalledThisTurn.clear();
    this.reviewSummary = true;
    this.expireOffloads(true);
    this.policy?.onUserTurn();
  }

  onNativeCompacted() {
    this.prepared = undefined;
    this.stats.native++;
    this.receipts.clear();
    this.invalidate();
    this.proposed = undefined;
    this.latest = 0;
    this.resetRejections();
    this.policy?.resetStepBaseline();
    this.policy?.onCompacted({
      kind: "native",
      removedTokens: 0,
      summaryTokens: 0,
      removedSummaryCount: 0,
    });
  }

  recordOffload(target, saved, path) {
    if (this.pending.has(target) || this.resolved.has(target)) return;
    this.stats.offloads++;
    this.stats.saved += saved;
    const registeredAt = this.policy ? this.policy.registerOffload() : undefined;
    this.pending.set(target, {
      step: this.steps,
      file: path && basename(path),
      registeredAt,
    });
    if (this.pending.size > 256) this.pending.delete(this.pending.keys().next().value);
  }

  resolveOffload(target) {
    this.resolved.set(target, this.pending.get(target));
    this.pending.delete(target);
    if (this.resolved.size > 256) this.resolved.delete(this.resolved.keys().next().value);
  }

  expireOffloads(force = false) {
    if (this.settings.preset === "experimental") return;
    if (!this.policy) return;
    for (const [key, { step }] of this.pending) {
      if (!force && this.steps - step < Math.round(this.policy.getReuseTau())) continue;
      this.resolveOffload(key);
      this.policy.onOffloadOutcome(false);
    }
  }

  recordRecall(target, source) {
    // The research presets retain their original per-read / per-turn semantics.
    this.reread(this.settings.preset === "latest" ? source : target);
  }

  reread(target) {
    if (!this.policy || !target || target === "fold:index" || this.resolved.has(target)) return;
    const trial = this.pending.get(target);
    if (trial) {
      this.resolveOffload(target);
      this.stats.reread++;
      if (this.settings.preset === "experimental") this.policy.registerReread(trial.registeredAt);
      else this.policy.onOffloadOutcome(true);
      return;
    }
    if (target.startsWith("ingress:")) return;
    if (this.settings.preset === "latest") {
      if (target === "catalog" || target.startsWith("catalog/")) return;
      // Saturate instead of evicting a source that a later page could count again.
      if (this.recalledThisTurn.has(target) || this.recalledThisTurn.size >= 256) return;
      this.recalledThisTurn.add(target);
    }
    if (this.policy.onReuseObserved(this.policy.getReuseTau(), true) !== false) this.stats.miss++;
  }

  // 只累计宿主上报的 token；OpenCode 的 cost 可能恒为 0，估算成本由 observeStepUsage 接收。
  recordUsage(message) {
    const usage = message?.tokens ?? message?.usage;
    if (!usage || ["aborted", "error"].includes(message?.finish ?? message?.stopReason)) return;
    const cached = Number(usage.cache?.read ?? usage.cacheRead ?? usage.cachedInput ?? usage.cached ?? 0);
    const cacheWrite = Number(usage.cache?.write ?? usage.cacheWrite ?? 0);
    const input = Number(usage.input ?? 0) + cached + cacheWrite;
    if (!Number.isSafeInteger(input) || input < cached) return;
    this.stats.input += input;
    this.stats.cached += cached;
    this.stats.peak = Math.max(this.stats.peak, input);
  }

  /**
   * 记录一次请求/步的用量：推进 latest、stats.* 与 policy 的步数/观察。
   * input 为总输入 tokens（含缓存读取与缓存写入）。
   */
  observeStepUsage({ input, output, cached, estimatedCost } = {}) {
    if (!Number.isFinite(input) || input < 0) throw Error("Invalid input token usage");
    const totalInput = Math.floor(input);
    const cacheRead = Number.isFinite(cached) && cached >= 0 ? Math.floor(cached) : 0;
    this.latest = totalInput;
    this.stats.peak = Math.max(this.stats.peak, totalInput);
    this.stats.input += totalInput;
    this.stats.cached += cacheRead;
    if (Number.isFinite(estimatedCost) && estimatedCost >= 0) {
      this.stats.estimatedCost += estimatedCost;
    }
    this.steps++;
    const readHardCap =
      this.policy?.cfg?.readHardCapTokens ?? POLICY_PRIORS.DEFAULT_READ_HARD_CAP;
    if (this.policy?.est) this.policy.est.observeStep(totalInput, readHardCap);
    void output; // output 由调用方写入 sessionState.lastUsage
    return this;
  }

  rejectAttempt(reason, anchor) {
    // queue() runs before observe(). Remove the live grant immediately so
    // a matching error result cannot be charged a second time.
    const scope = this.grant;
    this.invalidate();
    this.reject(reason);
    if (anchor && scope && !scope.retry && !this.foldPaused()) {
      // OpenCode V2 的 session.step.ended 异步事件可能比下一轮 context 钩子晚几毫秒到达，
      // 因此允许重试 notice 在 [minStep=当前 steps, step=steps+1] 窗口内匹配同一 anchor。
      this.followUp = {
        kind: "retry",
        scope: followUpScope(scope),
        anchor,
        minStep: this.steps,
        step: this.steps + 1,
      };
    }
  }

  observe(message, results = [], root, entryId) {
    const failed = failedCalls(results);
    const calls = toolCallsOf(message);
    const contextCalls = calls.filter((c) => c.name === "live_compact_context");
    const rejected = contextCalls.some(
      (c) => failed.has(c.id) && ["fold", "replace"].includes(callArgs(c).action),
    );
    const anchor = entryId && "r" + entryId;
    // OpenCode 也可能在工具执行前返回 schema 错误。
    if (this.grant && rejected) {
      this.rejectAttempt("Invalid fold arguments", calls.length === 1 && anchor);
    }

    this.steps++;
    if (!this.foldPaused()) this.pauseNotified = false;
    if (this.noticeDelivered && !this.intent) {
      const scope = this.grant;
      this.ignoreStreak++;
      this.noticeCooldown = this.steps + Math.min(32, 8 * 2 ** (this.ignoreStreak - 1));
      this.urgentCooldown = this.steps + URGENT_GAP;
      this.invalidate();
      // A successful solitary search may use the original invitation on
      // the next step. It never reissues the notice or renews a retry.
      const search = contextCalls[0];
      if (
        anchor &&
        calls.length === 1 &&
        callArgs(search).action === "find" &&
        !failed.has(search.id) &&
        scope &&
        !scope.retry
      ) {
        this.followUp = { kind: "search", scope: followUpScope(scope), anchor, step: this.steps };
      }
    }
    this.grant = undefined;
    this.noticeDelivered = false;
    this.expireOffloads();
    if (!Array.isArray(message?.content)) return;
    const files = new Set();
    const targets = new Set();
    for (const call of message.content) {
      if (!call || !TOOL_CALL_TYPES.has(call.type) || failed.has(call.id)) continue;
      const args = callArgs(call);
      const raw = typeof args === "string" ? args : JSON.stringify(args);
      for (const target of readTargets(call.name, raw, root, files)) targets.add(target);
    }
    for (const target of targets) {
      // A filesystem read and the recall tool may refer to the same trial.
      const trial = [...this.pending, ...this.resolved].find(([, info]) => info?.file === target);
      this.reread(trial?.[0] ?? target);
    }
    for (const path of files) {
      if (path.length > 4096) continue;
      const previous = this.lastRead.get(path);
      if (previous !== undefined && previous !== this.steps) {
        this.policy?.onReuseObserved(this.steps - previous, false);
      }
      if (this.lastRead.size >= 1024) this.lastRead.delete(this.lastRead.keys().next().value);
      this.lastRead.set(path, this.steps);
    }
  }

  // A later extension can replace our drafts. Charge only edits the host actually projected.
  reconcile(items) {
    const proposed = this.proposed;
    if (!proposed) return;
    this.proposed = undefined;
    if (proposed.cuts) {
      // One source can project multiple messages. A trailing note must not hide a committed card.
      const expected = new Map(proposed.cuts.map((cut) => [cut.targetId, cut.cardText]));
      const confirmed = new Set();
      for (const { sourceId, message } of items) {
        if (
          message.role === "toolResult" &&
          expected.has(sourceId) &&
          textOf(message.content) === expected.get(sourceId)
        ) {
          confirmed.add(sourceId);
        }
      }
      const applied = proposed.cuts.filter((cut) => confirmed.has(cut.targetId));
      if (applied.length) this.onLocalPrune(applied, items);
      return;
    }
    const visible = new Map(items.map((item) => [item.sourceId, textOf(item.message.content)]));
    let appliedCount = 0,
      saved = 0;
    for (const plan of proposed.plans) {
      const [first, ...rest] = plan.ids;
      if (plan.summary === null ? visible.has(first) : visible.get(first) !== plan.summary) continue;
      if (rest.some((id) => visible.has(id))) continue;
      const observation = plan.observation;
      this.policy?.onSurfaceDelta(observation.summaryTokens - observation.removedTokens);
      this.resetRejections();
      this.postFoldUntil = this.steps + POST_FOLD_GAP;
      this.exchangeTokens = proposed.exchangeTokens ?? 0;
      if (plan.correction) {
        this.log?.({ event: "correction", target: plan.target });
        continue;
      }
      appliedCount++;
      this.stats.folds++;
      saved += observation.removedTokens - observation.summaryTokens;
      this.policy?.onCompacted(observation);
      this.log?.({ event: "stage_fold", target: plan.target, ...observation });
    }
    this.stats.saved += Math.max(0, saved);
    if (saved > (proposed.exchangeTokens ?? 0) && appliedCount === proposed.plans.length) {
      this.receipts.clear();
      this.receipts.add(proposed.callId);
    }
  }

  onLocalPrune(cuts, items) {
    this.invalidateProjection();
    const inv = inventoryContext(groupsOf(items));
    const latestUser = items.findLastIndex((item) => item.message.role === "user");
    const savings = { active: 0, done: 0 };
    for (const cut of cuts) {
      const index = items.findIndex((item) => item.sourceId === cut.targetId);
      savings[index < latestUser ? "done" : "active"] += cut.tokens - cut.cardTokens;
    }
    const delta = -savings.done - savings.active;
    this.stats.cuts += cuts.length;
    this.stats.saved -= delta;
    this.policy?.onSurfaceDelta(delta);
    if (savings.done) this.policy?.onLocalWorkPruned("done", inv.completedTokens, savings.done);
    if (savings.active) this.policy?.onLocalWorkPruned("active", inv.activeTotalTokens, savings.active);
    this.log?.({ event: "local_prune", delta, ...savings });
  }

  notice(items) {
    if (!this.settings.stageFold || this.foldPaused() || !this.policy) return;
    const followMinStep = this.followUp?.minStep ?? this.followUp?.step;
    if (this.intent || (followMinStep !== undefined && followMinStep > this.steps)) return;
    const groups = groupsOf(items, this.log);
    const key = prefixKey(groups);
    // configure() refreshes pressure and peak usage independently. A second
    // callback cannot create another economic step or replace a scoped offer.
    if (this.lastRequest?.step === this.steps) {
      if (this.lastRequest.key !== key) {
        this.grant = undefined;
        this.noticeDelivered = false;
      }
      return this.noticeDelivered ? this.grant?.notice : undefined;
    }
    const follow = this.followUp;
    this.invalidate();
    this.lastRequest = { step: this.steps, key };
    const measured = groups.reduce((sum, g) => sum + g.tokens, 0);
    const quiet = this.steps < Math.max(this.noticeCooldown, this.postFoldUntil);
    const allowUrgent = this.steps >= this.urgentCooldown;
    const minimumRelief =
      this.steps < this.postFoldUntil ? this.exchangeTokens + MIN_URGENT_RELIEF : 0;
    const decision = this.policy.decide(groups, Math.max(measured, this.latest), {
      quiet,
      allowUrgent,
      minimumRelief,
      deferNotice: true,
    });
    const anchor = groups.at(-1);
    const followStepOutOfRange =
      follow &&
      (this.steps < (follow.minStep ?? follow.step) || this.steps > follow.step);
    if (
      follow &&
      (followStepOutOfRange ||
        follow.anchor !== anchor?.id ||
        !anchor.complete ||
        !anchor.maintenance)
    ) {
      return;
    }
    if (!follow && (!allowUrgent || (quiet && !decision.urgent))) return;

    const prior = follow?.scope;
    const revision = prior
      ? prior.revisionOnly
      : (decision.shouldNotify || this.reviewSummary) &&
        !decision.authorizedSummaryIds.length &&
        !decision.urgent;
    if (this.settings.preset === "experimental" && revision) {
      const ids = decision.inventory.summaryNodes.slice(-8).map((g) => g.id);
      if (ids.length) {
        decision.revisionOnly = true;
        decision.authorizedSummaryIds = ids;
        decision.authorizedIds = [
          ...ids,
          ...(decision.shouldNotify || prior ? decision.authorizedWorkIds : []),
        ];
        decision.shouldNotify = true;
      }
    }
    this.reviewSummary = false;
    if (!follow && !decision.shouldNotify) return;
    const decisionForGrant = follow?.kind === "retry" ? { ...decision, isRetry: true } : decision;
    const grant = makeGrant(groups, decisionForGrant, this.tier, prior, this.log, this.policy.est);
    if (!grant) return;
    // Only a meaningful reduction in the *visible* ranges may interrupt
    // post-fold pacing. Budget for both a checkpoint and the next exchange.
    const bypass = this.steps < this.postFoldUntil && (decision.urgent || prior?.bypass);
    if (bypass && grant.relief < minimumRelief) return;
    this.grant = { ...grant, key, bypass, retry: follow?.kind === "retry" };
    this.noticeDelivered = follow?.kind !== "search";
    if (this.noticeDelivered) {
      this.policy.onNoticeDelivered(decision);
      return grant.notice;
    }
  }

  /**
   * 立即校验 + 归档 + 提交 fold（OpenCode V2：工具执行期间完成，不依赖延迟投影时机）。
   * 成功后立刻推进策略/统计并返回可写入 sessionState 的 foldRecords。
   */
  commitFoldNow(callId, changes, items, state) {
    if (this.foldPaused()) throw Error(PAUSED);
    const groups = groupsOf(items, this.log);
    try {
      const active = soloCall(groups, callId);
      if (!this.grant) {
        throw Error(
          'No current fold notice. Only call live_compact_context with action="fold" immediately after receiving a <live_compact_notice>. Do not retry fold now; continue your task normally.',
        );
      }
      if (this.grant.key !== prefixKey(groups.slice(0, -1))) {
        throw Error(
          "Fold notice expired because context changed since notice. Do not retry fold now; continue your task normally until the next <live_compact_notice>.",
        );
      }
      const plans = planFold(groups, this.grant, changes);
      const receipt = { queued: plans.map((plan) => plan.target), boundary: "immediate" };
      const netSaved = plans.reduce(
        (sum, plan) =>
          sum +
          (plan.correction ? 0 : plan.observation.removedTokens) -
          plan.observation.summaryTokens,
        0,
      );
      const exchangeBudget = this.grant.bypass ? netSaved - MIN_URGENT_RELIEF : Infinity;
      if (active.tokens + estimateTokens(JSON.stringify(receipt)) > exchangeBudget) {
        throw Error("Insufficient net saving after maintenance exchange");
      }
      const sessionId = state?.sessionId;
      const shadowPath = state?.shadowPath;
      archivePlans(plans, { sessionId, shadowPath, shadowMaxBytes: state?.shadowMaxBytes });
      for (const plan of plans) {
        if (
          !sessionId ||
          !shadowPath ||
          !verifyFold(plan.target, plan.checksum, sessionId, shadowPath)
        ) {
          throw Error("Unavailable session archive");
        }
      }

      this.invalidateProjection();
      let totalSaved = 0;
      for (const plan of plans) {
        const observation = plan.observation;
        this.policy?.onSurfaceDelta(observation.summaryTokens - observation.removedTokens);
        if (plan.correction) {
          this.log?.({ event: "correction", target: plan.target });
          continue;
        }
        this.stats.folds++;
        totalSaved += Math.max(0, observation.removedTokens - observation.summaryTokens);
        this.policy?.onCompacted(observation);
        this.log?.({ event: "stage_fold", target: plan.target, ...observation });
      }
      this.stats.saved += totalSaved;
      this.resetRejections();
      this.postFoldUntil = this.steps + POST_FOLD_GAP;
      this.exchangeTokens = active.tokens;
      this.receipts.add(callId);

      const createdAt = new Date().toISOString();
      const foldRecords = plans.map((plan) => ({
        id: plan.target,
        target: plan.target,
        checksum: plan.checksum,
        firstSourceId: plan.ids[0] ?? null,
        coveredSourceIds: [...plan.ids],
        coveredGroupIds: [...plan.groupIds],
        summaryText: plan.summary ?? null,
        deleteOnly: plan.deleteOnly === true || plan.summary === null,
        correction: plan.correction === true,
        callId,
        createdAt,
      }));
      return { receipt, foldRecords, savedTokens: totalSaved };
    } catch (error) {
      const reason = error?.message ?? String(error);
      this.rejectAttempt(
        reason,
        !/^Fold must be called alone\b/.test(reason) && groups.at(-1)?.id,
      );
      if (this.followUp?.kind === "retry") {
        throw Error(
          `${reason} A retry <live_compact_notice> will appear on the next turn; only retry fold if that new notice is present.`,
        );
      }
      if (this.foldPaused() && !/do not retry|continue your task/i.test(reason)) {
        throw Error(`${reason} ${PAUSED}`);
      }
      throw error;
    }
  }

  /** 完整快照：所有跨进程必须延续的字段均转为纯 JSON 结构。 */
  toSnapshot() {
    return {
      version: 1,
      steps: this.steps,
      latest: this.latest,
      route: this.route ?? null,
      window: this.window ?? null,
      reserve: this.reserve ?? null,
      room: this.room ?? null,
      stats: { ...EMPTY_STATS, ...this.stats },
      ignoreStreak: this.ignoreStreak ?? 0,
      noticeCooldown: this.noticeCooldown ?? 0,
      urgentCooldown: this.urgentCooldown ?? 0,
      postFoldUntil: this.postFoldUntil ?? 0,
      exchangeTokens: this.exchangeTokens ?? 0,
      strikes: this.strikes ?? 0,
      consecutive: this.consecutive ?? 0,
      cooldown: this.cooldown ?? 0,
      paused: this.paused === true,
      pauseNotified: this.pauseNotified === true,
      noticeDelivered: this.noticeDelivered === true,
      reviewSummary: this.reviewSummary === true,
      pending: [...this.pending.entries()],
      resolved: [...this.resolved.entries()],
      recalledThisTurn: [...this.recalledThisTurn],
      receipts: [...this.receipts],
      lastRead: [...this.lastRead.entries()],
      grant: serializeGrant(this.grant),
      followUp: this.followUp
        ? {
            kind: this.followUp.kind,
            scope: serializeScope(this.followUp.scope),
            anchor: this.followUp.anchor,
            minStep: this.followUp.minStep ?? this.followUp.step,
            step: this.followUp.step,
          }
        : null,
      tier: this.tier ? { ...this.tier } : null,
      rates: Array.isArray(this.rates) ? [...this.rates] : null,
      cacheWriteMultiplier: this.cacheWriteMultiplier ?? null,
      policy: serializePolicy(this.policy),
      settings: {
        preset: this.settings.preset,
        stageFold: this.settings.stageFold !== false,
      },
    };
  }

  /** 从快照恢复控制器；损坏的 policy 会记录错误并留待下一次 configure 重建。 */
  static fromSnapshot(snapshot, effectiveConfig, log) {
    const config = isPlainObject(effectiveConfig) ? effectiveConfig : {};
    if (!isPlainObject(snapshot)) {
      return new PenroSessionController(
        {
          preset: resolvePreset(config.preset ?? "latest"),
          stageFold: config.stageFold !== false,
        },
        log,
      );
    }
    const settings = isPlainObject(snapshot.settings) ? snapshot.settings : {};
    const controller = new PenroSessionController(
      {
        preset: resolvePreset(settings.preset ?? config.preset ?? "latest"),
        stageFold: (settings.stageFold ?? config.stageFold) !== false,
      },
      log,
    );

    const int = (value, fallback) => (Number.isInteger(value) && value >= 0 ? value : fallback);
    const num = (value, fallback) => (Number.isFinite(value) ? value : fallback);
    controller.steps = int(snapshot.steps, 0);
    controller.latest = num(snapshot.latest, 0);
    if (Number.isFinite(snapshot.window)) controller.window = snapshot.window;
    if (Number.isFinite(snapshot.reserve)) controller.reserve = snapshot.reserve;
    controller.room = num(snapshot.room, 0);
    if (typeof snapshot.route === "string") controller.route = snapshot.route;
    if (isPlainObject(snapshot.stats)) {
      for (const key of Object.keys(EMPTY_STATS)) {
        if (Number.isFinite(snapshot.stats[key])) controller.stats[key] = snapshot.stats[key];
      }
    }
    controller.ignoreStreak = int(snapshot.ignoreStreak, 0);
    controller.noticeCooldown = int(snapshot.noticeCooldown, 0);
    controller.urgentCooldown = int(snapshot.urgentCooldown, 0);
    controller.postFoldUntil = int(snapshot.postFoldUntil, 0);
    controller.exchangeTokens = int(snapshot.exchangeTokens, 0);
    controller.strikes = int(snapshot.strikes, 0);
    controller.consecutive = int(snapshot.consecutive, 0);
    controller.cooldown = int(snapshot.cooldown, 0);
    controller.paused = snapshot.paused === true;
    controller.pauseNotified = snapshot.pauseNotified === true;
    controller.noticeDelivered = snapshot.noticeDelivered === true;
    controller.reviewSummary = snapshot.reviewSummary === true;

    if (Array.isArray(snapshot.pending)) controller.pending = new Map(snapshot.pending);
    if (Array.isArray(snapshot.resolved)) controller.resolved = new Map(snapshot.resolved);
    if (Array.isArray(snapshot.recalledThisTurn)) {
      controller.recalledThisTurn = new Set(
        snapshot.recalledThisTurn.filter((id) => typeof id === "string"),
      );
    }
    if (Array.isArray(snapshot.receipts)) {
      controller.receipts = new Set(snapshot.receipts.filter((id) => typeof id === "string"));
    }
    if (Array.isArray(snapshot.lastRead)) controller.lastRead = new Map(snapshot.lastRead);
    controller.grant = restoreGrant(snapshot.grant);
    const followScope = restoreScope(snapshot.followUp?.scope);
    controller.followUp =
      isPlainObject(snapshot.followUp) && followScope
        ? {
            kind: snapshot.followUp.kind,
            scope: followScope,
            anchor: snapshot.followUp.anchor,
            minStep: snapshot.followUp.minStep ?? snapshot.followUp.step,
            step: snapshot.followUp.step,
          }
        : undefined;

    if (isPlainObject(snapshot.tier)) controller.tier = { ...snapshot.tier };
    if (
      Array.isArray(snapshot.rates) &&
      snapshot.rates.length === 3 &&
      snapshot.rates.every((value) => Number.isFinite(value))
    ) {
      controller.rates = [...snapshot.rates];
    }
    if (Number.isFinite(snapshot.cacheWriteMultiplier) && snapshot.cacheWriteMultiplier > 0) {
      controller.cacheWriteMultiplier = snapshot.cacheWriteMultiplier;
    }
    controller.policy = restorePolicy(snapshot.policy, log);
    return controller;
  }
}
