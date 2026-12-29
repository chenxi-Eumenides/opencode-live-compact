// 核心模块单元测试：node:test + node:assert/strict，零外部依赖纯 ESM。
// 覆盖：价格估算 / 签名护栏 / Shadow 存储与召回 / L1 入站 / L2 本地小切 /
// L3 阶段折叠与跨进程快照 / OpenCode 投影桥接与命令解析。
import { after, describe, test } from "node:test";
import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";

import {
  estimateRequestCost,
  normalizeHostCost,
  normalizeModelId,
  resolvePriceRates,
  resolvePricingCliff,
} from "../src/penro-rates.js";
import { appendOnlyReason, sessionPaused } from "../src/penro-route.js";
import { rememberOriginal, sha256, shadowRoot, verifyFold } from "../src/shadow.js";
import { recallShadow } from "../src/recall.js";
import { offloadToolResult, DEFAULT_INGRESS_EXCLUDED_TOOLS } from "../src/penro-ingress.js";
import {
  CARD_MARK,
  applyShadowGate,
  estimateTokens,
  isCard,
  isToolFailure,
  renderCut,
  resolvePressureTokens,
  resolveStartTokens,
  safeSliceEnd,
  safeSliceStart,
  selectCuts,
} from "../src/plan.js";
import { PenroSessionController, PAUSED } from "../src/penro-session.js";
import { inventoryContext } from "../src/penro-policy.js";
import { groupsOf, makeGrant } from "../src/penro-fold.js";
import {
  createEmptySessionState,
  deleteSessionState,
  loadSessionState,
  saveSessionState,
  sessionStatePath,
} from "../src/session-store.js";
import {
  applySessionProjectionToMessages,
  extractLastCompactionIndex,
  extractToolResultText,
  replaceContextToolResult,
  toPenroProjectionFromHistory,
  toPenroProjectionFromMessages,
} from "../src/projection.js";
import { parseLiveCompactCommand } from "../src/commands.js";
import { createLiveCompactContextTool } from "../src/context-tool.js";

const tempDirs = [];

function makeTempDir() {
  const dir = mkdtempSync(join(tmpdir(), "opencode-live-compact-core-"));
  tempDirs.push(dir);
  return dir;
}

// 让各模块的遥测日志（如 rememberOriginal 失败日志）落在临时目录内，避免污染真实状态目录。
const telemetryStateDir = makeTempDir();
const previousXdgStateHome = process.env.XDG_STATE_HOME;
process.env.XDG_STATE_HOME = telemetryStateDir;

