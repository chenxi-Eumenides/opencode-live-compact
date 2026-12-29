// OpenCode V2 `live_compact_context` 工具模块（零依赖纯 ESM，不依赖 TypeBox）。
// 提供 read / find / fold / replace / status 五种动作：
//  - read / find：按 toolCallId、cut:id、ingress:id、fold:index、fold:id:catalog 召回 Shadow 原文，
//    或在已完成的组中搜索字面量，或跨 Shadow 归档搜索。
//  - fold / replace：提交 L3 阶段折叠（由 controller.commitFoldNow 校验与落盘）。
//  - status：返回当前会话状态摘要。
// groupsOf 通过参数依赖注入（createLiveCompactContextTool 的第二个参数或 access 返回值的 groupsOf），
// 避免与 penro-fold.js 产生循环依赖。

import { recallShadow } from "./recall.js";
import { safeSliceStart, textOf } from "./plan.js";
import { shadowRecords } from "./shadow.js";

const MAX_QUERY_CHARS = 512;
const MAX_CHANGES = 8;

function withHint(result, controller, explicitLimit) {
  return !explicitLimit &&
    controller?.settings?.preset !== "paper-v1" &&
    (result?.matches ?? result?.hits)?.length === 20
    ? {
        ...result,
        truncated: true,
        hint: "20 matches reached. Narrow the query or specify a target and line range.",
      }
    : result;
}

function lastIndexWhere(list, predicate) {
  for (let i = list.length - 1; i >= 0; i -= 1) {
    if (predicate(list[i])) return i;
  }
  return -1;
}

/**
 * 在已完成且未受保护的组中查找字面量查询。
 * 移植自 pi-live-compact/src/context-tool.mjs，groupsOf 由调用方注入（函数或 { groupsOf }）。
 */
function findGroups(items, controller, args, deps) {
  const groupsOf = typeof deps === "function" ? deps : deps?.groupsOf;
  if (typeof groupsOf !== "function") {
    throw new Error("findGroups requires a groupsOf(items) dependency");
  }
  const queries = args?.queries ?? [args?.query];
  if (
    !Array.isArray(queries) ||
    queries.length === 0 ||
    queries.length > 8 ||
    queries.some((query) => typeof query !== "string" || !query.trim() || query.length > MAX_QUERY_CHARS)
  ) {
    throw new Error("Expected 1–8 literal queries");
  }
  const paper = controller?.settings?.preset === "paper-v1";
  const requestedLimit =
    Number.isSafeInteger(args?.limit) && args.limit > 0 ? args.limit : 20;
  const cap = paper ? Math.min(requestedLimit, 20) : Math.min(requestedLimit, 100);
  const groups = groupsOf(items);
  const latest = lastIndexWhere(groups, (group) => group.kind === "user");
  const matches = [];
  for (let index = 0; index < groups.length; index += 1) {
    const group = groups[index];
    if (
      !group.complete ||
      (latest >= 0 && index >= latest && !controller?.grant?.spans?.has(group.id))
    ) {
      continue;
    }
    const text = group.messages.map((message) => textOf(message.content)).join("\n");
    const at = queries.map((query) => text.indexOf(query)).find((position) => position >= 0);
    if (at === undefined) continue;
    if (matches.length >= cap) {
      if (paper && cap >= 20) throw new Error("More than 20 matches; narrow queries.");
      return {
        matches,
        truncated: true,
        hint: `${cap} matches reached. Narrow the query or specify a target and line range.`,
      };
    }
    matches.push({
      id: group.id,
      tokens: group.tokens,
      cue: safeSliceStart(text.slice(Math.max(0, at - 35)), 160),
    });
  }
  return withHint({ matches }, controller, args?.limit !== undefined);
}

// 构造纯 JSON Schema（不使用 TypeBox）。
function buildInputSchema() {
  return {
    type: "object",
    additionalProperties: false,
    properties: {
      action: {
        type: "string",
        enum: ["read", "find", "fold", "status"],
        description:
          "Operation to perform:\n" +
          "- read: Recall exact original text of an archived item (requires target; optional offset/limit/charOffset).\n" +
          "- find: Search literal text. Pass target + query to search one archive; pass query without target to search across all shadow archives; pass queries (string[]) without target to search completed conversation turns.\n" +
          "- fold: Submit stage-fold summaries ONLY immediately after receiving a <live_compact_notice> in the current turn, as the sole tool call (requires changes). Never call fold without a current notice.\n" +
          "- status: Inspect current Live Compact state, matched model config, and statistics (no other params).",
      },
      target: {
        type: "string",
        minLength: 1,
        maxLength: 300,
        description:
          "Required for action=\"read\"; optional for action=\"find\". Copy the archive ID from a [shadow:...] marker: ingress:<id>, cut:<id>, fold:<id>, fold:<id>:catalog, fold:<id>#L1-L20, or fold:index to list all fold archives.",
      },
      query: {
        type: "string",
        minLength: 1,
        maxLength: MAX_QUERY_CHARS,
        description:
          "For action=\"find\": literal search string (searches within target when target is set, or across all shadow archives when target is omitted).",
      },
      queries: {
        type: "array",
        minItems: 1,
        maxItems: 8,
        items: { type: "string", minLength: 1, maxLength: MAX_QUERY_CHARS },
        description:
          "For action=\"find\" WITHOUT target: 1–8 literal search strings matched across completed conversation turns.",
      },
      offset: { type: "integer", minimum: 1, description: "For action=\"read\": 1-based starting line." },
      limit: { type: "integer", minimum: 1, description: "For action=\"read\"/\"find\": maximum lines or matches to return." },
      charOffset: { type: "integer", minimum: 1, description: "For action=\"read\": 1-based character offset for paging long lines (use nextCharOffset from previous response)." },
      changes: {
        type: "array",
        minItems: 1,
        maxItems: MAX_CHANGES,
        description:
          "Required for action=\"fold\". 1–8 ordered range changes copied from the current <live_compact_notice>. Each item only needs { start_id, end_id?, text } (use text: null to delete a range). Omit correction/override unless a notice explicitly requests them.",
        items: {
          type: "object",
          additionalProperties: false,
          properties: {
            start_id: {
              type: "string",
              minLength: 1,
              maxLength: 256,
              description: "First group ID of a listed block from the current <live_compact_notice> (e.g. \"r11\").",
            },
            end_id: {
              type: "string",
              minLength: 1,
              maxLength: 256,
              description: "Last group ID of the same listed block, inclusive (e.g. \"r21\"). Omit when folding a single ID.",
            },
            text: {
              anyOf: [
                { type: "string", minLength: 1, maxLength: 32000 },
                { type: "null" },
              ],
              description: "Concise summary preserving constraints, decisions, evidence, failures, and next actions; or null to delete obsolete work.",
            },
            correction: {
              type: "boolean",
              description:
                "Do NOT set for normal folds (experimental preset only). Omit unless a notice explicitly asks for a factual correction.",
            },
            override: {
              type: "boolean",
              description:
                "Do NOT set for normal folds (experimental preset only). Omit unless a notice explicitly asks for a non-shrinking rewrite.",
            },
          },
          required: ["start_id", "text"],
        },
      },
    },
    required: ["action"],
  };
}

// 统计 Shadow 归档数量（失败时显式返回原因字符串，不静默吞掉）。
function countShadowArchives(sessionId, shadowPath) {
  if (!sessionId) return 0;
  try {
    return [...shadowRecords(sessionId, shadowPath)].length;
  } catch (error) {
    return `计数失败: ${error?.message ?? String(error)}`;
  }
}