after(() => {
  if (previousXdgStateHome === undefined) delete process.env.XDG_STATE_HOME;
  else process.env.XDG_STATE_HOME = previousXdgStateHome;
  for (const dir of tempDirs) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function assertClose(actual, expected, epsilon = 1e-9) {
  assert.ok(
    Math.abs(actual - expected) <= epsilon,
    `expected ${actual} to be within ${epsilon} of ${expected}`,
  );
}

function tempEnv(extra = {}) {
  return {
    XDG_STATE_HOME: join(telemetryStateDir, "xdg-state"),
    ...extra,
  };
}

// ===========================================================================
// 1. 价格与成本估算（penro-rates.js）
// ===========================================================================

describe("penro-rates: 模型卡与宿主价格归一化", () => {
  test("normalizeModelId 去掉 provider 前缀、[1m] 变体与快照日期后缀", () => {
    assert.equal(normalizeModelId("gateway/opencode-go/deepseek-v4.1-flash"), "deepseek-v4.1-flash");
    assert.equal(normalizeModelId("gemini-4-neon[1m]"), "gemini-4-neon");
    assert.equal(normalizeModelId("gpt-6.2-sol-2026-08-01"), "gpt-6.2-sol");
    assert.equal(normalizeModelId("gemini-4-neon-preview-09-01"), "gemini-4-neon");
    assert.equal(normalizeModelId(undefined), "");
  });

  test("normalizeHostCost 兼容 pi 扁平 / OpenCode cache 嵌套 / 数组三种格式", () => {
    assert.deepEqual(
      normalizeHostCost({ input: 4, output: 20, cache: { read: 0.4, write: 0.5 } }),
      { input: 4, cacheRead: 0.4, cacheWrite: 0.5, output: 20 },
    );
    assert.deepEqual(
      normalizeHostCost({ input: 2, output: 10, cacheRead: 0.2, cacheWrite: 0.3 }),
      { input: 2, cacheRead: 0.2, cacheWrite: 0.3, output: 10 },
    );
    assert.deepEqual(
      normalizeHostCost({ input: 5, output: 25, cachedInput: 0.5 }),
      { input: 5, cacheRead: 0.5, cacheWrite: 0, output: 25 },
    );
    assert.deepEqual(
      normalizeHostCost([3, 0.3, 15]),
      { input: 3, cacheRead: 0.3, cacheWrite: 0, output: 15 },
    );
    assert.equal(normalizeHostCost(undefined), undefined);
    assert.equal(normalizeHostCost(null), undefined);
    assert.equal(normalizeHostCost("4/0.4/20"), undefined);
    assert.equal(normalizeHostCost([1, 2]), undefined);
    assert.equal(normalizeHostCost([1, 2, Number.NaN]), undefined);
    assert.equal(normalizeHostCost({ input: 2, output: 10 }), undefined);
  });

  test("resolvePriceRates 按 explicit > 宿主 cost > 内置卡优先级解析", () => {
    const cost = { input: 4, output: 20, cache: { read: 0.4, write: 0.5 } };
    const explicit = [1, 0.5, 2];
    const withExplicit = resolvePriceRates("deepseek-v4.1-flash", explicit, cost);
    assert.deepEqual(withExplicit, explicit);
    assert.notStrictEqual(withExplicit, explicit);

    assert.deepEqual(resolvePriceRates("deepseek-v4.1-flash", undefined, cost), [4, 0.4, 20]);
    assert.deepEqual(
      resolvePriceRates("deepseek-v4.1-flash", undefined, { input: 5, output: 25, cacheRead: 0.5 }),
      [5, 0.5, 25],
    );
    assert.deepEqual(resolvePriceRates("deepseek-v4.1-flash", undefined, [3, 0.3, 15]), [3, 0.3, 15]);
  });

  test("resolvePriceRates 回落内置模型卡（deepseek / gemini / gpt）", () => {
    assert.deepEqual(resolvePriceRates("gateway/opencode-go/deepseek-v4.1-flash"), [0.15, 0.003, 0.6]);
    assert.deepEqual(resolvePriceRates("gemini-4-neon"), [3, 0.15, 15]);
    assert.deepEqual(resolvePriceRates("gpt-6.2-sol"), [2, 0.1, 10]);
    // 快照后缀归一化后仍命中内置卡。
    assert.deepEqual(resolvePriceRates("gemini-4-neon-2026-09-01"), [3, 0.15, 15]);
  });

  test("resolvePriceRates 未知模型走兜底 [10, 1, 50]", () => {
    assert.deepEqual(resolvePriceRates("totally-unknown-model"), [10, 1, 50]);
    // 家族代理（未列出的 GPT-6 变体）仍按家族卡估算。
    assert.deepEqual(resolvePriceRates("gpt-6.5-preview"), [2, 0.1, 10]);
  });

  test("全零 cost 或 cacheRead <= 0 被拒绝并回落模型卡", () => {
    assert.deepEqual(
      resolvePriceRates("deepseek-v4.1-flash", undefined, { input: 0, output: 0, cache: { read: 0, write: 0 } }),
      [0.15, 0.003, 0.6],
    );
    assert.deepEqual(
      resolvePriceRates("gemini-4-neon", undefined, { input: 4, output: 20, cache: { read: 0, write: 0 } }),
      [3, 0.15, 15],
    );
    assert.deepEqual(
      resolvePriceRates("gpt-6.2-sol", undefined, { input: 2, output: 10, cacheRead: -0.1 }),
      [2, 0.1, 10],
    );
    // cacheRead 大于 input 不符合缓存折扣语义，也回落模型卡。
    assert.deepEqual(
      resolvePriceRates("gpt-6.2-sol", undefined, { input: 0.1, output: 10, cacheRead: 0.5 }),
      [2, 0.1, 10],
    );
  });

  test("非法 explicit priceRates 抛出 Invalid priceRates", () => {
    assert.throws(() => resolvePriceRates("gpt-6.2-sol", [1, 2, 3]), /Invalid priceRates/);
    assert.throws(() => resolvePriceRates("gpt-6.2-sol", [1, 0, 3]), /Invalid priceRates/);
    assert.throws(() => resolvePriceRates("gpt-6.2-sol", [1, 0.5, -1]), /Invalid priceRates/);
    assert.throws(() => resolvePriceRates("gpt-6.2-sol", [1, 0.5]), /Invalid priceRates/);
  });

  test("resolvePricingCliff 返回对应模型的价格悬崖阈值", () => {
    assert.equal(resolvePricingCliff("gpt-6.2-sol"), 272000);
    assert.equal(resolvePricingCliff("claude-sonnet-4-6"), 200000);
    assert.equal(resolvePricingCliff("deepseek-v4.1-flash"), undefined);
  });
});

describe("penro-rates: estimateRequestCost 精确估算", () => {
  test("DeepSeek V4.1 Flash 费用精确计算（output + reasoning 相加）", () => {
    const cost = normalizeHostCost([0.15, 0.003, 0.6]);
    const total = estimateRequestCost(
      {
        input: 1_000_000,
        output: 300_000,
        reasoning: 200_000,
        cache: { read: 2_000_000, write: 0 },
      },
      cost,
    );
    // 0.15 + (0.3 + 0.2) * 0.6 + 2 * 0.003 = 0.456
    assertClose(total, 0.456);
  });

  test("Gemini 4 Neon 费用精确计算", () => {
    const cost = normalizeHostCost([3, 0.15, 15]);
    const total = estimateRequestCost(
      {
        input: 500_000,
        output: 50_000,
        reasoning: 100_000,
        cache: { read: 2_000_000, write: 0 },
      },
      cost,
    );
    // 0.5 * 3 + (0.05 + 0.1) * 15 + 2 * 0.15 = 1.5 + 2.25 + 0.3 = 4.05
    assertClose(total, 4.05);
  });

  test("支持扁平 cacheRead / cacheWrite 字段并计入 cacheWrite 费用", () => {
    const cost = { input: 2, output: 10, cache: { read: 0.2, write: 0.5 } };
    const total = estimateRequestCost(
      { input: 1_000_000, output: 0, cacheRead: 1_000_000, cacheWrite: 1_000_000 },
      cost,
    );
    // 2 + 0.2 + 0.5 = 2.7
    assertClose(total, 2.7);
  });

  test("非法 token 用量或缺失 modelCost 抛出错误", () => {
    const cost = { input: 1, output: 2, cache: { read: 0.1 } };
    assert.throws(() => estimateRequestCost(null, cost), /Invalid token usage/);
    assert.throws(() => estimateRequestCost({ input: -1 }, cost), /Invalid token usage/);
    assert.throws(() => estimateRequestCost({ input: "abc" }, cost), /Invalid token usage/);
    assert.throws(() => estimateRequestCost({ input: 10 }, undefined), /Invalid model cost/);
    assert.throws(() => estimateRequestCost({ input: 10 }, { output: 2 }), /Invalid model cost/);
  });
});

// ===========================================================================
// 2. 签名推理护栏（penro-route.js）
// ===========================================================================

describe("penro-route: appendOnlyReason 签名推理护栏", () => {
  const model = { id: "gateway/opencode-go/deepseek-v4.1-flash" };

  test("gateway reasoningField: reasoning_content 是明文推理，不被误判", () => {
    const messages = [
      {
        role: "assistant",
        content: [
          {
            type: "reasoning",
            text: "思考内容",
            providerMetadata: { gateway: { reasoningField: "reasoning_content" } },
          },
          { type: "text", text: "回答" },
        ],
      },
    ];
    assert.equal(appendOnlyReason("auto", model, messages), undefined);
    // 未包装的 { message } 形式同样不误判。
    assert.equal(appendOnlyReason("auto", model, [{ message: messages[0] }]), undefined);
  });

  test("检测 redacted_thinking / thoughtSignature / encryptedContent", () => {
    const redacted = [
      { role: "assistant", content: [{ type: "redacted_thinking", data: "opaque" }] },
    ];
    assert.equal(appendOnlyReason("auto", model, redacted), "protected-replay");

    const thought = [
      { role: "assistant", content: [{ type: "reasoning", text: "x", thoughtSignature: "sig" }] },
    ];
    assert.equal(appendOnlyReason("auto", model, thought), "protected-replay");

    const encrypted = [
      { role: "assistant", content: [{ type: "reasoning", text: "x", encryptedContent: "enc" }] },
    ];
    assert.equal(appendOnlyReason("auto", model, encrypted), "protected-replay");

    const metadataEncrypted = [
      {
        role: "assistant",
        content: [
          {
            type: "reasoning",
            text: "x",
            providerMetadata: { anthropic: { encryptedContent: "enc" } },
          },
        ],
      },
    ];
    assert.equal(appendOnlyReason("auto", model, metadataEncrypted), "protected-replay");
  });

  test("providerMetadata 里的签名键保护与显式假值豁免", () => {
    const signature = [
      {
        role: "assistant",
        content: [
          {
            type: "reasoning",
            text: "x",
            providerMetadata: { google: { thoughtSignature: "sig" } },
          },
        ],
      },
    ];
    assert.equal(appendOnlyReason("auto", model, signature), "protected-replay");

    const redactedFalse = [
      {
        role: "assistant",
        content: [
          {
            type: "reasoning",
            text: "x",
            providerMetadata: { redacted: false, signature: "" },
          },
        ],
      },
    ];
    assert.equal(appendOnlyReason("auto", model, redactedFalse), undefined);
  });

  test("mode: on 强制 append-only，mode: off 强制关闭", () => {
    assert.equal(appendOnlyReason("on", model, []), "forced");
    assert.equal(appendOnlyReason("on", model, undefined), "forced");

    const protectedMessages = [
      { role: "assistant", content: [{ type: "redacted_thinking", data: "opaque" }] },
    ];
    assert.equal(appendOnlyReason("off", model, protectedMessages), undefined);
    assert.equal(
      appendOnlyReason("off", { id: "gpt-6.2-sol", api: "openai-responses" }, protectedMessages),
      undefined,
    );
  });

  test("Responses 协议模型才命中 responses，需要 api/package 明确指向", () => {
    assert.equal(appendOnlyReason("auto", { id: "gpt-6.2-sol", api: "openai-responses" }, []), "responses");
    assert.equal(
      appendOnlyReason("auto", { id: "o3-mini", package: "openai-responses-api" }, []),
      "responses",
    );
    assert.equal(appendOnlyReason("auto", { id: "gpt-6.2-sol", api: "chat" }, []), undefined);
    assert.equal(appendOnlyReason("auto", { id: "deepseek-v4.1-flash", api: "responses" }, []), undefined);
  });

  test("sessionPaused 识别全局关闭、会话覆写关闭与冻结", () => {
    assert.equal(sessionPaused({}, { enabled: true }), false);
    assert.equal(sessionPaused({}, { enabled: false }), true);
    assert.equal(sessionPaused({ sessionOverrides: { enabled: false } }, { enabled: true }), true);
    assert.equal(sessionPaused({ sessionOverrides: { frozen: true } }, { enabled: true }), true);
  });
});

// ===========================================================================
// 3. Shadow 存储与召回（shadow.js + recall.js）
// ===========================================================================

describe("shadow + recall: 归档持久化与召回", () => {
  test("shadowRoot 解析 shadowDir > stateDir > ctx.paths > OpenCode 默认状态目录（忽略自定义 env）", () => {
    assert.equal(shadowRoot({ shadowDir: "/tmp/explicit-shadow" }), "/tmp/explicit-shadow");
    assert.equal(shadowRoot({ stateDir: "/tmp/state-dir" }), join("/tmp/state-dir", "shadow"));
    assert.equal(
      shadowRoot({ ctx: { paths: { state: "/tmp/ctx-state" } } }),
      join("/tmp/ctx-state", "live-compact", "shadow"),
    );
    assert.equal(
      shadowRoot({ env: { OPENCODE_LIVE_COMPACT_SHADOW: "/tmp/ignored", XDG_STATE_HOME: "/tmp/xdg-state" } }),
      join("/tmp/xdg-state", "opencode", "live-compact", "shadow"),
    );
  });

  test("rememberOriginal 存储 ingress / cut / fold 记录且幂等、篡改返回 mismatch", () => {
    const root = makeTempDir();
    const sessionId = "session-shadow-basic";

    const ingressId = "ingress:call_ingress_basic";
    const ingressText = "line one\nline two\nthird line";
    const stored = rememberOriginal(
      { targetId: ingressId, toolCallId: ingressId, toolName: "bash", text: ingressText, archiveKind: "ingress" },
      sessionId,
      root,
    );
    assert.equal(stored.status, "stored");
    assert.ok(existsSync(stored.path));

    const again = rememberOriginal(
      { targetId: ingressId, toolCallId: ingressId, toolName: "bash", text: ingressText, archiveKind: "ingress" },
      sessionId,
      root,
    );
    assert.equal(again.status, "exists");
    assert.equal(again.path, stored.path);

    const mismatch = rememberOriginal(
      {
        targetId: ingressId,
        toolCallId: ingressId,
        toolName: "bash",
        text: ingressText + "\nchanged",
        archiveKind: "ingress",
      },
      sessionId,
      root,
    );
    assert.equal(mismatch.status, "mismatch");

    const cut = rememberOriginal(
      { targetId: "call_cut_basic", toolCallId: "call_cut_basic", toolName: "bash", text: "cut body" },
      sessionId,
      root,
    );
    assert.equal(cut.status, "stored");

    const foldTarget = "fold:aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
    const fold = rememberOriginal(
      {
        targetId: foldTarget,
        toolCallId: foldTarget,
        toolName: "live_compact_context",
        text: JSON.stringify([{ role: "assistant", content: [{ type: "text", text: "fold body" }] }]),
        archiveKind: "fold",
      },
      sessionId,
      root,
    );
    assert.equal(fold.status, "stored");
  });

  test("recallShadow 支持 ingress 行号范围、cut 分页与 fold catalog", () => {
    const root = makeTempDir();
    const sessionId = "session-recall-1";

    const ingressText = Array.from({ length: 40 }, (_, i) => `archive line ${i + 1} needle-alpha-${i + 1}`).join("\n");
    rememberOriginal(
      {
        targetId: "ingress:call_recall_ingress",
        toolCallId: "ingress:call_recall_ingress",
        toolName: "bash",
        text: ingressText,
        archiveKind: "ingress",
      },
      sessionId,
      root,
    );

    const cutText = "cut line 1\ncut line 2\nneedle-beta\ncut line 4\ncut line 5\ncut line 6";
    rememberOriginal(
      { targetId: "call_recall_cut", toolCallId: "call_recall_cut", toolName: "bash", text: cutText },
      sessionId,
      root,
    );

    const foldTarget = "fold:11111111-2222-3333-4444-555555555555";
    rememberOriginal(
      {
        targetId: foldTarget,
        toolCallId: foldTarget,
        toolName: "live_compact_context",
        archiveKind: "fold",
        text: JSON.stringify([
          { role: "assistant", content: [{ type: "text", text: "fold transcript body needle-gamma" }] },
          {
            role: "toolResult",
            toolCallId: "call_recall_cut",
            toolName: "bash",
            content: [{ type: "text", text: "fold archive tail" }],
          },
        ]),
      },
      sessionId,
      root,
    );

    // ingress:<id>#L1-L5 行号范围
    const ranged = recallShadow({ toolCallId: "ingress:call_recall_ingress#L1-L5" }, sessionId, root);
    assert.equal(ranged.error, undefined);
    assert.equal(ranged.linesReturned, 5);
    assert.equal(ranged.offset, 1);
    assert.equal(ranged.truncated, true);
    assert.deepEqual(ranged.text.split("\n"), ingressText.split("\n").slice(0, 5));

    // 分页 offset / limit
    const paged = recallShadow({ toolCallId: "cut:call_recall_cut", offset: 2, limit: 2 }, sessionId, root);
    assert.equal(paged.error, undefined);
    assert.equal(paged.offset, 2);
    assert.equal(paged.linesReturned, 2);
    assert.equal(paged.text, "cut line 2\nneedle-beta");
    assert.equal(paged.truncated, true);

    // fold:<id> 取回 transcript
    const transcript = recallShadow({ toolCallId: foldTarget }, sessionId, root);
    assert.equal(transcript.error, undefined);
    assert.match(transcript.text, /fold transcript body needle-gamma/);

    // fold:<id>:catalog 取回目录（带行号跨度）
    const catalog = recallShadow({ toolCallId: `${foldTarget}:catalog` }, sessionId, root);
    assert.equal(catalog.error, undefined);
    assert.equal(catalog.toolCallId, foldTarget);
    assert.match(catalog.text, /assistant \[~\d+ tok\] → fold:11111111-2222-3333-4444-555555555555#L1-L\d+/);
    assert.ok(catalog.text.includes("fold:11111111-2222-3333-4444-555555555555#L"));
  });

  test("recallShadow 跨归档字面搜索与正则搜索", () => {
    const root = makeTempDir();
    const sessionId = "session-recall-search";

    rememberOriginal(
      {
        targetId: "ingress:call_search_ingress",
        toolCallId: "ingress:call_search_ingress",
        toolName: "bash",
        text: "alpha needle-one\nalpha needle-two",
        archiveKind: "ingress",
      },
      sessionId,
      root,
    );
    rememberOriginal(
      { targetId: "call_search_cut", toolCallId: "call_search_cut", toolName: "bash", text: "beta needle-three" },
      sessionId,
      root,
    );
    rememberOriginal(
      {
        targetId: "fold:22222222-3333-4444-5555-666666666666",
        toolCallId: "fold:22222222-3333-4444-5555-666666666666",
        toolName: "live_compact_context",
        archiveKind: "fold",
        text: JSON.stringify([{ role: "assistant", content: [{ type: "text", text: "gamma needle-four" }] }]),
      },
      sessionId,
      root,
    );

    const literal = recallShadow({ pattern: "needle-" }, sessionId, root);
    assert.equal(literal.hits.length, 3);
    const literalIds = new Set(literal.hits.map((hit) => hit.toolCallId));
    assert.equal(literalIds.has("ingress:call_search_ingress"), true);
    assert.equal(literalIds.has("call_search_cut"), true);
    assert.equal(literalIds.has("fold:22222222-3333-4444-5555-666666666666"), true);
    for (const hit of literal.hits) {
      assert.ok(hit.matchLines.length >= 1);
      assert.ok(hit.matchLines.every((line) => line.line >= 1 && typeof line.preview === "string"));
    }

    const regex = recallShadow({ pattern: "/needle-(one|four)/i" }, sessionId, root);
    assert.equal(regex.hits.length, 2);

    assert.match(recallShadow({ pattern: "/(/" }, sessionId, root).error, /无效的正则表达式/);
    assert.match(recallShadow({ pattern: "" }, sessionId, root).error, /pattern 必须为/);
    assert.match(
      recallShadow({ toolCallId: "cut:x", pattern: "x" }, sessionId, root).error,
      /请只指定 toolCallId 或 pattern 中的一项/,
    );
  });
});

// ===========================================================================
// 4. L1 入站归档（penro-ingress.js）
// ===========================================================================

function makeController({
  contextWindow = 200000,
  latestTokens = 1000,
  preset = "latest",
} = {}) {
  const controller = new PenroSessionController({ preset });
  controller.configure({
    modelRef: { providerID: "gateway", id: "deepseek-v4.1-flash" },
    modelInfo: {
      id: "deepseek-v4.1-flash",
      providerID: "gateway",
      limit: { context: contextWindow },
      cost: { input: 0.15, output: 0.6, cache: { read: 0.003, write: 0.15 } },
    },
    effectiveConfig: { preset, stageFold: true },
    latestTokens,
  });
  return controller;
}

function ingressArgs(overrides = {}) {
  const root = overrides.shadowPath ?? makeTempDir();
  const controller = overrides.controller ?? makeController();
  return {
    toolName: "bash",
    callId: "call_ingress_1",
    text: "",
    isError: false,
    input: { command: "run" },
    cwd: "/tmp",
    sessionId: "session-ingress",
    shadowPath: root,
    controller,
    effectiveConfig: { preset: "latest" },
    room: 50000,
    guarded: () => true,
    ...overrides,
  };
}

describe("penro-ingress: L1 入站归档", () => {
  const bigJson = (() => {
    const value = {
      meta: { name: "fixture" },
      items: Array.from({ length: 900 }, (_, i) => ({
        index: i,
        value: `payload-${i}`,
        nested: { ok: true },
      })),
    };
    const text = JSON.stringify(value);
    return text.length <= 200000 && text.length > 20000 ? text : text + " ".repeat(21000);
  })();

  const bigNdjson = Array.from({ length: 1200 }, (_, i) =>
    JSON.stringify({ id: i, name: `item-${i}`, status: "ok", payload: "x".repeat(20) }),
  ).join("\n");

  const bigLog = (() => {
    const lines = [];
    for (let i = 0; i < 1800; i++) {
      lines.push(`2026-01-01T00:00:00Z INFO step=${i} message=processing payload ${"x".repeat(20)}`);
    }
    lines[900] = "2026-01-01T00:00:00Z ERROR failed to connect";
    return lines.join("\n");
  })();

  test("大段 JSON 超过阈值时归档并生成结构化预览（含 shadow 指针）", () => {
    const root = makeTempDir();
    const controller = makeController();
    const result = offloadToolResult(
      ingressArgs({
        callId: "call_json_1",
        text: bigJson,
        shadowPath: root,
        controller,
      }),
    );
    assert.ok(result, "expected JSON payload to be offloaded");
    assert.equal(result.target, "ingress:call_json_1");
    assert.equal(result.reason, "threshold");
    assert.ok(result.preview.includes("[shadow:ingress:call_json_1]"));
    assert.match(result.preview, /JSON object keys: meta, items/);
    assert.ok(result.preview.includes("Live Compact ingress preview:"));
    assert.ok(result.savedTokens > 0);
    assert.ok(result.backupPath && existsSync(result.backupPath));
    assert.equal(controller.stats.offloads, 1);
    assert.equal(controller.pending.has("ingress:call_json_1"), true);

    const recalled = recallShadow(
      { toolCallId: "ingress:call_json_1#L1-L5" },
      "session-ingress",
      root,
    );
    assert.equal(recalled.error, undefined);
    // 单行超长 JSON 的取回被 MAX_TEXT (20000) 截断，但仍来自原始归档正文。
    assert.ok(recalled.text.startsWith(bigJson.slice(0, 1000)));
    assert.equal(recalled.text.length, 20000);
    assert.equal(recalled.truncated, true);
    assert.equal(recalled.linesReturned, 1);
  });

  test("大段 NDJSON 生成 NDJSON 结构化预览", () => {
    const root = makeTempDir();
    const controller = makeController();
    const result = offloadToolResult(
      ingressArgs({ callId: "call_ndjson_1", text: bigNdjson, shadowPath: root, controller }),
    );
    assert.ok(result);
    assert.equal(result.target, "ingress:call_ndjson_1");
    assert.ok(result.preview.includes("[shadow:ingress:call_ndjson_1]"));
    assert.match(result.preview, /NDJSON \(1200 records\) keys: id, name, status, payload/);
    assert.match(result.preview, /First: \{"id":0/);
    assert.match(result.preview, /Last: \{"id":1199/);
  });

  test("普通长日志生成摘录预览并标注首个错误行", () => {
    const root = makeTempDir();
    const controller = makeController();
    const result = offloadToolResult(
      ingressArgs({ callId: "call_log_1", text: bigLog, shadowPath: root, controller }),
    );
    assert.ok(result);
    assert.equal(result.target, "ingress:call_log_1");
    assert.ok(result.preview.includes("[shadow:ingress:call_log_1]"));
    assert.ok(result.preview.includes("[first error @ line 901]"));
    assert.ok(result.preview.includes("Live Compact ingress preview:"));
  });

  test("默认排除工具与配置追加的 ingressExcludedTools 均跳过", () => {
    const root = makeTempDir();
    const controller = makeController();
    for (const toolName of ["edit", "write", "live_compact_context", "live_compact_recall"]) {
      assert.ok(DEFAULT_INGRESS_EXCLUDED_TOOLS.includes(toolName));
      assert.equal(
        offloadToolResult(
          ingressArgs({
            toolName,
            callId: `call_excluded_${toolName}`,
            text: bigJson,
            shadowPath: root,
            controller,
          }),
        ),
        undefined,
      );
    }
    // 数组形式追加
    assert.equal(
      offloadToolResult(
        ingressArgs({
          toolName: "custom_tool",
          callId: "call_custom_1",
          text: bigJson,
          shadowPath: root,
          controller,
          effectiveConfig: { preset: "latest", ingressExcludedTools: ["custom_tool"] },
        }),
      ),
      undefined,
    );
    // { append: [...] } 形式追加
    assert.equal(
      offloadToolResult(
        ingressArgs({
          toolName: "custom_tool_two",
          callId: "call_custom_2",
          text: bigJson,
          shadowPath: root,
          controller,
          effectiveConfig: {
            preset: "latest",
            ingressExcludedTools: { append: ["custom_tool_two"] },
          },
        }),
      ),
      undefined,
    );
    // 未被追加排除的工具仍可归档
    const allowed = offloadToolResult(
      ingressArgs({
        toolName: "bash",
        callId: "call_allowed_1",
        text: bigJson,
        shadowPath: root,
        controller,
        effectiveConfig: { preset: "latest", ingressExcludedTools: ["custom_tool"] },
      }),
    );
    assert.ok(allowed);
  });

  test("访问 Shadow 路径自身的工具调用跳过", () => {
    const root = makeTempDir();
    const controller = makeController();
    assert.equal(
      offloadToolResult(
        ingressArgs({
          callId: "call_vault_path_1",
          text: bigJson,
          shadowPath: root,
          controller,
          input: { path: join(root, "v3") },
        }),
      ),
      undefined,
    );
    assert.equal(
      offloadToolResult(
        ingressArgs({
          callId: "call_vault_path_2",
          text: bigJson,
          shadowPath: root,
          controller,
          input: { command: `cat ${root}/v3/abc.txt` },
        }),
      ),
      undefined,
    );
    assert.equal(
      offloadToolResult(
        ingressArgs({
          toolName: "read",
          callId: "call_vault_path_3",
          text: bigJson,
          shadowPath: root,
          controller,
          input: { file_path: join(root, "v3", "x.txt") },
        }),
      ),
      undefined,
    );
  });

  test("短文本与 ingressOffload: false 均原样跳过", () => {
    const root = makeTempDir();
    const controller = makeController();
    assert.equal(
      offloadToolResult(ingressArgs({ callId: "call_short_1", text: "tiny", shadowPath: root, controller })),
      undefined,
    );
    assert.equal(
      offloadToolResult(
        ingressArgs({
          callId: "call_off_1",
          text: bigJson,
          shadowPath: root,
          controller,
          effectiveConfig: { preset: "latest", ingressOffload: false },
        }),
      ),
      undefined,
    );
    assert.equal(
      offloadToolResult(
        ingressArgs({
          callId: "call_disabled_1",
          text: bigJson,
          shadowPath: root,
          controller,
          effectiveConfig: { preset: "latest", enabled: false },
        }),
      ),
      undefined,
    );
  });
});

// ===========================================================================
// 5. L2 本地小切（plan.js）
// ===========================================================================

function cutEntriesFixture() {
  const entries = [
    { sourceId: "u1", message: { role: "user", content: [{ type: "text", text: "u1" }] } },
    {
      sourceId: "a1",
      message: {
        role: "assistant",
        content: [{ type: "toolCall", id: "c1", name: "bash", arguments: { command: "a" } }],
      },
    },
    {
      sourceId: "t1",
      message: {
        role: "toolResult",
        toolCallId: "c1",
        toolName: "bash",
        content: [{ type: "text", text: "A".repeat(8000) }],
      },
    },
    { sourceId: "u2", message: { role: "user", content: [{ type: "text", text: "u2" }] } },
    {
      sourceId: "a2",
      message: {
        role: "assistant",
        content: [{ type: "toolCall", id: "c2", name: "bash", arguments: { command: "b" } }],
      },
    },
    {
      sourceId: "t2",
      message: {
        role: "toolResult",
        toolCallId: "c2",
        toolName: "bash",
        content: [{ type: "text", text: "B".repeat(8000) }],
      },
    },
  ];
  entries.forEach((entry, index) => {
    entry.index = index;
  });
  return entries;
}

describe("plan: 本地小切阈值解析", () => {
  test("resolveStartTokens 支持 auto / 数字 / 百分比", () => {
    assert.equal(resolveStartTokens(200000, { localCutStartTokens: "auto" }), 48000);
    assert.equal(resolveStartTokens(100000, {}), 25000);
    assert.equal(resolveStartTokens(200000, { localCutStartTokens: 5000 }), 5000);
    assert.equal(resolveStartTokens(200000, { localCutStartTokens: "10%" }), 20000);
    assert.equal(resolveStartTokens(200000, { localCutStartTokens: ".5%" }), 1000);
    // 低于 CHUNK_MIN 的数字配置回落到 auto。
    assert.equal(resolveStartTokens(200000, { localCutStartTokens: 500 }), 48000);
    // 非法/缺失窗口兜底 URGENT_TOKENS。
    assert.equal(resolveStartTokens(undefined, { localCutStartTokens: "auto" }), 48000);
    assert.equal(resolveStartTokens(2000, {}), 1000);
  });

  test("resolvePressureTokens 支持 auto / 数字 / 百分比", () => {
    assert.equal(resolvePressureTokens(200000, 48000, {}), 170000);
    assert.equal(resolvePressureTokens(100000, 25000, {}), 75424);
    assert.equal(resolvePressureTokens(200000, 48000, { localCutPressureTokens: 150000 }), 150000);
    assert.equal(resolvePressureTokens(200000, 48000, { localCutPressureTokens: "90%" }), 180000);
    // 百分比低于起点时至少取起点。
    assert.equal(resolvePressureTokens(200000, 48000, { localCutPressureTokens: "10%" }), 48000);
    assert.equal(resolvePressureTokens(30000, 1000, {}), 5424);
    assert.equal(resolvePressureTokens(0, 48000, {}), Infinity);
    assert.equal(resolvePressureTokens(undefined, 48000, {}), Infinity);
  });
});

describe("plan: selectCuts 配置项行为", () => {
  const base = { localCutStartTokens: 1000 };

  test("localCutStartTokens 控制起始裁剪阈值", () => {
    const entries = cutEntriesFixture();
    assert.deepEqual(
      selectCuts(entries, {
        totalTokens: 5000,
        contextWindow: 200000,
        config: { localCutStartTokens: 6000, localCutGuardUserSpans: 0, localCutKeepRounds: 0 },
      }),
      [],
    );
    const cuts = selectCuts(entries, {
      totalTokens: 5000,
      contextWindow: 200000,
      config: { localCutStartTokens: 1000, localCutGuardUserSpans: 0, localCutKeepRounds: 0 },
    });
    assert.deepEqual(cuts.map((cut) => cut.targetId), ["t1", "t2"]);
  });

  test("localCutGuardUserSpans 保护最近用户跨度", () => {
    const entries = cutEntriesFixture();
    const guarded = selectCuts(entries, {
      totalTokens: 5000,
      contextWindow: 200000,
      config: { ...base, localCutGuardUserSpans: 1 },
    });
    assert.deepEqual(guarded.map((cut) => cut.targetId), ["t1"]);

    const unguarded = selectCuts(entries, {
      totalTokens: 5000,
      contextWindow: 200000,
      config: { ...base, localCutGuardUserSpans: 0, localCutKeepRounds: 0 },
    });
    assert.deepEqual(unguarded.map((cut) => cut.targetId), ["t1", "t2"]);
  });

  test("localCutKeepRounds 保留最近 N 个已完成轮次", () => {
    const entries = cutEntriesFixture();
    const keepOne = selectCuts(entries, {
      totalTokens: 5000,
      contextWindow: 200000,
      config: { ...base, localCutGuardUserSpans: 0, localCutKeepRounds: 1 },
    });
    assert.deepEqual(keepOne.map((cut) => cut.targetId), ["t1"]);

    const keepZero = selectCuts(entries, {
      totalTokens: 5000,
      contextWindow: 200000,
      config: { ...base, localCutGuardUserSpans: 0, localCutKeepRounds: 0 },
    });
    assert.deepEqual(keepZero.map((cut) => cut.targetId), ["t1", "t2"]);
  });

  test("localCutChunkMin 过滤小块结果", () => {
    const entries = [
      { sourceId: "u1", message: { role: "user", content: [{ type: "text", text: "u1" }] } },
      {
        sourceId: "a1",
        message: { role: "assistant", content: [{ type: "toolCall", id: "c1", name: "bash", arguments: {} }] },
      },
      {
        sourceId: "t1",
        message: {
          role: "toolResult",
          toolCallId: "c1",
          toolName: "bash",
          content: [{ type: "text", text: "x".repeat(3000) }], // ~750 tokens
        },
      },
    ];
    entries.forEach((entry, index) => {
      entry.index = index;
    });
    const defaultChunk = selectCuts(entries, {
      totalTokens: 5000,
      contextWindow: 200000,
      config: { ...base, localCutGuardUserSpans: 0, localCutKeepRounds: 0 },
    });
    assert.deepEqual(defaultChunk, []);
    const lowered = selectCuts(entries, {
      totalTokens: 5000,
      contextWindow: 200000,
      config: { ...base, localCutGuardUserSpans: 0, localCutKeepRounds: 0, localCutChunkMin: 200 },
    });
    assert.deepEqual(lowered.map((cut) => cut.targetId), ["t1"]);
  });

  test("localCutCutFailed 控制失败结果是否可切（含 localCutFailedMin）", () => {
    const entries = [
      { sourceId: "u1", message: { role: "user", content: [{ type: "text", text: "u1" }] } },
      {
        sourceId: "a1",
        message: { role: "assistant", content: [{ type: "toolCall", id: "c1", name: "bash", arguments: {} }] },
      },
      {
        sourceId: "t1",
        message: {
          role: "toolResult",
          toolCallId: "c1",
          toolName: "bash",
          isError: true,
          content: [
            {
              type: "text",
              text:
                "[stderr]\n" +
                Array.from({ length: 220 }, (_, i) => "detail line " + i + " " + "e".repeat(30)).join("\n"),
            },
          ],
        },
      },
    ];
    entries.forEach((entry, index) => {
      entry.index = index;
    });
    const skipped = selectCuts(entries, {
      totalTokens: 5000,
      contextWindow: 200000,
      config: { ...base, localCutGuardUserSpans: 0, localCutKeepRounds: 0 },
    });
    assert.deepEqual(skipped, []);

    const tooSmallFailed = selectCuts(entries, {
      totalTokens: 5000,
      contextWindow: 200000,
      config: {
        ...base,
        localCutGuardUserSpans: 0,
        localCutKeepRounds: 0,
        localCutCutFailed: true,
        localCutFailedMin: 5000,
      },
    });
    assert.deepEqual(tooSmallFailed, []);

    const cut = selectCuts(entries, {
      totalTokens: 5000,
      contextWindow: 200000,
      config: {
        ...base,
        localCutGuardUserSpans: 0,
        localCutKeepRounds: 0,
        localCutCutFailed: true,
        localCutFailedMin: 500,
      },
    });
    assert.deepEqual(cut.map((item) => item.targetId), ["t1"]);
    assert.equal(cut[0].isError, true);
  });

  test("totalTokens 达到 BIG_GATE 或未达阈值时不切", () => {
    const entries = cutEntriesFixture();
    assert.deepEqual(
      selectCuts(entries, {
        totalTokens: 650000,
        contextWindow: 200000,
        config: { ...base, localCutGuardUserSpans: 0 },
      }),
      [],
    );
    assert.deepEqual(
      selectCuts(entries, {
        totalTokens: 500,
        contextWindow: 200000,
        config: { ...base, localCutGuardUserSpans: 0 },
      }),
      [],
    );
  });

  test("renderCut 产出 spine-checkpoint 卡片与 live_compact_context read cut 指引", () => {
    const text = "line1\nline2\nline3\nline4\n".repeat(500);
    const tokens = estimateTokens(text);
    const cut = renderCut(
      {
        targetId: "t-card",
        toolCallId: "c-card",
        toolName: "bash",
        text,
        tokens,
        isError: false,
        pointer: false,
        callArguments: { command: "echo" },
        images: [{ type: "image", data: "abc" }],
      },
      "/tmp/backup.txt",
      { recallEnabled: true },
    );
    assert.ok(cut);
    assert.ok(cut.cardText.startsWith(`${CARD_MARK}\n`));
    assert.ok(isCard([{ type: "text", text: cut.cardText }]));
    assert.ok(cut.cardText.includes("live_compact_context read cut:c-card"));
    assert.ok(cut.cardText.includes("工具 bash 的长结果"));
    assert.equal(cut.replacementContent.length, 2);
    assert.deepEqual(cut.replacementContent[0], { type: "image", data: "abc" });
    assert.equal(cut.replacementContent[1].type, "text");
    assert.equal(cut.replacementContent[1].text, cut.cardText);
    assert.ok(cut.cardTokens > 0 && cut.tokens - cut.cardTokens >= 200);
  });

  test("renderCut 节省不足时返回 null；未启用召回时回退到文件路径指引", () => {
    const small = renderCut(
      {
        targetId: "t-small",
        toolCallId: "c-small",
        toolName: "bash",
        text: "tiny",
        tokens: 1,
        isError: false,
        images: [],
      },
      "/tmp/backup.txt",
      { recallEnabled: true },
    );
    assert.equal(small, null);

    const text = "x".repeat(8000);
    const noRecall = renderCut(
      {
        targetId: "t-file",
        toolCallId: "c-file",
        toolName: "bash",
        text,
        tokens: estimateTokens(text),
        isError: false,
        images: [],
      },
      "/tmp/backup.txt",
      { recallEnabled: false },
    );
    assert.ok(noRecall);
    assert.ok(noRecall.cardText.includes('原文备份："/tmp/backup.txt"'));
    assert.equal(noRecall.cardText.includes("live_compact_context read cut:"), false);
  });
});

// ===========================================================================
// 6. L3 阶段折叠与跨进程快照
// ===========================================================================

const foldAssistantItem = (sourceId, callId, name = "bash", args = { command: "cat" }) => ({
  sourceId,
  message: {
    role: "assistant",
    content: [{ type: "toolCall", id: callId, name, arguments: args }],
    stopReason: "stop",
  },
});

const foldToolItem = (sourceId, callId, text, name = "bash", extra = {}) => ({
  sourceId,
  message: {
    role: "toolResult",
    toolCallId: callId,
    toolName: name,
    content: [{ type: "text", text }],
    ...extra,
  },
});

const foldUserItem = (sourceId, text) => ({
  sourceId,
  message: { role: "user", content: [{ type: "text", text }] },
});

function foldNoticeItems() {
  return [
    foldAssistantItem("asst-1", "c1"),
    foldToolItem("tool-1", "c1", "A".repeat(12000)),
    foldAssistantItem("asst-2", "c2"),
    foldToolItem("tool-2", "c2", "B".repeat(12000)),
    foldUserItem("user-1", "latest request"),
  ];
}

function foldSoloItem(sourceId, callId, extraCalls = []) {
  return {
    sourceId,
    message: {
      role: "assistant",
      content: [
        {
          type: "toolCall",
          id: callId,
          name: "live_compact_context",
          arguments: { action: "fold" },
        },
        ...extraCalls,
      ],
      stopReason: "stop",
    },
  };
}

function makeFoldController({ contextWindow = 20000, latestTokens = 9000 } = {}) {
  const controller = new PenroSessionController({ preset: "latest" });
  controller.configure({
    modelRef: { providerID: "gateway", id: "deepseek-v4.1-flash" },
    modelInfo: {
      id: "deepseek-v4.1-flash",
      providerID: "gateway",
      limit: { context: contextWindow },
      cost: { input: 0.15, output: 0.6, cache: { read: 0.003, write: 0.15 } },
    },
    effectiveConfig: { preset: "latest", stageFold: true },
    latestTokens,
  });
  return controller;
}

describe("penro-fold: groupsOf / makeGrant / commitFoldNow", () => {
  test("groupsOf 划分 user / work / summary / maintenance 且正确标记 complete", () => {
    const summaryText =
      "阶段摘要\n[shadow:fold:11111111-2222-3333-4444-555555555555]\n<penro_directory>\n- fold:x:catalog\n</penro_directory>";
    const items = [
      foldUserItem("user-1", "hello"),
      foldAssistantItem("asst-1", "c1"),
      foldToolItem("tool-1", "c1", "x".repeat(4000)),
      {
        sourceId: "asst-summary",
        message: { role: "assistant", content: [{ type: "text", text: summaryText }], stopReason: "stop" },
      },
      foldAssistantItem("asst-maint", "maint-1", "live_compact_context"),
      foldToolItem("tool-maint", "maint-1", "ok", "live_compact_context"),
      foldAssistantItem("asst-incomplete", "c9"),
      {
        sourceId: "asst-bad",
        message: {
          role: "assistant",
          content: [{ type: "toolCall", id: "c10", name: "bash", arguments: {} }],
          stopReason: "error",
        },
      },
      foldToolItem("tool-bad", "c10", "x"),
    ];
    const groups = groupsOf(items);
    assert.equal(groups.length, 6);

    assert.equal(groups[0].kind, "user");
    assert.equal(groups[0].id, "ruser-1");

    assert.equal(groups[1].kind, "work");
    assert.equal(groups[1].id, "rasst-1");
    assert.equal(groups[1].complete, true);
    assert.deepEqual(groups[1].ids, ["asst-1", "tool-1"]);
    assert.equal(groups[1].maintenance, false);
    assert.equal(groups[1].archivable, true);
    assert.ok(groups[1].archiveBytes > 0);
    assert.ok(groups[1].tokens > 0);

    assert.equal(groups[2].kind, "summary");
    assert.equal(groups[2].id, "xasst-summary");
    assert.equal(groups[2].complete, true);

    assert.equal(groups[3].kind, "work");
    assert.equal(groups[3].maintenance, true);
    assert.equal(groups[3].complete, true);
    assert.equal(groups[3].archivable, undefined);

    // 缺少 toolResult 的 assistant 分组不完整。
    assert.equal(groups[4].id, "rasst-incomplete");
    assert.equal(groups[4].complete, false);
    assert.equal(groups[4].archiveBytes, undefined);

    // bad stopReason 同样不完整，但仍会吸收紧随其后的 toolResult 且保持 complete=false。
    assert.equal(groups[5].id, "rasst-bad");
    assert.equal(groups[5].kind, "work");
    assert.deepEqual(groups[5].ids, ["asst-bad", "tool-bad"]);
    assert.equal(groups[5].complete, false);
    assert.equal(groups[5].archiveBytes, undefined);
  });

  test("makeGrant 生成包含 ranges / spans / blocks / notice 的授权", () => {
    const controller = makeFoldController();
    const groups = groupsOf(foldNoticeItems());
    const decision = controller.policy.decide(groups, 9000, { deferNotice: true });
    assert.equal(decision.shouldNotify, true);
    assert.equal(decision.urgent, true);

    const grant = makeGrant(groups, decision, controller.tier, undefined, undefined, controller.policy.est);
    assert.ok(grant);
    assert.equal(grant.user, "ruser-1");
    assert.equal(grant.preset, "latest");
    assert.ok(!grant.revisionOnly);
    assert.ok(grant.relief > 0);
    assert.ok(grant.notice.includes("<live_compact_notice>"));
    assert.ok(grant.notice.includes("Completed ranges: r1..r2"));
    assert.equal(grant.notice.includes("rasst-1"), false, "notice 不应直接暴露原始高熵 ID");
    assert.ok(grant.aliases instanceof Map);
    assert.equal(grant.aliases.get("r1"), "rasst-1");
    assert.equal(grant.aliases.get("r2"), "rasst-2");
    assert.equal(grant.displayIds.get("rasst-1"), "r1");
    assert.equal(grant.displayIds.get("rasst-2"), "r2");
    assert.equal(grant.ranges.length, 1);
    assert.equal(grant.ranges[0].startId, "rasst-1");
    assert.equal(grant.ranges[0].endId, "rasst-2");
    assert.ok(grant.spans instanceof Map);
    assert.equal(grant.spans.size, 2);
    assert.equal(grant.spans.has("rasst-1"), true);
    assert.equal(grant.spans.has("rasst-2"), true);
    assert.ok(grant.blocks instanceof Map);
    assert.equal(grant.blocks.get("rasst-1"), 0);
    assert.equal(grant.blocks.get("rasst-2"), 0);
    assert.deepEqual([...grant.decision.authorizedIds].sort(), ["rasst-1", "rasst-2"]);
  });

  test("commitFoldNow 生成带 <penro_directory> 的摘要并归档 Shadow", () => {
    const root = makeTempDir();
    const shadowPath = join(root, "shadow");
    const sessionId = "session-fold-commit";
    const controller = makeFoldController();
    const items = foldNoticeItems();
    const notice = controller.notice(items);
    assert.ok(notice && notice.includes("<live_compact_notice>"));
    assert.ok(controller.grant);

    const soloItems = [...items, foldSoloItem("solo-1", "call_fold_1")];
    const result = controller.commitFoldNow(
      "call_fold_1",
      [{ start_id: "rasst-1", end_id: "rasst-2", text: "Stage one summary: finished setup." }],
      soloItems,
      { sessionId, shadowPath },
    );

    assert.equal(result.receipt.boundary, "immediate");
    assert.equal(result.receipt.queued.length, 1);
    assert.equal(result.foldRecords.length, 1);
    const record = result.foldRecords[0];
    assert.match(record.target, /^fold:[a-f0-9-]+$/);
    assert.equal(record.id, record.target);
    assert.match(record.checksum, /^[0-9a-f]{64}$/);
    assert.equal(record.firstSourceId, "asst-1");
    assert.deepEqual(record.coveredSourceIds, ["asst-1", "tool-1", "asst-2", "tool-2"]);
    assert.deepEqual(record.coveredGroupIds, ["rasst-1", "rasst-2"]);
    assert.equal(record.callId, "call_fold_1");
    assert.equal(record.deleteOnly, false);
    assert.ok(record.summaryText.startsWith("Stage one summary: finished setup."));
    assert.ok(record.summaryText.includes("<penro_directory>"));
    assert.ok(record.summaryText.includes("</penro_directory>"));
    assert.ok(record.summaryText.includes(`[shadow:fold:${record.target.slice("fold:".length)}]`) || record.summaryText.includes("[shadow:fold:"));
    assert.ok(record.summaryText.includes("Earlier stage") === false);
    assert.ok(result.savedTokens > 0);
    assert.equal(controller.stats.folds, 1);
    assert.ok(controller.stats.saved > 0);
    assert.equal(controller.grant, undefined);

    // Shadow 归档可被 recall 读回（catalog 与 transcript）
    const catalog = recallShadow({ toolCallId: `${record.target}:catalog` }, sessionId, shadowPath);
    assert.equal(catalog.error, undefined);
    assert.match(catalog.text, /assistant \[~\d+ tok\]/);
    assert.match(catalog.text, /toolResult c1/);
    const transcript = recallShadow({ toolCallId: record.target }, sessionId, shadowPath);
    assert.equal(transcript.error, undefined);
    assert.match(transcript.text, /A{50}/);
  });

  test("违反 solo-call 或无有效 grant 时拒绝并累计 strikes", () => {
    const controller = new PenroSessionController({ preset: "latest" });
    const items = foldNoticeItems();

    // 1) 非 solo 调用（多个工具调用）=> "Fold must be called alone"，strikes 1。
    const multiCallItems = [
      ...items,
      foldSoloItem("solo-bad", "call_multi_1", [
        { type: "toolCall", id: "extra_1", name: "bash", arguments: {} },
      ]),
    ];
    assert.throws(
      () => controller.commitFoldNow("call_multi_1", [{ start_id: "rasst-1", text: "x" }], multiCallItems, {}),
      /Fold must be called alone/,
    );
    assert.equal(controller.strikes, 1);
    assert.equal(controller.consecutive, 1);
    assert.equal(controller.paused, false);

    // 2) 合法 solo 调用但没有当前 fold notice/grant => "No current fold notice"，strikes 2 => paused。
    const soloItems = [...items, foldSoloItem("solo-ok", "call_no_grant_1")];
    assert.throws(
      () => controller.commitFoldNow("call_no_grant_1", [{ start_id: "rasst-1", text: "x" }], soloItems, {}),
      /No current fold notice/,
    );
    assert.equal(controller.strikes, 2);
    assert.equal(controller.consecutive, 2);
    assert.equal(controller.paused, true);
    assert.equal(controller.foldPaused(), true);

    // paused 后直接返回 PAUSED
    assert.throws(
      () => controller.commitFoldNow("call_no_grant_1", [{ start_id: "rasst-1", text: "x" }], soloItems, {}),
      new RegExp(PAUSED.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")),
    );
  });

  test("区分无 notice 与上下文变化错误，并在 fold_rejected 日志中记录 reason", () => {
    const logs = [];
    const controller = new PenroSessionController(
      { preset: "latest", stageFold: true, foldConservatism: 1, activeWorkHysteresis: 1 },
      (rec) => logs.push(rec),
    );
    controller.configure({
      modelRef: { providerID: "gateway", id: "deepseek-v4.1-flash" },
      modelInfo: { limit: { context: 10000, output: 2000 }, cost: [{ input: 0.15, output: 0.6, cache: { read: 0.003, write: 0 } }] },
      effectiveConfig: { preset: "latest", stageFold: true, foldConservatism: 1, activeWorkHysteresis: 1, reserveTokens: 2000 },
      latestTokens: 8500,
    });
    const items = foldNoticeItems();

    // 1) 无 notice 时报错区分，日志记录 reason
    const soloNoGrant = [...items, foldSoloItem("solo-ng", "call_ng")];
    assert.throws(
      () => controller.commitFoldNow("call_ng", [{ start_id: "rasst-1", text: "x" }], soloNoGrant, {}),
      /No current fold notice\. Only call live_compact_context/,
    );
    const rej1 = logs.filter((r) => r.event === "fold_rejected").at(-1);
    assert.ok(rej1 && /No current fold notice/.test(rej1.reason));

    // 2) 有 notice，但提交前上下文发生变化 => 明确报 context changed，而非笼统无 notice
    controller.resetRejections();
    assert.ok(controller.notice(items));
    assert.ok(controller.grant);
    const driftedItems = [
      ...items,
      { index: items.length, sourceId: "u-extra", message: { role: "user", content: [{ type: "text", text: "extra turn" }] } },
      foldSoloItem("solo-drift", "call_drift"),
    ];
    assert.throws(
      () => controller.commitFoldNow("call_drift", [{ start_id: "rasst-1", text: "x" }], driftedItems, {}),
      /Fold notice expired because context changed since notice/,
    );
    const rej2 = logs.filter((r) => r.event === "fold_rejected").at(-1);
    assert.ok(rej2 && /context changed/.test(rej2.reason));
  });

  test("长高熵消息 ID 在 notice 中映射为低熵短句柄，跨快照恢复后仍可正常 fold", () => {
    const root = makeTempDir();
    const shadowPath = join(root, "shadow");
    const sessionId = "session-short-handle";
    const controller = makeFoldController();
    const longId1 = "msg_2bd6d932c00139Mv3XRVlNOzWU";
    const longId2 = "msg_2bd727f0b001rd8fxSn3WvvyYQ";
    const longId3 = "msg_2bd729f39001NeG4lbwJf0MM0e";
    const big1 = "X".repeat(12000);
    const big2 = "Y".repeat(12000);
    const items = [
      { index: 0, sourceId: "msg_2bcf5f096001X6QYbLJ1x6FIcC", message: { role: "user", content: [{ type: "text", text: "go" }] } },
      { index: 1, sourceId: longId1, message: { role: "assistant", stopReason: "stop", content: [{ type: "toolCall", id: "c1", name: "read", arguments: { path: "a" } }] } },
      { index: 2, sourceId: "tool:c1", message: { role: "toolResult", toolCallId: "c1", toolName: "read", content: [{ type: "text", text: big1 }], isError: false } },
      { index: 3, sourceId: longId2, message: { role: "assistant", stopReason: "stop", content: [{ type: "toolCall", id: "c2", name: "read", arguments: { path: "b" } }] } },
      { index: 4, sourceId: "tool:c2", message: { role: "toolResult", toolCallId: "c2", toolName: "read", content: [{ type: "text", text: big2 }], isError: false } },
      { index: 5, sourceId: longId3, message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "done" }] } },
    ];

    const notice = controller.notice(items);
    assert.ok(notice && notice.includes("<live_compact_notice>"));
    assert.ok(notice.includes("Completed ranges: r2..r3"), `notice 应使用短句柄，实际: ${notice}`);
    assert.equal(notice.includes(longId1), false, "notice 不应出现 30 位高熵消息 ID");
    assert.equal(notice.includes(longId2), false, "notice 不应出现 30 位高熵消息 ID");
    assert.equal(notice.includes(longId3), false, "Protected tail 也不应出现 30 位高熵消息 ID");

    // 跨进程快照序列化与恢复后，短句柄映射必须完整保留
    const restored = PenroSessionController.fromSnapshot(controller.toSnapshot(), { preset: "latest", stageFold: true });
    assert.equal(restored.grant.aliases.get("r2"), "r" + longId1);
    assert.equal(restored.grant.aliases.get("r3"), "r" + longId2);

    const soloItems = [...items, foldSoloItem("msg_fold_solo", "call_fold_short")];
    const result = restored.commitFoldNow(
      "call_fold_short",
      [{ start_id: "r2", end_id: "r3", text: "Folded via short low-entropy handles." }],
      soloItems,
      { sessionId, shadowPath },
    );
    assert.equal(result.foldRecords.length, 1);
    assert.equal(result.foldRecords[0].firstSourceId, longId1);
    assert.deepEqual(result.foldRecords[0].coveredGroupIds, ["r" + longId1, "r" + longId2]);
  });

  test("标准 preset 下允许无害的 correction:false / override:false，仅拒绝 true 或非布尔值，并提示具体原因", () => {
    const root = makeTempDir();
    const shadowPath = join(root, "shadow");
    const sessionId = "session-correction-false";
    const items = foldNoticeItems();

    // 1) correction: false / override: false 在 preset="latest" 下应视为未启用，正常通过
    const c1 = makeFoldController();
    assert.ok(c1.notice(items));
    const solo1 = [...items, foldSoloItem("solo-cfalse", "call_cfalse")];
    const ok = c1.commitFoldNow(
      "call_cfalse",
      [{ start_id: "r1", end_id: "r2", text: "Summary with explicit false flags.", correction: false, override: false }],
      solo1,
      { sessionId, shadowPath },
    );
    assert.equal(ok.foldRecords.length, 1);

    // 2) correction: true 在 preset="latest" 下给出可行动错误并提示 retry notice
    const c2 = makeFoldController();
    assert.ok(c2.notice(items));
    const solo2 = [...items, foldSoloItem("solo-ctrue", "call_ctrue")];
    assert.throws(
      () =>
        c2.commitFoldNow(
          "call_ctrue",
          [{ start_id: "r1", end_id: "r2", text: "Summary.", correction: true }],
          solo2,
          { sessionId, shadowPath },
        ),
      /"correction: true" is only supported when preset="experimental".*retry <live_compact_notice>/,
    );
    assert.equal(c2.followUp?.kind, "retry");
    assert.equal(c2.followUp?.minStep, c2.steps);
    assert.equal(c2.followUp?.step, c2.steps + 1);

    // 3) 非法额外字段明确列出键名
    const c3 = makeFoldController();
    assert.ok(c3.notice(items));
    const solo3 = [...items, foldSoloItem("solo-extra", "call_extra")];
    assert.throws(
      () =>
        c3.commitFoldNow(
          "call_extra",
          [{ start_id: "r1", end_id: "r2", text: "Summary.", foo: 1 }],
          solo3,
          { sessionId, shadowPath },
        ),
      /Invalid change keys \(foo\)/,
    );
  });

  test("live_compact_context schema、参数报错与 [shadow:...] 包装目标规范化", async () => {
    const root = makeTempDir();
    const sessionId = "session-tool-ergonomics";
    rememberOriginal(
      { targetId: "ingress:call_wrap_1", toolCallId: "ingress:call_wrap_1", toolName: "shell", text: "alpha\nbeta\ngamma", archiveKind: "ingress" },
      sessionId,
      root,
    );

    // recallShadow 容忍完整复制 [shadow:ingress:...] 标记
    const wrapped = recallShadow({ toolCallId: "[shadow:ingress:call_wrap_1]" }, sessionId, root);
    assert.equal(wrapped.error, undefined);
    assert.ok(wrapped.text.includes("beta"));

    const wrappedRange = recallShadow({ toolCallId: "[shadow:ingress:call_wrap_1]#L2-L2" }, sessionId, root);
    assert.equal(wrappedRange.error, undefined);
    assert.equal(wrappedRange.text, "beta");

    const missing = recallShadow({ toolCallId: "ingress:call_nonexistent" }, sessionId, root);
    assert.match(missing.error, /target="ingress:call_nonexistent".*fold:index/);

    const tool = createLiveCompactContextTool(async () => ({
      sessionId,
      state: {},
      controller: null,
      items: [],
      effectiveConfig: { stageFold: true },
      shadowPath: root,
      groupsOf,
    }));

    // schema 中仅暴露 4 个主 action（不再把重复别名 replace 放到 schema enum 干扰模型）
    assert.deepEqual(tool.input.properties.action.enum, ["read", "find", "fold", "status"]);
    assert.match(tool.description, /action="read"/);
    assert.match(tool.description, /action="fold"/);

    await assert.rejects(
      () => tool.execute({ action: "read" }, { sessionID: sessionId }),
      /action="read" requires "target"/,
    );
    await assert.rejects(
      () => tool.execute({ action: "find" }, { sessionID: sessionId }),
      /action="find" requires "query"/,
    );
    await assert.rejects(
      () => tool.execute({ action: "find", target: "ingress:call_wrap_1", queries: ["a", "b"] }, { sessionID: sessionId }),
      /action="find" with "target" requires "query"/,
    );
    // find + target + 单元素 queries 兜底成功
    const singleFallback = await tool.execute(
      { action: "find", target: "ingress:call_wrap_1", queries: ["beta"] },
      { sessionID: sessionId },
    );
    assert.ok(singleFallback.content.includes("beta"));
  });
});

describe("penro-session: 跨进程快照", () => {
  test("toSnapshot / fromSnapshot 完整保留 steps、latest、stats、grant 与 policy 估计器状态", () => {
    const controller = makeFoldController();
    controller.observeStepUsage({ input: 9000, output: 300, cached: 1000, estimatedCost: 0.0123 });
    const items = foldNoticeItems();
    assert.ok(controller.notice(items));
    assert.ok(controller.grant);

    controller.recordOffload("cut:tool-x", 500, "/tmp/x.txt");
    controller.policy.onReuseObserved(6, false);
    controller.policy.onReuseObserved(4, true);
    controller.policy.onOffloadOutcome(true);
    controller.policy.onSurfaceDelta(-500);

    const snapshot = controller.toSnapshot();
    assert.equal(snapshot.steps, 1);
    assert.equal(snapshot.latest, 9000);
    assert.deepEqual(snapshot.stats, controller.stats);
    assert.equal(Array.isArray(snapshot.grant.spans), true);
    assert.equal(Array.isArray(snapshot.grant.blocks), true);
    assert.equal(snapshot.pending.length, 1);

    // 模拟跨进程：JSON 序列化后再恢复。
    const cloned = JSON.parse(JSON.stringify(snapshot));
    const logs = [];
    const restored = PenroSessionController.fromSnapshot(cloned, {}, (entry) => logs.push(entry));
    assert.deepEqual(logs, []);

    assert.equal(restored.steps, 1);
    assert.equal(restored.latest, 9000);
    assert.deepEqual(restored.stats, controller.stats);
    assert.equal(restored.window, controller.window);
    assert.equal(restored.reserve, controller.reserve);
    assert.equal(restored.room, controller.room);
    assert.deepEqual(restored.rates, controller.rates);
    assert.deepEqual(restored.tier, controller.tier);

    // pending offload 状态保留
    assert.ok(restored.pending instanceof Map);
    assert.equal(restored.pending.size, 1);
    assert.equal(restored.pending.has("cut:tool-x"), true);
    assert.equal(restored.pending.get("cut:tool-x").step, controller.pending.get("cut:tool-x").step);
    assert.equal(restored.pending.get("cut:tool-x").file, "x.txt");

    // grant 及 Map 字段完整还原
    assert.ok(restored.grant);
    assert.equal(restored.grant.key, controller.grant.key);
    assert.equal(restored.grant.relief, controller.grant.relief);
    assert.equal(restored.grant.user, controller.grant.user);
    assert.equal(restored.grant.preset, controller.grant.preset);
    assert.equal(restored.grant.notice, controller.grant.notice);
    assert.equal(restored.grant.bypass, controller.grant.bypass);
    assert.equal(restored.grant.retry, controller.grant.retry);
    assert.deepEqual(restored.grant.ranges, controller.grant.ranges);
    assert.deepEqual(
      JSON.parse(JSON.stringify(restored.grant.decision)),
      JSON.parse(JSON.stringify(controller.grant.decision)),
    );
    assert.ok(restored.grant.spans instanceof Map);
    assert.deepEqual([...restored.grant.spans.entries()], [...controller.grant.spans.entries()]);
    assert.ok(restored.grant.blocks instanceof Map);
    assert.deepEqual([...restored.grant.blocks.entries()], [...controller.grant.blocks.entries()]);

    // policy 估计器与状态字段完整还原
    assert.ok(restored.policy);
    assert.deepEqual(restored.policy.cfg.rates, controller.policy.cfg.rates);
    assert.equal(restored.policy.settings.preset, controller.policy.settings.preset);
    assert.equal(restored.policy.settings.lambda, controller.policy.settings.lambda);
    assert.equal(
      restored.policy.settings.activeWorkHysteresis,
      controller.policy.settings.activeWorkHysteresis,
    );
    const estimatorFields = [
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
      "prevLatest",
      "paper",
      "experimental",
      "missedThisTurn",
    ];
    for (const field of estimatorFields) {
      assert.equal(
        restored.policy.est[field],
        controller.policy.est[field],
        `estimator field ${field} should round-trip`,
      );
    }
    assert.deepEqual(restored.policy.est.deltas, controller.policy.est.deltas);
    for (const field of [
      "rentDone",
      "rentActive",
      "rentSummary",
      "rentMixed",
      "justCompacted",
      "activeSplitUnlocked",
      "foldAuthorized",
      "foldOnlyLatch",
      "lastUrgentHeadroom",
      "lastCliffHeadroom",
      "emergencyTailCount",
    ]) {
      assert.equal(
        restored.policy[field],
        controller.policy[field],
        `policy field ${field} should round-trip`,
      );
    }
    assert.equal(restored.policy.getReuseTau(), controller.policy.getReuseTau());
    assert.equal(restored.policy.getOffloadPrior(), controller.policy.getOffloadPrior());

    // 恢复后的控制器还能继续工作：再次快照与原快照结构一致。
    const snapshotAgain = restored.toSnapshot();
    assert.deepEqual(
      JSON.parse(JSON.stringify(snapshotAgain.policy)),
      JSON.parse(JSON.stringify(snapshot.policy)),
    );
    assert.equal(snapshotAgain.steps, snapshot.steps);
    assert.equal(snapshotAgain.latest, snapshot.latest);
  });

  test("fromSnapshot 面对非对象快照按配置重建空控制器", () => {
    const controller = PenroSessionController.fromSnapshot(null, { preset: "experimental" });
    assert.equal(controller.settings.preset, "experimental");
    assert.equal(controller.steps, 0);
    assert.equal(controller.latest, 0);
    assert.equal(controller.policy, undefined);
    assert.equal(controller.grant, undefined);
  });
});

describe("session-store: 原子保存 / 加载 / 删除与损坏告警", () => {
  function captureStderr(fn) {
    const original = process.stderr.write;
    let captured = "";
    process.stderr.write = function write(chunk) {
      captured += typeof chunk === "string" ? chunk : chunk.toString();
      return true;
    };
    try {
      const result = fn();
      return { result, stderr: captured };
    } finally {
      process.stderr.write = original;
    }
  }

  test("原子保存、加载与覆盖更新，目录与文件权限私有且无临时文件残留", () => {
    const stateDir = makeTempDir();
    const env = tempEnv();
    const sessionId = "session-store-basic";
    const state = createEmptySessionState(sessionId);
    state.sessionOverrides = { localCut: false, frozen: true, preset: "paper-v1" };
    state.cuts = { c1: { cardText: "CARD" } };
    state.folds = [{ id: "fold:1", target: "fold:1", coveredSourceIds: ["a1"], summaryText: "SUMMARY" }];
    state.receipts = { call1: { text: "receipt", createdAt: "2026-01-01T00:00:00.000Z" } };
    state.excludedTargets = ["call_x"];
    state.seenStepIds = ["step-1", "step-2"];
    state.lastUsage = { input: 100, output: 20, stepId: "step-1" };
    state.lastModelRef = { providerID: "gateway", id: "deepseek-v4.1-flash" };
    state.compactionCount = 2;
    state.controllerSnapshot = { version: 1, steps: 3 };

    const savedPath = saveSessionState(state, stateDir, { env });
    assert.equal(savedPath, sessionStatePath(sessionId, stateDir, env));
    assert.ok(existsSync(savedPath));
    assert.equal(typeof state.updatedAt, "string");
    if (process.platform !== "win32") {
      assert.equal(statSync(savedPath).mode & 0o777, 0o600);
      assert.equal(statSync(dirname(savedPath)).mode & 0o777, 0o700);
    }
    // 只留下正式状态文件，没有 .tmp 残留。
    assert.deepEqual(readdirSync(dirname(savedPath)), [basename(savedPath)]);

    const loaded = loadSessionState(sessionId, stateDir, { env });
    assert.deepEqual(loaded, state);

    // 覆盖保存：旧内容被替换。
    state.receipts = { call2: "updated receipt" };
    state.compactionCount = 3;
    saveSessionState(state, stateDir, { env });
    const reloaded = loadSessionState(sessionId, stateDir, { env });
    assert.deepEqual(reloaded.receipts, { call2: "updated receipt" });
    assert.equal(reloaded.compactionCount, 3);
    assert.deepEqual(readdirSync(dirname(savedPath)), [basename(savedPath)]);
  });

  test("删除状态文件：存在返回 true、不存在返回 false，删除后加载为空状态", () => {
    const stateDir = makeTempDir();
    const env = tempEnv();
    const sessionId = "session-store-delete";
    const state = createEmptySessionState(sessionId);
    state.cuts = { c1: { cardText: "CARD" } };
    saveSessionState(state, stateDir, { env });

    assert.equal(deleteSessionState(sessionId, stateDir, { env }), true);
    assert.equal(existsSync(sessionStatePath(sessionId, stateDir, env)), false);
    assert.equal(deleteSessionState(sessionId, stateDir, { env }), false);
    assert.deepEqual(loadSessionState(sessionId, stateDir, { env }), createEmptySessionState(sessionId));
  });

  test("损坏 JSON 显式告警（stderr + 遥测 event）并返回空状态", () => {
    const stateDir = makeTempDir();
    const logPath = join(makeTempDir(), "events.jsonl");
    const env = tempEnv();
    const sessionId = "session-store-corrupt";
    const path = sessionStatePath(sessionId, stateDir, env);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, "{ this is not valid json", "utf8");

    const { result, stderr } = captureStderr(() =>
      loadSessionState(sessionId, stateDir, { env, logPath }),
    );
    assert.deepEqual(result, createEmptySessionState(sessionId));
    assert.match(stderr, /会话状态 JSON 解析失败/);
    assert.match(stderr, /\[opencode-live-compact\]/);

    assert.ok(existsSync(logPath));
    const lines = readFileSync(logPath, "utf8").trim().split("\n").map((line) => JSON.parse(line));
    const corruptEvent = lines.findLast((event) => event.event === "session_state");
    assert.ok(corruptEvent);
    assert.equal(corruptEvent.result, "corrupt");
    assert.equal(corruptEvent.sessionId, sessionId);
    assert.equal(corruptEvent.path, path);
  });

  test("版本 / sessionId 不匹配与异常字段规范化都会显式记录", () => {
    const stateDir = makeTempDir();
    const logPath = join(makeTempDir(), "events.jsonl");
    const env = tempEnv();
    const sessionId = "session-store-mismatch";
    const path = sessionStatePath(sessionId, stateDir, env);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, JSON.stringify({ version: 99, sessionId: "other-session" }), "utf8");

    const mismatch = captureStderr(() => loadSessionState(sessionId, stateDir, { env, logPath }));
    assert.deepEqual(mismatch.result, createEmptySessionState(sessionId));
    assert.match(mismatch.stderr, /版本或 sessionId 不匹配/);
    let lines = readFileSync(logPath, "utf8").trim().split("\n").map((line) => JSON.parse(line));
    assert.equal(lines.findLast((event) => event.event === "session_state").result, "mismatch");

    // 规范化：folds 过滤非对象、excludedTargets 过滤非字符串、seenStepIds 截断到 512。
    const raw = {
      version: 1,
      sessionId,
      updatedAt: "2026-01-01T00:00:00.000Z",
      folds: [{ id: "fold:1" }, "bad", 42],
      excludedTargets: ["ok", 7, null],
      seenStepIds: Array.from({ length: 520 }, (_, i) => `s${i}`),
      compactionCount: -1,
    };
    writeFileSync(path, JSON.stringify(raw), "utf8");
    const normalized = loadSessionState(sessionId, stateDir, { env, logPath });
    assert.deepEqual(normalized.folds, [{ id: "fold:1" }]);
    assert.deepEqual(normalized.excludedTargets, ["ok"]);
    assert.equal(normalized.seenStepIds.length, 512);
    assert.equal(normalized.seenStepIds[0], "s8");
    assert.equal(normalized.seenStepIds.at(-1), "s519");
    assert.equal(normalized.compactionCount, 0);
    lines = readFileSync(logPath, "utf8").trim().split("\n").map((line) => JSON.parse(line));
    const normalizedEvent = lines.findLast((event) => event.event === "session_state");
    assert.equal(normalizedEvent.result, "normalized");
    assert.ok(normalizedEvent.fields.includes("folds[]"));
    assert.ok(normalizedEvent.fields.includes("compactionCount"));
  });

  test("非法状态对象与空 sessionId 显式抛错", () => {
    const stateDir = makeTempDir();
    assert.throws(() => saveSessionState(null, stateDir), /需要包含 sessionId/);
    assert.throws(() => saveSessionState({ sessionId: "   " }, stateDir), /需要包含 sessionId/);
    assert.throws(() => sessionStatePath("", stateDir), /sessionId 必须是非空字符串/);
    assert.deepEqual(loadSessionState("missing-session", stateDir, { env: tempEnv() }), createEmptySessionState("missing-session"));
  });
});

// ===========================================================================
// 7. OpenCode 投影桥接与命令解析
// ===========================================================================

function projectionMessagesFixture() {
  return [
    { role: "user", id: "u1", content: [{ type: "text", text: "hi" }] },
    {
      role: "assistant",
      id: "a1",
      content: [
        { type: "text", text: "plan" },
        { type: "tool-call", id: "c1", name: "bash", input: { command: "echo" } },
      ],
    },
    {
      role: "tool",
      content: [
        { type: "tool-result", id: "c1", name: "bash", result: { type: "text", value: "LONG-C1" } },
        { type: "tool-result", id: "c2", name: "read", result: { type: "text", value: "LONG-C2" } },
        {
          type: "tool-result",
          id: "maint_call",
          name: "live_compact_context",
          result: { type: "text", value: "LONG-MAINT" },
        },
        { type: "tool-result", id: "ghost", name: "bash", result: { type: "text", value: "ORPHAN" } },
      ],
    },
    {
      role: "assistant",
      id: "a2",
      content: [
        { type: "tool-call", id: "c2", name: "read", input: { path: "x" } },
        {
          type: "tool-call",
          id: "maint_call",
          name: "live_compact_context",
          input: { action: "fold" },
        },
      ],
    },
    { role: "user", id: "u2", content: [{ type: "text", text: "next" }] },
  ];
}

function projectionStateFixture() {
  return {
    folds: [
      {
        firstSourceId: "a1",
        coveredSourceIds: ["a1", "tool:c1"],
        summaryText: "FOLD SUMMARY",
        deleteOnly: false,
        callId: "maint_call",
      },
    ],
    receipts: { maint_call: "receipt text" },
    cuts: {
      c2: { cardText: "CUT-C2-CARD" },
      maint_call: { cardText: "CUT-MAINT" },
    },
  };
}

function findToolResult(messages, id) {
  for (const message of messages) {
    if (message.role !== "tool" || !Array.isArray(message.content)) continue;
    for (const part of message.content) {
      if (part.type === "tool-result" && part.id === id) return part;
    }
  }
  return undefined;
}

describe("projection: applySessionProjectionToMessages", () => {
  test("依次应用 L3 folds、receipts、L2 cuts 与临时 notice，且不破坏原数组", () => {
    const original = projectionMessagesFixture();
    const snapshot = structuredClone(original);
    const result = applySessionProjectionToMessages(original, projectionStateFixture(), {
      transientNotice: "TRANSIENT NOTICE",
    });

    assert.equal(result.appliedFolds, 1);
    assert.equal(result.appliedReceipts, 1);
    assert.equal(result.appliedCuts, 1);
    assert.equal(result.noticeAppended, true);
    assert.equal(result.messages.length, 6);

    // 原位替换为摘要 assistant 消息
    const summaryMessage = result.messages[1];
    assert.equal(summaryMessage.role, "assistant");
    assert.equal(summaryMessage.id, "a1");
    assert.deepEqual(summaryMessage.content, [{ type: "text", text: "FOLD SUMMARY" }]);

    // 被折叠的 tool:c1 与孤立 ghost tool-result 都不再存在
    assert.equal(findToolResult(result.messages, "c1"), undefined);
    assert.equal(findToolResult(result.messages, "ghost"), undefined);

    // 被折叠覆盖外且命中 cuts 的 c2 被替换为卡片
    const c2 = findToolResult(result.messages, "c2");
    assert.ok(c2);
    assert.equal(c2.result.value, "CUT-C2-CARD");

    // 命中 receipts 的 maint_call 优先于 cuts，渲染为 <penro_receipt>
    const receipt = findToolResult(result.messages, "maint_call");
    assert.ok(receipt);
    assert.equal(receipt.result.value, "<penro_receipt>\nreceipt text\n</penro_receipt>");

    // 临时 notice 追加在末尾
    const last = result.messages.at(-1);
    assert.equal(last.role, "user");
    assert.deepEqual(last.content, [{ type: "text", text: "TRANSIENT NOTICE" }]);

    // 不残留空 tool 消息或孤立 tool-result
    for (const message of result.messages) {
      if (message.role !== "tool") continue;
      assert.ok(Array.isArray(message.content) && message.content.length > 0);
    }
    const assistantCalls = new Set();
    for (const message of result.messages) {
      if (message.role !== "assistant" || !Array.isArray(message.content)) continue;
      for (const part of message.content) {
        if (part.type === "tool-call" || part.type === "toolCall") assistantCalls.add(part.id);
      }
    }
    for (const message of result.messages) {
      if (message.role !== "tool") continue;
      for (const part of message.content) {
        if (part.type === "tool-result") assert.equal(assistantCalls.has(part.id), true);
      }
    }

    // 原数组与嵌套对象完全未被修改
    assert.deepEqual(original, snapshot);
  });

  test("applyLocalCut: false 时不应用 L2 切点，但 folds / receipts 仍生效", () => {
    const original = projectionMessagesFixture();
    const snapshot = structuredClone(original);
    const result = applySessionProjectionToMessages(original, projectionStateFixture(), {
      applyLocalCut: false,
    });
    assert.equal(result.appliedFolds, 1);
    assert.equal(result.appliedReceipts, 1);
    assert.equal(result.appliedCuts, 0);
    assert.equal(result.noticeAppended, false);
    const c2 = findToolResult(result.messages, "c2");
    assert.ok(c2);
    assert.equal(c2.result.value, "LONG-C2");
    const receipt = findToolResult(result.messages, "maint_call");
    assert.ok(receipt.result.value.startsWith("<penro_receipt>"));
    assert.equal(findToolResult(result.messages, "c1"), undefined);
    assert.equal(findToolResult(result.messages, "ghost"), undefined);
    assert.deepEqual(original, snapshot);
  });

  test("deleteOnly fold 删除被覆盖消息且不插入摘要；写回字段缺失时保持原样", () => {
    const messages = [
      { role: "user", id: "u1", content: [{ type: "text", text: "hi" }] },
      {
        role: "assistant",
        id: "a1",
        content: [{ type: "tool-call", id: "c1", name: "bash", input: {} }],
      },
      {
        role: "tool",
        content: [{ type: "tool-result", id: "c1", name: "bash", result: { type: "text", value: "out" } }],
      },
      { role: "user", id: "u2", content: [{ type: "text", text: "next" }] },
    ];
    const result = applySessionProjectionToMessages(messages, {
      folds: [
        {
          firstSourceId: "a1",
          coveredSourceIds: ["a1", "tool:c1"],
          deleteOnly: true,
          summaryText: "ignored",
        },
      ],
    });
    assert.equal(result.appliedFolds, 1);
    assert.equal(result.messages.length, 2);
    assert.deepEqual(result.messages.map((message) => message.id), ["u1", "u2"]);
    assert.equal(result.messages.some((message) => message.role === "tool"), false);

    // 空 sessionState 直接返回等值克隆
    const plain = [{ role: "user", id: "u1", content: [{ type: "text", text: "hi" }] }];
    const untouched = applySessionProjectionToMessages(plain, {});
    assert.deepEqual(untouched.messages, plain);
    assert.notStrictEqual(untouched.messages, plain);
  });

  test("工具结果文本提取与替换辅助兼容两套形状并保留非文本块", () => {
    assert.deepEqual(extractToolResultText("plain"), { text: "plain", hasNonText: false, nonTextParts: [] });
    assert.deepEqual(extractToolResultText({ type: "text", value: "v" }), {
      text: "v",
      hasNonText: false,
      nonTextParts: [],
    });
    const mixed = extractToolResultText({
      type: "content",
      value: [{ type: "text", text: "t" }, { type: "image", data: "img" }],
    });
    assert.equal(mixed.text, "t");
    assert.equal(mixed.hasNonText, true);
    assert.equal(mixed.nonTextParts.length, 1);
    assert.deepEqual(replaceContextToolResult({ type: "text", value: "old" }, "new"), {
      type: "text",
      value: "new",
    });
    const kept = replaceContextToolResult(
      { type: "content", value: [{ type: "image", data: "img" }, { type: "text", text: "old" }] },
      "new",
    );
    assert.equal(kept.type, "content");
    assert.deepEqual(kept.value, [{ type: "image", data: "img" }, { type: "text", text: "new" }]);
  });
});

describe("projection: history -> Penro ProjectionEntry", () => {
  function historyFixture() {
    return [
      { type: "user", id: "u-old", text: "old question" },
      { type: "assistant", id: "a-old", content: [{ type: "text", text: "old answer" }] },
      { type: "compaction", id: "comp-1", status: "completed", summary: "FIRST SUMMARY" },
      { type: "user", id: "u-mid", text: "mid question" },
      { type: "user", id: "u-before-comp2", text: "before second" },
      { type: "compaction", id: "comp-2", status: "completed", summary: "SECOND SUMMARY" },
      {
        type: "assistant",
        id: "a-new",
        content: [
          { type: "text", text: "answer" },
          {
            type: "tool",
            id: "c1",
            name: "bash",
            state: { input: { cmd: "ls" }, content: [{ type: "text", text: "cmd output" }], status: "completed" },
          },
        ],
      },
      { type: "user", id: "u-last", text: "last question" },
      { type: "compaction", id: "comp-pending", status: "pending", summary: "PENDING SUMMARY" },
    ];
  }

  test("extractLastCompactionIndex 只认最后一条 completed compaction", () => {
    assert.equal(extractLastCompactionIndex([]), -1);
    assert.equal(extractLastCompactionIndex([{ type: "user", text: "x" }]), -1);
    const list = historyFixture();
    assert.equal(extractLastCompactionIndex(list), 5);
    assert.equal(extractLastCompactionIndex({ data: list }), 5);
  });

  test("从最后一条已完成 compaction 截断，且 sourceId 与 toPenroProjectionFromMessages 一致", () => {
    const history = historyFixture();
    const fromHistory = toPenroProjectionFromHistory(history, {});
    const expectedIds = ["comp-2", "a-new", "tool:c1", "u-last"];
    assert.deepEqual(fromHistory.map((entry) => entry.sourceId), expectedIds);
    assert.equal(fromHistory.some((entry) => entry.sourceId === "u-old" || entry.sourceId === "a-old"), false);
    assert.equal(fromHistory.some((entry) => entry.sourceId === "u-mid"), false);
    // pending compaction 不截断
    assert.equal(fromHistory.some((entry) => entry.sourceId === "comp-pending"), false);

    const equivalentMessages = [
      { id: "comp-2", role: "user", content: [{ type: "text", text: "SECOND SUMMARY" }] },
      {
        id: "a-new",
        role: "assistant",
        content: [
          { type: "text", text: "answer" },
          { type: "tool-call", id: "c1", name: "bash", input: { cmd: "ls" } },
        ],
      },
      {
        role: "tool",
        content: [
          { type: "tool-result", id: "c1", name: "bash", result: { type: "text", value: "cmd output" } },
        ],
      },
      { id: "u-last", role: "user", content: [{ type: "text", text: "last question" }] },
    ];
    const fromMessages = toPenroProjectionFromMessages(equivalentMessages);
    assert.deepEqual(fromHistory, fromMessages);
    assert.deepEqual(
      fromMessages.map((entry) => entry.sourceId),
      expectedIds,
    );
  });

  test("history 投影链应用会话 cuts，并支持 applyLocalCut: false", () => {
    const history = historyFixture();
    const state = { cuts: { c1: { cardText: "CUT-HISTORY" } } };

    const withCut = toPenroProjectionFromHistory(history, state);
    const toolEntry = withCut.find((entry) => entry.sourceId === "tool:c1");
    assert.ok(toolEntry);
    assert.equal(toolEntry.message.content[0].text, "CUT-HISTORY");

    const withoutCut = toPenroProjectionFromHistory(history, state, { applyLocalCut: false });
    const originalTool = withoutCut.find((entry) => entry.sourceId === "tool:c1");
    assert.ok(originalTool);
    assert.equal(originalTool.message.content[0].text, "cmd output");
  });

  test("compaction 提供 native.messages 时以其作为窗口起点（含 history.data 包装）", () => {
    const history = {
      data: [
        { type: "user", id: "u-old", text: "old" },
        {
          type: "compaction",
          id: "comp-native",
          status: "completed",
          summary: "IGNORED SUMMARY",
          native: {
            messages: [
              { id: "native-u", role: "user", content: [{ type: "text", text: "native hi" }] },
              { id: "native-a", role: "assistant", content: [{ type: "text", text: "native answer" }] },
            ],
          },
        },
        { type: "user", id: "u-after", text: "after native" },
        { type: "compaction", id: "comp-later-pending", status: "pending", summary: "pending" },
      ],
    };
    const entries = toPenroProjectionFromHistory(history, {});
    assert.deepEqual(
      entries.map((entry) => entry.sourceId),
      ["native-u", "native-a", "u-after"],
    );
  });

  test("history 转换对齐 OpenCode V2：保留 synthetic / skill / location-switched / 非后台 shell 并跳过 background shell 与 idle", () => {
    const history = [
      { type: "user", id: "u-1", text: "initial task" },
      { type: "assistant", id: "a-1", content: [{ type: "text", text: "dispatched" }] },
      { type: "idle", id: "idle-1" },
      { type: "system", id: "sys-1", text: "internal system note" },
      { type: "agent-switched", id: "ag-1" },
      { type: "model-switched", id: "mod-1" },
      { type: "synthetic", id: "syn-1", text: "<background-result>done</background-result>" },
      { type: "skill", id: "sk-1", text: "skill instructions" },
      { type: "location-switched", id: "loc-1", location: { directory: "/tmp/work" } },
      { type: "shell", id: "sh-bg", command: "sleep 1", output: { output: "" }, metadata: { background: true } },
      { type: "shell", id: "sh-fg", command: "ls", output: { output: "a.txt" } },
      { type: "assistant", id: "a-2", content: [{ type: "text", text: "all set" }] },
    ];
    const fromHistory = toPenroProjectionFromHistory(history, {});
    const equivalentMessages = [
      { id: "u-1", role: "user", content: [{ type: "text", text: "initial task" }] },
      { id: "a-1", role: "assistant", content: [{ type: "text", text: "dispatched" }] },
      { id: "syn-1", role: "user", content: [{ type: "text", text: "<background-result>done</background-result>" }] },
      { id: "sk-1", role: "user", content: [{ type: "text", text: "skill instructions" }] },
      { id: "loc-1", role: "user", content: [{ type: "text", text: "The working directory has been changed to /tmp/work." }] },
      {
        id: "sh-fg",
        role: "user",
        content: [{ type: "text", text: "The following shell command was executed by the user:\n\nCommand:\nls\n\nOutput:\na.txt" }],
      },
      { id: "a-2", role: "assistant", content: [{ type: "text", text: "all set" }] },
    ];
    const fromMessages = toPenroProjectionFromMessages(equivalentMessages);
    assert.deepEqual(fromHistory, fromMessages);
    assert.deepEqual(
      fromHistory.map((e) => e.sourceId),
      ["u-1", "a-1", "syn-1", "sk-1", "loc-1", "sh-fg", "a-2"],
    );
  });

  test("history 转换对齐 OpenCode V2 ih()/zn()：过滤 provider.internal 未运行失败条目与空条目，保留 aborted 已运行工具", () => {
    const history = [
      { type: "user", id: "u-empty", text: "", files: [] },
      { type: "user", id: "u-1", text: "go", skills: [{ name: "s", text: "skill-body" }] },
      // 模拟实机 seq=993：provider.internal 报错且唯一工具未运行（无 time.ran、status: error）→ 整条剔除
      {
        type: "assistant",
        id: "a-eof",
        finish: "error",
        error: { type: "provider.internal", message: "unexpected EOF" },
        content: [
          { type: "reasoning", text: "mid thought" },
          {
            type: "tool",
            id: "call_eof",
            name: "shell",
            executed: false,
            time: { created: 100, completed: 101 },
            state: { status: "error", input: {}, error: { type: "provider.internal", message: "unexpected EOF" } },
          },
        ],
      },
      // 模拟非 aborted 报错但前面已有运行完的工具：保留到最后一个已运行工具，裁掉后续未运行工具
      {
        type: "assistant",
        id: "a-partial",
        finish: "error",
        error: { type: "provider.internal", message: "dropped" },
        content: [
          { type: "text", text: "step 1" },
          {
            type: "tool",
            id: "call_done",
            name: "read",
            executed: false,
            time: { created: 200, ran: 201, completed: 202 },
            state: { status: "completed", input: {}, content: [{ type: "text", text: "ok" }] },
          },
          {
            type: "tool",
            id: "call_unrun",
            name: "shell",
            executed: false,
            time: { created: 203, completed: 204 },
            state: { status: "error", input: {}, error: { type: "provider.internal", message: "dropped" } },
          },
        ],
      },
      // 模拟实机 seq=441：aborted 报错且工具已运行（存在 time.ran）→ 保留
      {
        type: "assistant",
        id: "a-aborted-ran",
        finish: "error",
        error: { type: "aborted", message: "Step interrupted" },
        content: [
          { type: "text", text: "draft" },
          {
            type: "tool",
            id: "call_q",
            name: "question",
            executed: false,
            time: { created: 300, ran: 301, completed: 302 },
            state: { status: "error", input: {}, error: { type: "aborted", message: "dismissed" } },
          },
        ],
      },
      // aborted 且仅尾部 reasoning → 剔除
      {
        type: "assistant",
        id: "a-aborted-reasoning-only",
        finish: "error",
        error: { type: "aborted", message: "Step interrupted" },
        content: [{ type: "reasoning", text: "only thinking" }],
      },
      { type: "user", id: "u-2", text: "next" },
    ];

    const fromHistory = toPenroProjectionFromHistory(history, {});
    assert.deepEqual(
      fromHistory.map((e) => e.sourceId),
      ["u-1", "a-partial", "tool:call_done", "a-aborted-ran", "tool:call_q", "u-2"],
    );
  });
});

describe("commands: parseLiveCompactCommand", () => {
  test("空输入与带/不带前缀默认解析为 status", () => {
    for (const input of ["", "   ", "/live-compact", "/live-compact   ", "live-compact", "status", "/live-compact status"]) {
      const parsed = parseLiveCompactCommand(input);
      assert.equal(parsed.ok, true, `input ${JSON.stringify(input)} should parse`);
      assert.equal(parsed.command, "status");
      assert.deepEqual(parsed.args, []);
      assert.equal(parsed.value, undefined);
      assert.equal(parsed.raw, input);
    }
    for (const input of [undefined, null, 42]) {
      const parsed = parseLiveCompactCommand(input);
      assert.equal(parsed.ok, true);
      assert.equal(parsed.command, "status");
      assert.equal(parsed.raw, "");
    }
  });

  test("全部无参子命令解析成功，且大小写不敏感", () => {
    for (const command of ["status", "freeze", "unfreeze", "disable", "enable", "reset", "help"]) {
      const parsed = parseLiveCompactCommand(`/live-compact ${command}`);
      assert.equal(parsed.ok, true);
      assert.equal(parsed.command, command);
      assert.deepEqual(parsed.args, []);
    }
    const upper = parseLiveCompactCommand("  /LIVE-COMPACT HELP  ");
    assert.equal(upper.ok, true);
    assert.equal(upper.command, "help");
    assert.equal(upper.raw, "  /LIVE-COMPACT HELP  ");
  });

  test("preset 接受全部合法值并保留原始 raw", () => {
    for (const value of ["latest", "vnext", "paper-v1", "experimental"]) {
      const input = `  /live-compact  preset   ${value.toUpperCase()}  `;
      const parsed = parseLiveCompactCommand(input);
      assert.equal(parsed.ok, true);
      assert.equal(parsed.command, "preset");
      assert.equal(parsed.value, value);
      assert.deepEqual(parsed.args, [value.toUpperCase()]);
      assert.equal(parsed.raw, input);
    }
    const bare = parseLiveCompactCommand("preset latest");
    assert.equal(bare.ok, true);
    assert.equal(bare.command, "preset");
    assert.equal(bare.value, "latest");
  });

  test("local-cut / ingress / fold 接受 on|off|default", () => {
    for (const command of ["local-cut", "ingress", "fold"]) {
      for (const value of ["on", "off", "default"]) {
        const parsed = parseLiveCompactCommand(`/live-compact ${command} ${value.toUpperCase()}`);
        assert.equal(parsed.ok, true);
        assert.equal(parsed.command, command);
        assert.equal(parsed.value, value);
        assert.deepEqual(parsed.args, [value.toUpperCase()]);
      }
    }
  });

  test("非法参数与未知子命令返回可读错误提示", () => {
    const statusExtra = parseLiveCompactCommand("/live-compact status now");
    assert.equal(statusExtra.ok, false);
    assert.equal(statusExtra.command, "status");
    assert.deepEqual(statusExtra.args, ["now"]);
    assert.match(statusExtra.error, /子命令 `status` 不接受参数：now/);

    const helpExtra = parseLiveCompactCommand("/live-compact help extra");
    assert.equal(helpExtra.ok, false);
    assert.match(helpExtra.error, /子命令 `help` 不接受参数：extra/);

    const presetMissing = parseLiveCompactCommand("/live-compact preset");
    assert.equal(presetMissing.ok, false);
    assert.match(presetMissing.error, /用法：\/live-compact preset <latest\|vnext\|paper-v1\|experimental>/);
    assert.match(presetMissing.error, /收到：空/);

    const presetInvalid = parseLiveCompactCommand("/live-compact preset turbo");
    assert.equal(presetInvalid.ok, false);
    assert.equal(presetInvalid.command, "preset");
    assert.match(presetInvalid.error, /收到：turbo/);

    const presetExtra = parseLiveCompactCommand("/live-compact preset latest extra");
    assert.equal(presetExtra.ok, false);
    assert.match(presetExtra.error, /收到：latest extra/);

    for (const command of ["local-cut", "ingress", "fold"]) {
      const invalid = parseLiveCompactCommand(`/live-compact ${command} maybe`);
      assert.equal(invalid.ok, false);
      assert.equal(invalid.command, command);
      assert.match(
        invalid.error,
        new RegExp(`用法：/live-compact ${command} <on\\|off\\|default>`),
      );
      assert.match(invalid.error, /收到：maybe/);

      const missing = parseLiveCompactCommand(`/live-compact ${command}`);
      assert.equal(missing.ok, false);
      assert.match(missing.error, /收到：空/);

      const tooMany = parseLiveCompactCommand(`/live-compact ${command} on off`);
      assert.equal(tooMany.ok, false);
      assert.match(tooMany.error, /收到：on off/);
    }

    const unknown = parseLiveCompactCommand("/live-compact bogus arg");
    assert.equal(unknown.ok, false);
    assert.equal(unknown.command, "bogus");
    assert.deepEqual(unknown.args, ["arg"]);
    assert.match(unknown.error, /未知子命令：bogus。输入 \/live-compact help 查看帮助。/);
  });
});

// ===========================================================================
// 8. 审计修复回归：correction / 控制器步进与退避 / 投影与召回 / 路由
// ===========================================================================

describe("审计回归：experimental 更正摘要与控制器行为", () => {
  test("experimental 下 correction:true 仅替换维护调用，保留原摘要且 firstSourceId 为 null、coveredSourceIds 为空", () => {
    const root = makeTempDir();
    const shadowPath = join(root, "shadow");
    const sessionId = "session-correction-exp";
    const controller = new PenroSessionController({ preset: "experimental" });
    controller.configure({
      modelRef: { providerID: "gateway", id: "deepseek-v4.1-flash" },
      modelInfo: {
        id: "deepseek-v4.1-flash",
        providerID: "gateway",
        limit: { context: 20000 },
        cost: { input: 0.15, output: 0.6, cache: { read: 0.003, write: 0.15 } },
      },
      effectiveConfig: { preset: "experimental", stageFold: true, reserveTokens: 1000 },
      latestTokens: 1000,
    });
    const summaryText =
      "Stage summary\n[shadow:fold:11111111-2222-3333-4444-555555555555]\n<penro_directory>\n- fold:x:catalog\n</penro_directory>";
    const items = [
      foldUserItem("user-1", "start"),
      foldAssistantItem("asst-1", "c1"),
      foldToolItem("tool-1", "c1", "A".repeat(12000)),
      {
        sourceId: "summary-1",
        message: { role: "assistant", content: [{ type: "text", text: summaryText }], stopReason: "stop" },
      },
      foldUserItem("user-2", "latest request"),
    ];

    controller.onUserTurn();
    const notice = controller.notice(items);
    assert.ok(notice && notice.includes("correction:true"), "experimental 摘要修订 notice 应提示 correction:true");
    const summaryAlias = [...controller.grant.aliases.entries()].find(
      ([, realId]) => realId === "xsummary-1",
    )?.[0];
    assert.ok(summaryAlias, "notice 应授权 summary-1 的低熵别名");

    const soloItems = [...items, foldSoloItem("solo-1", "call_fix_1")];
    const result = controller.commitFoldNow(
      "call_fix_1",
      [{ start_id: summaryAlias, text: "Appended fact.", correction: true }],
      soloItems,
      { sessionId, shadowPath },
    );
    assert.equal(result.foldRecords.length, 1);
    const record = result.foldRecords[0];
    assert.equal(record.correction, true);
    assert.equal(record.firstSourceId, null);
    assert.deepEqual(record.coveredSourceIds, []);
    assert.deepEqual(record.coveredGroupIds, ["xsummary-1"]);
    assert.ok(record.summaryText.includes("Factual correction"));

    const messages = [
      { id: "msg_u1", role: "user", content: [{ type: "text", text: "start" }] },
      { id: "msg_a1", role: "assistant", content: [{ type: "tool-call", id: "c1", name: "bash", input: {} }] },
      {
        role: "tool",
        content: [
          { type: "tool-result", id: "c1", name: "bash", result: { type: "text", value: "A".repeat(12000) } },
        ],
      },
      { id: "summary-1", role: "assistant", content: [{ type: "text", text: summaryText }] },
      {
        id: "msg_solo",
        role: "assistant",
        content: [{ type: "tool-call", id: "call_fix_1", name: "live_compact_context", input: { action: "fold" } }],
      },
      {
        role: "tool",
        content: [
          { type: "tool-result", id: "call_fix_1", name: "live_compact_context", result: { type: "text", value: "ok" } },
        ],
      },
      { id: "msg_u2", role: "user", content: [{ type: "text", text: "latest request" }] },
    ];
    const projected = applySessionProjectionToMessages(messages, { folds: result.foldRecords });
    assert.equal(projected.appliedFolds, 1);
    assert.ok(
      projected.messages.some((m) => m.id === "summary-1" && JSON.stringify(m).includes("Stage summary")),
      "原始摘要必须保留，不得被更正摘要替换",
    );
    const summaryJson = JSON.stringify(projected.messages);
    assert.ok(summaryJson.includes("Factual correction to"), "更正摘要应替换维护调用");
    assert.equal(summaryJson.includes("call_fix_1"), false, "维护调用及其 tool-result 应被移除");
  });

  test("observeStepUsage 后 notice 不重复调用 policy.est.observeStep（stageCalls 只增加 1）", () => {
    const controller = makeFoldController();
    controller.observeStepUsage({ input: 9000, output: 100, cached: 1000 });
    assert.equal(controller.steps, 1);
    assert.equal(controller.policy.est.stageCalls, 1);
    assert.equal(controller.lastObservedStep, 1);

    const notice = controller.notice(foldNoticeItems());
    assert.ok(notice);
    assert.equal(controller.policy.est.stageCalls, 1, "同一 step 的 notice 不应再次 observeStep");
    assert.equal(controller.lastObservedStep, 1);
  });

  test("observeStepUsage 按 tau 结算到期 pending offload，未到期保持 pending", () => {
    const controller = makeFoldController();
    const betaBefore = controller.policy.est.offloadBeta;
    const tau = Math.round(controller.policy.getReuseTau());
    controller.recordOffload("cut:tool-x", 100, "/tmp/x");
    assert.equal(controller.pending.size, 1);

    for (let index = 1; index < tau; index += 1) {
      controller.observeStepUsage({ input: 5000 + index, output: 10, cached: 0 });
    }
    assert.equal(controller.pending.size, 1, "tau 到达前 pending 不应结算");
    assert.equal(controller.resolved.size, 0);

    controller.observeStepUsage({ input: 5000, output: 10, cached: 0 });
    assert.equal(controller.pending.size, 0);
    assert.equal(controller.resolved.has("cut:tool-x"), true);
    assert.equal(controller.policy.est.offloadBeta, betaBefore + 1);
  });

  test("模型忽略 notice 且未 commitFoldNow 时 ignoreStreak 递增并进入指数退避", () => {
    const controller = makeFoldController();
    const items = foldNoticeItems();
    assert.ok(controller.notice(items));
    assert.equal(controller.ignoreStreak, 0);

    // 上下文推进但未提交 fold：视为忽略
    controller.observeStepUsage({ input: 9000, output: 100, cached: 0 });
    const advanced = [...items, foldUserItem("user-2", "more")];
    const ignored = controller.notice(advanced);
    assert.equal(ignored, undefined);
    assert.equal(controller.ignoreStreak, 1);
    assert.equal(controller.noticeCooldown, controller.steps + 8);
    assert.equal(controller.urgentCooldown, controller.steps + 4);

    // 退避期内继续推进，仍不发 notice 也不重复累加 ignoreStreak
    controller.observeStepUsage({ input: 9000, output: 100, cached: 0 });
    const stillQuiet = controller.notice([...advanced, foldUserItem("user-3", "more")]);
    assert.equal(stillQuiet, undefined);
    assert.equal(controller.ignoreStreak, 1);

    // 退避期满后可再次收到 notice
    while (controller.steps < controller.noticeCooldown) {
      controller.observeStepUsage({ input: 9000, output: 100, cached: 0 });
    }
    const nextItems = [...advanced, foldUserItem("user-4", "again")];
    const redelivered = controller.notice(nextItems);
    assert.ok(redelivered);

    // 再次被忽略：ignoreStreak=2，cooldown 翻倍为 16
    controller.observeStepUsage({ input: 9000, output: 100, cached: 0 });
    const ignoredAgain = controller.notice([...nextItems, foldUserItem("user-5", "again2")]);
    assert.equal(ignoredAgain, undefined);
    assert.equal(controller.ignoreStreak, 2);
    assert.equal(controller.noticeCooldown, controller.steps + 16);
    assert.equal(controller.urgentCooldown, controller.steps + 4);
  });

  test("onLocalPrune 按裁剪前 items 的剩余量降低 done 租金，未命中 targetId 不误计入 done", () => {
    const controller = makeFoldController();
    controller.policy.rentDone = 1000;
    controller.policy.rentActive = 800;
    const items = [
      foldUserItem("user-1", "start"),
      foldAssistantItem("asst-1", "c1"),
      foldToolItem("tool:c1", "c1", "A".repeat(4000)),
      foldUserItem("user-2", "latest request"),
    ];
    const inventory = inventoryContext(groupsOf(items));
    const cut = { targetId: "tool:c1", tokens: 400, cardTokens: 50 };
    const savings = cut.tokens - cut.cardTokens;
    const expected =
      controller.policy.rentDone *
      (Math.max(0, inventory.completedTokens - savings) / inventory.completedTokens);

    controller.onLocalPrune([cut], items);
    assertClose(controller.policy.rentDone, expected);
    assert.ok(controller.policy.rentDone < 1000, "租金应下降而不是维持原值");
    assert.equal(controller.policy.rentActive, 800, "active 租金不受 done 裁剪影响");

    const rentAfter = controller.policy.rentDone;
    controller.onLocalPrune([{ targetId: "tool:missing", tokens: 5000, cardTokens: 0 }], items);
    assert.equal(controller.policy.rentDone, rentAfter, "未命中 targetId 不应降低 done 租金");
  });

  test("toSnapshot/fromSnapshot 保留 lastRequest 与 lastObservedStep，并容忍空 deltas 及损坏 Map 项", () => {
    const controller = makeFoldController();
    controller.observeStepUsage({ input: 9000, output: 100, cached: 100 });
    assert.ok(controller.notice(foldNoticeItems()));
    const snapshot = JSON.parse(JSON.stringify(controller.toSnapshot()));
    assert.equal(snapshot.lastObservedStep, controller.lastObservedStep);
    assert.equal(snapshot.lastRequest.step, controller.lastRequest.step);
    assert.equal(snapshot.lastRequest.key, controller.lastRequest.key);

    snapshot.policy.est.deltas = [];
    snapshot.pending = ["bad", ["one"], ["ok", { step: 1, file: "x.txt" }], null, 42];
    snapshot.resolved = [["r", { step: 0 }], "bad", ["only"]];
    snapshot.lastRead = [["/tmp/a", 3], "bad", ["only"]];

    let restored;
    assert.doesNotThrow(() => {
      restored = PenroSessionController.fromSnapshot(snapshot, {});
    });
    assert.equal(restored.lastObservedStep, controller.lastObservedStep);
    assert.deepEqual(restored.lastRequest, controller.lastRequest);
    assert.equal(restored.pending instanceof Map, true);
    assert.deepEqual([...restored.pending.keys()], ["ok"]);
    assert.deepEqual([...restored.resolved.keys()], ["r"]);
    assert.deepEqual([...restored.lastRead.entries()], [["/tmp/a", 3]]);
    assert.ok(restored.policy.est.deltas.length > 0, "空 deltas 不应覆盖默认先验窗口");
    const stepStats = restored.policy.est.getStepStats();
    for (const value of Object.values(stepStats)) {
      assert.ok(Number.isFinite(value), `step stats 不应产生 NaN: ${JSON.stringify(stepStats)}`);
    }
  });

  test("toPenroProjectionFromMessages 将 file 附件归一化为 image，不被 ...part 覆写回 file", () => {
    const messages = [
      { id: "u1", role: "user", content: [{ type: "text", text: "see attachment" }] },
      { id: "a1", role: "assistant", content: [{ type: "tool-call", id: "c1", name: "read", input: {} }] },
      {
        role: "tool",
        content: [
          {
            type: "tool-result",
            id: "c1",
            name: "read",
            result: {
              type: "content",
              value: [
                { type: "file", mimeType: "image/png", data: "QUJD", filename: "shot.png" },
              ],
            },
          },
        ],
      },
    ];
    const entries = toPenroProjectionFromMessages(messages);
    const toolEntry = entries.find((entry) => entry.sourceId === "tool:c1");
    assert.ok(toolEntry);
    const imageBlock = toolEntry.message.content.find((block) => block.type === "image");
    assert.ok(imageBlock, "file 附件应归一化为 image 块");
    assert.equal(imageBlock.mimeType, "image/png");
    assert.equal(imageBlock.filename, "shot.png");
    assert.equal(toolEntry.message.content.some((block) => block.type === "file"), false);
  });
});

describe("审计回归：recall 字面路径搜索、非法目标与损坏归档", () => {
  test("默认与 literal 模式搜索路径样式字符串不报无效正则；非法 target 报错；损坏归档 verifyFold 返回 false", () => {
    const root = makeTempDir();
    const sessionId = "session-recall-regression";
    const target = "ingress:call_paths";
    rememberOriginal(
      {
        targetId: target,
        toolCallId: target,
        toolName: "bash",
        text: "config at /etc/hosts and source at /src/index",
        archiveKind: "ingress",
      },
      sessionId,
      root,
    );

    for (const pattern of ["/etc/hosts", "/src/index"]) {
      const byDefault = recallShadow({ pattern }, sessionId, root);
      assert.equal(byDefault.error, undefined, `默认模式搜索 ${pattern} 不应报无效正则`);
      assert.ok(byDefault.hits.length >= 1);
      const literal = recallShadow({ pattern, literal: true }, sessionId, root);
      assert.equal(literal.error, undefined, `literal 模式搜索 ${pattern} 不应报无效正则`);
      assert.ok(literal.hits.length >= 1);
    }

    const invalidTarget = recallShadow({ toolCallId: "ingress:call_1#S0" }, sessionId, root);
    assert.match(invalidTarget.error, /Invalid archive target/);

    const foldTarget = "fold:33333333-4444-5555-6666-777777777777";
    const foldText = JSON.stringify([
      { role: "assistant", content: [{ type: "text", text: "fold body" }] },
    ]);
    const stored = rememberOriginal(
      {
        targetId: foldTarget,
        toolCallId: foldTarget,
        toolName: "live_compact_context",
        archiveKind: "fold",
        text: foldText,
      },
      sessionId,
      root,
    );
    assert.equal(stored.status, "stored");
    const checksum = sha256(foldText);
    assert.equal(verifyFold(foldTarget, checksum, sessionId, root), true);

    writeFileSync(stored.path, "corrupted body", "utf8");
    let verified;
    assert.doesNotThrow(() => {
      verified = verifyFold(foldTarget, checksum, sessionId, root);
    });
    assert.equal(verified, false);
  });
});

describe("审计回归：appendOnlyReason 对象形态 api", () => {
  test("model.api = { id: \"openai-responses\" } 识别为 responses append-only", () => {
    assert.equal(
      appendOnlyReason("auto", { id: "gpt-6.2-sol", api: { id: "openai-responses" } }, []),
      "responses",
    );
    assert.equal(
      appendOnlyReason("auto", { id: "o4-mini", api: { id: "openai-responses" } }, []),
      "responses",
    );
    assert.equal(
      appendOnlyReason("auto", { id: "gpt-6.2-sol", api: { id: "openai-completions" } }, []),
      undefined,
    );
  });
});