// access 未提供 buildStatusReport 时的兜底状态摘要。
function buildFallbackStatus(accessed) {
  const state = accessed?.state && typeof accessed.state === "object" ? accessed.state : {};
  const controller = accessed?.controller;
  const effective = accessed?.effectiveConfig && typeof accessed.effectiveConfig === "object"
    ? accessed.effectiveConfig
    : {};
  const settings = controller?.settings && typeof controller.settings === "object"
    ? controller.settings
    : {};
  const cuts = state.cuts && typeof state.cuts === "object" ? Object.keys(state.cuts).length : 0;
  const folds = Array.isArray(state.folds) ? state.folds.length : 0;
  const receipts = state.receipts && typeof state.receipts === "object" ? Object.keys(state.receipts).length : 0;
  const stats = controller?.stats && typeof controller.stats === "object" ? controller.stats : {};
  return {
    sessionId: accessed?.sessionId ?? null,
    model: effective.model ?? settings.model ?? accessed?.model ?? null,
    matchedRules: effective.matchedPatterns ?? accessed?.matchedPatterns ?? [],
    preset: effective.preset ?? settings.preset ?? null,
    lambda: settings.lambda ?? null,
    blocked: accessed?.blocked ?? null,
    enabled: effective.enabled !== false,
    frozen: effective.frozen === true,
    layers: {
      l1Ingress: {
        enabled: effective.ingressOffload !== false,
        minTokens: effective.ingressMinTokens ?? null,
        excludedTools: effective.ingressExcludedTools ?? [],
      },
      l2LocalCut: {
        enabled: effective.localCut !== false,
        cuts,
        keepRounds: effective.localCutKeepRounds ?? null,
      },
      l3StageFold: {
        enabled: effective.stageFold !== false,
        folds,
        receipts,
      },
    },
    stats,
    shadowArchives: countShadowArchives(accessed?.sessionId, accessed?.shadowPath),
  };
}

function blockedMessage(blocked) {
  if (typeof blocked === "string") return blocked;
  if (blocked && typeof blocked === "object") {
    if (typeof blocked.message === "string") return blocked.message;
    return JSON.stringify(blocked);
  }
  return String(blocked);
}

/**
 * 创建可直接传给 `editor.add(...)` 的 OpenCode V2 工具定义。
 *
 * @param {(toolCtx: object, action: string) => Promise<object>|object} access
 *   返回 `{ sessionId, state, controller, items, effectiveConfig, shadowPath, shadowMaxBytes,
 *           blocked, saveState, buildStatusReport, groupsOf? }`
 * @param {{ groupsOf?: (items: object[]) => object[] }} [deps] 依赖注入（避免循环依赖）
 */
export function createLiveCompactContextTool(access, deps = {}) {
  if (typeof access !== "function") {
    throw new TypeError("createLiveCompactContextTool requires an access(toolCtx, action) function");
  }
  return {
    name: "live_compact_context",
    description:
      "Recall archived tool outputs or submit stage folds for Live Compact.\n" +
      "- action=\"read\": Requires target (ingress:<id>, cut:<id>, fold:<id>, fold:<id>:catalog, fold:<id>#L1-L20, or fold:index). Optional offset/limit/charOffset.\n" +
      "- action=\"find\": Search literal text: target + query (inside one archive), query without target (across all shadow archives), or queries without target (across completed turns).\n" +
      "- action=\"fold\": ONLY call immediately after receiving a <live_compact_notice> in the current turn, as the ONLY tool call, with changes=[{start_id, end_id?, text}] copied from that notice (omit correction/override). Never call fold without a current notice.\n" +
      "- action=\"status\": Inspect current session Live Compact status and active configuration.",
    options: { codemode: false },
    input: buildInputSchema(),
    async execute(input, toolCtx) {
      toolCtx?.signal?.throwIfAborted?.();
      const args = input && typeof input === "object" ? input : {};
      const action = args.action;

      if (action === "status") {
        const accessed = await access(toolCtx, action);
        const report = typeof accessed?.buildStatusReport === "function"
          ? await accessed.buildStatusReport()
          : buildFallbackStatus(accessed);
        return {
          content: typeof report === "string" ? report : JSON.stringify(report, null, 2),
        };
      }

      if (action === "read" || action === "find") {
        const accessed = await access(toolCtx, action);
        const {
          sessionId,
          controller,
          items = [],
          blocked,
          shadowPath,
          saveState,
        } = accessed ?? {};

        if (action === "find" && !args.target) {
          if (args.queries !== undefined) {
            const groupsOf = deps?.groupsOf ?? accessed?.groupsOf;
            const result = findGroups(items, controller, args, groupsOf);
            return { content: JSON.stringify(result) };
          }
          if (!args.query) {
            throw new Error(
              'action="find" requires "query" (literal string to search shadow archives) or "queries" (1–8 strings to search completed turns).',
            );
          }
          const result = withHint(
            recallShadow(
              { pattern: args.query, limit: args.limit, literal: true },
              sessionId,
              shadowPath,
            ),
            controller,
            args.limit !== undefined,
          );
          return { content: JSON.stringify(result) };
        }

        if (action === "read" && !args.target) {
          throw new Error(
            'action="read" requires "target" (e.g. "ingress:<id>", "cut:<id>", "fold:<id>", "fold:<id>:catalog", or "fold:index" to list fold archives).',
          );
        }

        let effectiveArgs = args;
        if (action === "find" && !args.query) {
          if (Array.isArray(args.queries) && args.queries.length === 1 && typeof args.queries[0] === "string" && args.queries[0].trim()) {
            effectiveArgs = { ...args, query: args.queries[0] };
          } else {
            throw new Error(
              'action="find" with "target" requires "query" (single literal string). Omit "target" if you want to search completed turns with "queries".',
            );
          }
        }

        let recalled = false;
        const result = recallShadow({ ...effectiveArgs, toolCallId: effectiveArgs.target }, sessionId, shadowPath, {
          onRead: blocked
            ? undefined
            : (target, source) => {
                if (controller && typeof controller.recordRecall === "function") {
                  controller.recordRecall(target, source);
                  recalled = true;
                }
              },
        });
        if (recalled && typeof saveState === "function") await saveState();

        const { text, ...details } = withHint(
          result,
          controller,
          action !== "find" || args.limit !== undefined,
        );
        const content = JSON.stringify(details) + (text === undefined ? "" : `\n\n${text}`);
        return { content };
      }

      if (action === "fold" || action === "replace") {
        const accessed = await access(toolCtx, action);
        const {
          sessionId,
          state,
          controller,
          items = [],
          effectiveConfig,
          blocked,
          shadowPath,
          shadowMaxBytes,
          saveState,
        } = accessed ?? {};

        if (!effectiveConfig?.stageFold) throw new Error("Stage fold disabled for this session/model.");
        if (blocked) throw new Error(blockedMessage(blocked));
        if (!controller || typeof controller.commitFoldNow !== "function") {
          throw new Error("Fold controller unavailable");
        }
        const changes = Array.isArray(args.changes) ? args.changes : null;
        if (!changes || changes.length < 1 || changes.length > MAX_CHANGES) {
          throw new Error(
            'Expected 1–8 changes: pass changes=[{ start_id, end_id?, text }] copied from the current <live_compact_notice>.',
          );
        }
        const callId = toolCtx?.id ?? toolCtx?.callID ?? toolCtx?.toolCallId;
        if (typeof callId !== "string" || !callId) {
          throw new Error("Missing tool call id for fold receipt");
        }
        if (!state || typeof state !== "object") {
          throw new Error("Missing persistent session state");
        }

        let outcome;
        try {
          outcome = await controller.commitFoldNow(callId, changes, items, {
            sessionId,
            shadowPath,
            shadowMaxBytes,
          });
        } catch (error) {
          // 落盘失败后的 strikes/paused/followUp 状态，避免插件热重载或跨进程后丢失重试上下文。
          if (typeof saveState === "function") {
            try {
              await saveState();
            } catch {
              // 不掩盖原始 fold 拒绝错误。
            }
          }
          throw error;
        }
        const foldRecords = Array.isArray(outcome?.foldRecords)
          ? outcome.foldRecords
          : Array.isArray(outcome?.folds)
            ? outcome.folds
            : Array.isArray(outcome)
              ? outcome
              : [];

        if (!Array.isArray(state.folds)) state.folds = [];
        state.folds.push(...foldRecords);
        if (!state.receipts || typeof state.receipts !== "object") state.receipts = {};

        const receipt = {
          ok: true,
          callId,
          applied: foldRecords.length,
          folds: foldRecords.map((record) => ({
            firstSourceId: record?.firstSourceId ?? null,
            covered: Array.isArray(record?.coveredSourceIds) ? record.coveredSourceIds.length : 0,
            deleteOnly: record?.deleteOnly === true,
            correction: record?.correction === true,
          })),
        };
        state.receipts[callId] = outcome?.receipt ?? receipt;
        if (typeof saveState === "function") await saveState();
        return { content: JSON.stringify(receipt) };
      }

      throw new Error(
        `Unknown live_compact_context action: ${String(action)}. Valid actions: read, find, fold, status.`,
      );
    },
  };
}
