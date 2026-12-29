// 适配器集成测试：使用完整 mock OpenCode V2 ctx，零外部依赖纯 ESM。
import { after, describe, test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createLiveCompactPlugin, PLUGIN_ID } from "../src/index.js";
import {
  createEmptySessionState,
  loadSessionState,
  saveSessionState,
  sessionStatePath,
} from "../src/session-store.js";
import { rememberOriginal, shadowRoot } from "../src/shadow.js";
import { fidelityContract } from "../src/penro-presets.js";

const tempDirs = [];

function makeTempDir() {
  const dir = mkdtempSync(join(tmpdir(), "opencode-live-compact-adapter-"));
  tempDirs.push(dir);
  return dir;
}

after(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------
// 通用 fixture
// ---------------------------------------------------------------------------

const DEFAULT_COST = [{ input: 0.15, output: 0.6, cache: { read: 0.003, write: 0 } }];

function makeModel(overrides = {}) {
  return {
    providerID: "gateway",
    id: "opencode-go/deepseek-v4.1-flash",
    limit: { context: 20000, output: 4096 },
    cost: DEFAULT_COST,
    api: "chat",
    ...overrides,
  };
}

function makeSessionModel(id = "opencode-go/deepseek-v4.1-flash", providerID = "gateway") {
  return { id, providerID, variant: "low" };
}

function bigOutput(marker, chars = 40000) {
  const line = `${marker} |` + "x".repeat(70);
  const count = Math.ceil(chars / (line.length + 1));
  const lines = [];
  for (let index = 0; index < count; index += 1) {
    lines.push(`${String(index + 1).padStart(5, "0")}: ${line}`);
  }
  return lines.join("\n");
}

function userEntry(id, text) {
  return { id, type: "user", text, files: [] };
}

function assistantEntry(id, options = {}) {
  const { text, reasoning, tools = [], finish, tokens, cost = 0 } = options;
  const content = [];
  if (reasoning) content.push({ type: "reasoning", text: reasoning });
  if (text) content.push({ type: "text", text });
  for (const tool of tools) {
    content.push({
      type: "tool",
      id: tool.id,
      name: tool.name,
      executed: tool.executed ?? false,
      state: {
        status: tool.status ?? "completed",
        input: tool.input ?? {},
        content: [{ type: "text", text: tool.output ?? "" }],
        ...(tool.metadata ? { metadata: tool.metadata } : {}),
        ...(tool.error ? { error: tool.error } : {}),
      },
    });
  }
  return {
    id,
    type: "assistant",
    agent: "build",
    content,
    finish: finish ?? (tools.length ? "tool-calls" : "stop"),
    rawFinish: finish ?? (tools.length ? "tool_calls" : "stop"),
    cost,
    ...(tokens ? { tokens } : {}),
  };
}

// 模拟 OpenCode `context` 事件的 messages：与 OpenCode V2 内部 Bh() 渲染规则一致。
function historyToMessages(history) {
  const messages = [];
  for (const entry of history) {
    if (entry.type === "user" || entry.type === "synthetic" || entry.type === "skill") {
      messages.push({
        id: entry.id,
        role: "user",
        content: [{ type: "text", text: entry.text ?? "" }],
      });
      continue;
    }
    if (entry.type === "location-switched" && entry.location?.directory) {
      messages.push({
        id: entry.id,
        role: "user",
        content: [{ type: "text", text: `The working directory has been changed to ${entry.location.directory}.` }],
      });
      continue;
    }
    if (entry.type === "shell" && entry.metadata?.background !== true) {
      messages.push({
        id: entry.id,
        role: "user",
        content: [
          {
            type: "text",
            text: `The following shell command was executed by the user:\n\nCommand:\n${entry.command ?? ""}\n\nOutput:\n${entry.output?.output ?? ""}`,
          },
        ],
      });
      continue;
    }
    if (entry.type !== "assistant") continue;
    const content = [];
    for (const part of entry.content ?? []) {
      if (part.type === "reasoning") content.push({ type: "reasoning", text: part.text ?? "" });
      else if (part.type === "text") content.push({ type: "text", text: part.text ?? "" });
      else if (part.type === "tool") {
        content.push({
          type: "tool-call",
          id: part.id,
          name: part.name,
          input: part.state?.input ?? {},
        });
      }
    }
    messages.push({ id: entry.id, role: "assistant", content });
    const toolParts = (entry.content ?? [])
      .filter((part) => part.type === "tool")
      .map((part) => {
        const state = part.state ?? {};
        const rawText = (state.content ?? [])
          .map((item) => (typeof item === "string" ? item : item.text ?? ""))
          .join("\n");
        const hasError =
          state.status === "error" ||
          (state.error !== undefined && state.error !== null && state.error !== false);
        if (hasError) {
          const errorText =
            typeof state.error === "string"
              ? state.error
              : state.error
                ? JSON.stringify(state.error)
                : "";
          const combined = [rawText, errorText].filter(Boolean).join("\n") || "Tool execution failed";
          return {
            type: "tool-result",
            id: part.id,
            name: part.name,
            result: { type: "error-text", value: combined },
          };
        }
        return {
          type: "tool-result",
          id: part.id,
          name: part.name,
          result: { type: "text", value: rawText },
        };
      });
    if (toolParts.length) messages.push({ role: "tool", content: toolParts });
  }
  return messages;
}

function toolCtx(sessionID, callId = "call_tool") {
  return {
    sessionID,
    agent: "build",
    messageID: "msg_tool",
    id: callId,
    signal: new AbortController().signal,
    progress() {},
  };
}

function makeEnv(_stateDir, dir) {
  return {
    ...process.env,
    XDG_STATE_HOME: join(dir, "xdg-state"),
    XDG_CONFIG_HOME: join(dir, "xdg-config"),
  };
}

async function waitFor(predicate, { timeout = 3000, interval = 10 } = {}) {
  const start = Date.now();
  while (Date.now() - start < timeout) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, interval));
  }
  throw new Error("waitFor timeout");
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// ---------------------------------------------------------------------------
// Mock OpenCode V2 host
// ---------------------------------------------------------------------------

class MockHost {
  constructor({ configPath, models = [], modelResponses = null, syntheticFailure = false, location = null, options = {}, paths = null } = {}) {
    this.configPath = configPath;
    this.models = models;
    this.modelResponses = modelResponses;
    this.syntheticFailure = syntheticFailure;
    this.location = location ?? { directory: "/tmp/opencode-live-compact-adapter" };
    this.options = options;
    this.paths = paths;
    this.modelListCalls = 0;
    this.sessions = new Map();
    this.tools = new Map();
    this.commands = new Map();
    this.executeAfterHooks = [];
    this.contextHooks = [];
    this.idleHooks = [];
    this.toolReloadCalls = 0;
    this.feedback = [];
    this.disposed = [];
    this.eventSubscribers = [];
    this.idleHookRegistrationFails = false;
    this.ctx = this.buildCtx();
  }

  registerSession(id, { model = makeSessionModel(), parentID, history = [], location } = {}) {
    const session = { id, model, history, location: location ?? this.location };
    if (parentID !== undefined) session.parentID = parentID;
    this.sessions.set(id, session);
    return session;
  }

  buildCtx() {
    const host = this;
    return {
      location: host.location,
      options: host.options,
      ...(host.paths ? { paths: host.paths } : {}),
      model: {
        async list() {
          host.modelListCalls += 1;
          if (host.modelResponses) {
            const index = Math.min(host.modelListCalls - 1, host.modelResponses.length - 1);
            const response = host.modelResponses[index];
            return typeof response === "function" ? response() : structuredClone(response);
          }
          return structuredClone(host.models);
        },
      },
      tool: {
        async transform(callback) {
          const added = [];
          const editor = {
            add(tool) {
              added.push(tool.name);
              host.tools.set(tool.name, tool);
            },
          };
          await callback(editor);
          return {
            dispose: async () => {
              host.disposed.push({ type: "tool", names: [...added] });
              for (const name of added) host.tools.delete(name);
            },
          };
        },
        async reload() {
          host.toolReloadCalls += 1;
        },
        async hook(name, handler) {
          if (name !== "execute.after") throw new Error(`unsupported tool hook: ${name}`);
          host.executeAfterHooks.push(handler);
          return {
            dispose: async () => {
              host.disposed.push({ type: "tool_hook", name });
              const index = host.executeAfterHooks.indexOf(handler);
              if (index >= 0) host.executeAfterHooks.splice(index, 1);
            },
          };
        },
      },
      command: {
        async transform(callback) {
          const added = [];
          const editor = {
            add(command) {
              added.push(command.name);
              host.commands.set(command.name, command);
            },
          };
          await callback(editor);
          return {
            dispose: async () => {
              host.disposed.push({ type: "command", names: [...added] });
              for (const name of added) host.commands.delete(name);
            },
          };
        },
      },
      session: {
        async get({ sessionID }) {
          const session = host.sessions.get(sessionID);
          if (!session) throw new Error(`session not found: ${sessionID}`);
          const out = {
            id: session.id,
            model: structuredClone(session.model),
            ...(session.location ? { location: structuredClone(session.location) } : {}),
          };
          if (session.parentID !== undefined) out.parentID = session.parentID;
          return out;
        },
        async context({ sessionID }) {
          const session = host.sessions.get(sessionID);
          if (!session) throw new Error(`session not found: ${sessionID}`);
          return structuredClone(session.history);
        },
        async synthetic(args) {
          if (host.syntheticFailure) throw new Error("synthetic unavailable");
          host.feedback.push({ ...args });
          return { id: `synthetic_${host.feedback.length}` };
        },
        async hook(name, handler) {
          if (name === "context") {
            host.contextHooks.push(handler);
            return {
              dispose: async () => {
                host.disposed.push({ type: "session_hook", name });
                const index = host.contextHooks.indexOf(handler);
                if (index >= 0) host.contextHooks.splice(index, 1);
              },
            };
          }
          if (name === "experimental.idle") {
            if (host.idleHookRegistrationFails) {
              throw new Error("experimental.idle unsupported");
            }
            host.idleHooks.push(handler);
            return {
              dispose: async () => {
                host.disposed.push({ type: "session_hook", name });
                const index = host.idleHooks.indexOf(handler);
                if (index >= 0) host.idleHooks.splice(index, 1);
              },
            };
          }
          throw new Error(`unsupported session hook: ${name}`);
        },
      },
      event: {
        subscribe({ signal } = {}) {
          const subscriber = { queue: [], waiters: [], closed: false };
          host.eventSubscribers.push(subscriber);
          const close = () => {
            if (subscriber.closed) return;
            subscriber.closed = true;
            for (const waiter of subscriber.waiters.splice(0)) waiter(null);
          };
          if (signal) {
            if (signal.aborted) close();
            else signal.addEventListener("abort", close, { once: true });
          }
          return (async function* gen() {
            try {
              while (true) {
                if (subscriber.queue.length > 0) {
                  yield subscriber.queue.shift();
                  continue;
                }
                if (subscriber.closed) return;
                const value = await new Promise((resolve) => {
                  subscriber.waiters.push(resolve);
                  if (subscriber.closed) resolve(null);
                });
                if (subscriber.closed && value === null) return;
                if (value !== null) yield value;
              }
            } finally {
              signal?.removeEventListener("abort", close);
            }
          })();
        },
      },
    };
  }

  emit(event) {
    for (const subscriber of this.eventSubscribers) {
      if (subscriber.waiters.length > 0) subscriber.waiters.shift()(event);
      else subscriber.queue.push(event);
    }
  }

  async runContext(sessionID, { model, messages, system } = {}) {
    const session = this.sessions.get(sessionID);
    const event = {
      sessionID,
      agent: "build",
      model: model ?? session.model,
      system: system ?? [{ type: "text", text: "base system" }],
      messages: messages ?? historyToMessages(session.history),
      tools: [],
      options: {},
    };
    for (const hook of [...this.contextHooks]) await hook(event);
    return event;
  }

  async fireExecuteAfter(event) {
    for (const hook of [...this.executeAfterHooks]) await hook(event);
    return event;
  }

  async fireIdle(sessionID) {
    for (const hook of [...this.idleHooks]) await hook({ sessionID, background: [] });
  }

  async runTool(name, input, context) {
    const tool = this.tools.get(name);
    if (!tool) throw new Error(`tool not registered: ${name}`);
    return tool.execute(input, context);
  }

  async runCommand(name, sessionID, prompt) {
    const command = this.commands.get(name);
    if (!command) throw new Error(`command not registered: ${name}`);
    return command.execute({ sessionID, prompt });
  }

  async setup(plugin) {
    const cleanup = await plugin.setup(this.ctx);
    if (this.eventSubscribers.length === 0) {
      await waitFor(() => this.eventSubscribers.length > 0, { timeout: 500 });
    }
    return cleanup;
  }
}

function readState(sessionID, stateDir, env) {
  return loadSessionState(sessionID, stateDir, { env });
}

// ---------------------------------------------------------------------------
// 1. 插件加载与清理 + 模型元数据延迟加载竞态恢复
// ---------------------------------------------------------------------------

describe("插件加载与模型元数据竞态", () => {
  test("导出契约、正常注册与清理；首次 model.list 缺模型时后续请求重试命中", async () => {
    const dir = makeTempDir();
    const stateDir = join(dir, "xdg-state", "opencode", "live-compact");
    const configPath = join(dir, "live-compact.jsonc");
    writeFileSync(configPath, JSON.stringify({ enabled: true, allowSubAgents: true }), "utf8");
    const env = makeEnv(stateDir, dir);
    const model = makeModel({ limit: { context: 64000, output: 8192 } });
    const host = new MockHost({ configPath, modelResponses: [[], [model]] });
    host.registerSession("ses_race", {
      model: makeSessionModel(model.id, model.providerID),
      history: [
        userEntry("msg_u1", "hello"),
        assistantEntry("msg_a1", { text: "hi" }),
      ],
    });

    const plugin = createLiveCompactPlugin({ configPath, env });
    assert.equal(plugin.id, PLUGIN_ID);
    assert.equal(typeof plugin.setup, "function");
    assert.equal(PLUGIN_ID, "opencode-live-compact");

    const cleanup = await host.setup(plugin);
    assert.equal(typeof cleanup, "function");
    assert.ok(host.tools.has("live_compact_context"));
    assert.ok(host.commands.has("live-compact"));
    assert.equal(host.executeAfterHooks.length, 1);
    assert.equal(host.contextHooks.length, 1);
    assert.equal(host.idleHooks.length, 1);
    assert.equal(host.toolReloadCalls, 1);

    // 第一次请求：model.list 仅返回 []（模拟 setup 竞态）
    const first = await host.runContext("ses_race");
    assert.equal(host.modelListCalls, 1);
    assert.ok(first.system.some((part) => part.text.includes("<live_compact_instructions>")));

    // 第二次请求：缓存未命中后重新拉取并命中模型
    const second = await host.runContext("ses_race");
    assert.equal(host.modelListCalls, 2);
    assert.equal(
      second.system.filter((part) => part.text.includes("<live_compact_instructions>")).length,
      1,
      "系统提示不应重复注入",
    );

    // 第三次请求：命中缓存，不再调用 model.list
    await host.runContext("ses_race");
    assert.equal(host.modelListCalls, 2);

    const state = readState("ses_race", stateDir, env);
    assert.equal(state.lastModelRef.id, model.id);
    assert.equal(state.lastModelRef.providerID, "gateway");
    assert.equal(state.controllerSnapshot.window, 64000);

    await cleanup();
    assert.equal(host.tools.has("live_compact_context"), false);
    assert.equal(host.commands.has("live-compact"), false);
    assert.equal(host.executeAfterHooks.length, 0);
    assert.equal(host.contextHooks.length, 0);
    assert.equal(host.idleHooks.length, 0);
    assert.ok(host.disposed.length >= 3);
  });

  test("experimental.idle 注册失败时记录警告但不崩溃", async () => {
    const dir = makeTempDir();
    const stateDir = join(dir, "xdg-state", "opencode", "live-compact");
    const configPath = join(dir, "live-compact.jsonc");
    writeFileSync(configPath, JSON.stringify({ enabled: true }), "utf8");
    const env = makeEnv(stateDir, dir);
    const host = new MockHost({ configPath, models: [makeModel()] });
    host.idleHookRegistrationFails = true;
    const plugin = createLiveCompactPlugin({ configPath, env });
    const cleanup = await host.setup(plugin);
    assert.equal(host.idleHooks.length, 0);
    assert.equal(host.contextHooks.length, 1);
    assert.equal(host.executeAfterHooks.length, 1);
    await cleanup();
  });
});

// ---------------------------------------------------------------------------
// 2. L1 入站归档 + 精确召回 + fail-closed
// ---------------------------------------------------------------------------

describe("L1 入站归档与 live_compact_context 召回", () => {
  function buildHost(dir, { models = [makeModel()] } = {}) {
    const stateDir = join(dir, "xdg-state", "opencode", "live-compact");
    const configPath = join(dir, "live-compact.jsonc");
    writeFileSync(
      configPath,
      JSON.stringify({ enabled: true, allowSubAgents: true, debug: true }),
      "utf8",
    );
    const env = makeEnv(stateDir, dir);
    const host = new MockHost({ configPath, models });
    return { stateDir, configPath, env, host };
  }

  function executeEvent(sessionID, callId, text) {
    const content = `Read file big.txt, lines 1-2000\n${text}`;
    return {
      tool: "read",
      info: { name: "read" },
      codemode: false,
      sessionID,
      agent: "build",
      messageID: "msg_a_l1",
      id: callId,
      input: { path: "big.txt" },
      status: "completed",
      result: {
        output: { type: "text", offset: 1, content: text },
        content: [{ type: "text", text: content }],
        metadata: { truncated: false },
      },
    };
  }

  test("大输出归档为 preview 并可 read/find 精确召回", async () => {
    const dir = makeTempDir();
    const { stateDir, configPath, env, host } = buildHost(dir);
    host.registerSession("ses_l1", { history: [] });
    const plugin = createLiveCompactPlugin({ configPath, env });
    const cleanup = await host.setup(plugin);

    const original = bigOutput("L1_PAYLOAD_MARKER", 60000);
    const event = executeEvent("ses_l1", "call_l1", original);
    await host.fireExecuteAfter(event);

    assert.equal(typeof event.result.content, "string", "preview 应写回 event.result.content");
    assert.ok(event.result.content.includes("[shadow:ingress:call_l1]"));
    assert.ok(event.result.content.length < original.length / 4);
    assert.ok(
      !event.result.content.includes(original.split("\n")[500]),
      "preview 不应包含中段原文",
    );

    // Shadow 已落盘，state 已持久化
    const state = readState("ses_l1", stateDir, env);
    assert.equal(state.controllerSnapshot.stats.offloads, 1);
    assert.ok(state.controllerSnapshot.stats.saved > 0);

    // read 精确召回原文（按行分页）
    const archivedText = `Read file big.txt, lines 1-2000\n${original}`;
    const readResult = await host.runTool(
      "live_compact_context",
      { action: "read", target: "ingress:call_l1", offset: 2, limit: 3 },
      toolCtx("ses_l1", "call_read"),
    );
    const expectedLines = archivedText.split("\n").slice(1, 4).join("\n");
    assert.ok(readResult.content.includes(expectedLines), "read 应返回精确原文行");

    // find 在目标归档里查找
    const markerTail = original.split("\n").at(-1);
    const findTarget = await host.runTool(
      "live_compact_context",
      { action: "find", target: "ingress:call_l1", query: markerTail.slice(0, 24) },
      toolCtx("ses_l1", "call_find"),
    );
    const targetHits = JSON.parse(findTarget.content);
    assert.ok(Array.isArray(targetHits.hits) && targetHits.hits.length >= 1);

    // find 跨 Shadow 归档搜索
    const findGlobal = await host.runTool(
      "live_compact_context",
      { action: "find", query: "L1_PAYLOAD_MARKER" },
      toolCtx("ses_l1", "call_find2"),
    );
    const globalResult = JSON.parse(findGlobal.content);
    assert.ok(Array.isArray(globalResult.hits) && globalResult.hits.length >= 1);
    assert.equal(globalResult.hits[0].toolCallId, "ingress:call_l1");

    await cleanup();
  });

  test("Shadow 写入失败时 fail-closed，保持原文不变", async () => {
    const dir = makeTempDir();
    const stateDir = join(dir, "xdg-state", "opencode", "live-compact");
    const configPath = join(dir, "live-compact.jsonc");
    writeFileSync(configPath, JSON.stringify({ enabled: true, allowSubAgents: true }), "utf8");
    const env = makeEnv(stateDir, dir);
    // 占位文件阻塞 <stateDir>/shadow 目录创建
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(join(stateDir, "shadow"), "not a directory", "utf8");

    const host = new MockHost({ configPath, models: [makeModel()] });
    host.registerSession("ses_fail", { history: [] });
    const plugin = createLiveCompactPlugin({ configPath, env });
    const cleanup = await host.setup(plugin);

    const original = bigOutput("FAIL_CLOSED_PAYLOAD", 60000);
    const event = executeEvent("ses_fail", "call_fail", original);
    const originalContent = structuredClone(event.result.content);
    await host.fireExecuteAfter(event);

    assert.deepEqual(event.result.content, originalContent, "归档失败时必须保留原始内容");
    const state = readState("ses_fail", stateDir, env);
    assert.equal(state.controllerSnapshot?.stats?.offloads ?? 0, 0);
    await cleanup();
  });
});

// ---------------------------------------------------------------------------
// 3. L2 本地确定性小切端到端
// ---------------------------------------------------------------------------

describe("L2 本地确定性小切", () => {
  function l2History(callId = "call_l2", marker = "L2_PAYLOAD_MARKER", chars = 40000) {
    const output = bigOutput(marker, chars);
    return {
      output,
      history: [
        userEntry("msg_u1", "read the big file"),
        assistantEntry("msg_a1", {
          text: "reading big file",
          tools: [
            {
              id: callId,
              name: "read",
              input: { path: "big.txt" },
              output,
            },
          ],
        }),
        userEntry("msg_u2", "now summarize it"),
      ],
    };
  }

  test("experimental.idle 落盘 Shadow 与 state.cuts；context 投影为 spine-checkpoint 卡片且持久化历史不变；可 read cut:<id> 召回原文", async () => {
    const dir = makeTempDir();
    const stateDir = join(dir, "xdg-state", "opencode", "live-compact");
    const configPath = join(dir, "live-compact.jsonc");
    writeFileSync(
      configPath,
      JSON.stringify({
        enabled: true,
        allowSubAgents: true,
        localCutKeepRounds: 0,
        localCutChunkMin: 500,
      }),
      "utf8",
    );
    const env = makeEnv(stateDir, dir);
    const host = new MockHost({ configPath, models: [makeModel()] });
    const { output, history } = l2History();
    host.registerSession("ses_l2", { history });
    const plugin = createLiveCompactPlugin({ configPath, env });
    const cleanup = await host.setup(plugin);

    // 先跑一次 context 建立 lastModelRef 与状态
    await host.runContext("ses_l2");
    let state = readState("ses_l2", stateDir, env);
    assert.equal(state.lastModelRef.id, "opencode-go/deepseek-v4.1-flash");
    assert.equal(Object.keys(state.cuts).length, 0);

    // 触发实验性空闲钩子
    await host.fireIdle("ses_l2");
    state = readState("ses_l2", stateDir, env);
    assert.ok(state.cuts.call_l2, "state.cuts 应记录 call_l2");
    assert.ok(state.cuts.call_l2.cardText.startsWith("spine-checkpoint"));
    assert.ok(state.cuts.call_l2.backupPath);
    assert.ok(state.controllerSnapshot.stats.cuts >= 1);
    assert.ok(state.controllerSnapshot.stats.saved > 0);

    // 下一轮 context：投影为卡片，持久化历史保持原文
    const event = await host.runContext("ses_l2");
    const toolMessage = event.messages.find(
      (message) => message?.role === "tool" && Array.isArray(message.content),
    );
    assert.ok(toolMessage, "context 事件应包含 tool 消息");
    const part = toolMessage.content.find((item) => item?.id === "call_l2");
    assert.ok(part, "应找到 call_l2 的 tool-result");
    assert.equal(part.result.type, "text");
    assert.ok(part.result.value.startsWith("spine-checkpoint"), "应替换为 spine-checkpoint 卡片");
    assert.ok(part.result.value.includes("live_compact_context read cut:call_l2"));

    const persistedHistory = host.sessions.get("ses_l2").history;
    const assistant = persistedHistory.find((entry) => entry.id === "msg_a1");
    const toolPart = assistant.content.find((item) => item.type === "tool");
    assert.equal(toolPart.state.content[0].text, output, "持久化历史原文未被修改");

    // read cut:call_l2 召回原文
    const readResult = await host.runTool(
      "live_compact_context",
      { action: "read", target: "cut:call_l2", offset: 1, limit: 3 },
      toolCtx("ses_l2", "call_recall"),
    );
    const expectedLines = output.split("\n").slice(0, 3).join("\n");
    assert.ok(readResult.content.includes(expectedLines));

    await cleanup();
  });
});

// ---------------------------------------------------------------------------
// 4. 按模型覆盖单独关闭 L2（localCut: false）
// ---------------------------------------------------------------------------

describe("按模型覆盖 localCut", () => {
  test("模型 A（localCut:false）不产生 L2 切点且 context 看到原文；模型 B 正常小切", async () => {
    const dir = makeTempDir();
    const stateDir = join(dir, "xdg-state", "opencode", "live-compact");
    const configPath = join(dir, "live-compact.jsonc");
    writeFileSync(
      configPath,
      JSON.stringify({
        enabled: true,
        allowSubAgents: true,
        localCut: true,
        localCutKeepRounds: 0,
        localCutChunkMin: 500,
        models: {
          "model-a": { localCut: false },
        },
      }),
      "utf8",
    );
    const env = makeEnv(stateDir, dir);
    const modelA = makeModel({ providerID: "prov", id: "model-a", api: "chat" });
    const modelB = makeModel({ providerID: "prov", id: "model-b", api: "chat" });
    const host = new MockHost({ configPath, models: [modelA, modelB] });

    const outputA = bigOutput("MODEL_A_PAYLOAD", 40000);
    const outputB = bigOutput("MODEL_B_PAYLOAD", 40000);
    host.registerSession("ses_a", {
      model: { providerID: "prov", id: "model-a" },
      history: [
        userEntry("msg_u1", "read a"),
        assistantEntry("msg_a1", {
          text: "ok",
          tools: [{ id: "call_a", name: "read", input: { path: "a.txt" }, output: outputA }],
        }),
        userEntry("msg_u2", "summarize a"),
      ],
    });
    host.registerSession("ses_b", {
      model: { providerID: "prov", id: "model-b" },
      history: [
        userEntry("msg_u1", "read b"),
        assistantEntry("msg_a1", {
          text: "ok",
          tools: [{ id: "call_b", name: "read", input: { path: "b.txt" }, output: outputB }],
        }),
        userEntry("msg_u2", "summarize b"),
      ],
    });

    const plugin = createLiveCompactPlugin({ configPath, env });
    const cleanup = await host.setup(plugin);

    // 模型 A：context 建立 lastModelRef，idle 不产生 cut
    await host.runContext("ses_a");
    await host.fireIdle("ses_a");
    let stateA = readState("ses_a", stateDir, env);
    assert.deepEqual(stateA.cuts, {}, "模型 A 不应产生 L2 切点");
    assert.equal(stateA.controllerSnapshot.stats.cuts, 0);

    // 模型 B：context 建立 lastModelRef，idle 正常产生 cut
    await host.runContext("ses_b");
    await host.fireIdle("ses_b");
    const stateB = readState("ses_b", stateDir, env);
    assert.ok(stateB.cuts.call_b, "模型 B 应产生 L2 切点");
    assert.ok(stateB.controllerSnapshot.stats.cuts >= 1);

    // 模型 A 的 context 投影仍看到原文
    const eventA = await host.runContext("ses_a");
    const toolA = eventA.messages
      .find((message) => message?.role === "tool")
      .content.find((item) => item?.id === "call_a");
    assert.equal(toolA.result.value, outputA, "模型 A 应保留原文");
    assert.ok(!toolA.result.value.startsWith("spine-checkpoint"));

    // 模型 B 的 context 投影为卡片
    const eventB = await host.runContext("ses_b");
    const toolB = eventB.messages
      .find((message) => message?.role === "tool")
      .content.find((item) => item?.id === "call_b");
    assert.ok(toolB.result.value.startsWith("spine-checkpoint"));
    assert.ok(toolB.result.value.includes("cut:call_b"));

    // 状态文件确认模型 A 仍未产生 cuts
    stateA = readState("ses_a", stateDir, env);
    assert.deepEqual(stateA.cuts, {});
    await cleanup();
  });
});

// ---------------------------------------------------------------------------
// 5. L3 Penro 经济折叠闭环
// ---------------------------------------------------------------------------

describe("L3 Penro 经济折叠闭环", () => {
  test("step.ended 用量与成本估算 → notice → fold → 投影为 penro_directory 摘要 → read fold:<id> 召回", async () => {
    const dir = makeTempDir();
    const stateDir = join(dir, "xdg-state", "opencode", "live-compact");
    const configPath = join(dir, "live-compact.jsonc");
    writeFileSync(
      configPath,
      JSON.stringify({
        enabled: true,
        allowSubAgents: true,
        reserveTokens: 0,
        localCutKeepRounds: 0,
        localCutChunkMin: 500,
      }),
      "utf8",
    );
    const env = makeEnv(stateDir, dir);
    const model = makeModel({ limit: { context: 20000, output: 4096 } });
    const host = new MockHost({ configPath, models: [model] });
    const bigFoldText = bigOutput("FOLD_PAYLOAD_MARKER", 64000);
    const history = [
      userEntry("msg_u1", "read the big file"),
      assistantEntry("msg_a1", {
        text: "reading big file",
        tools: [
          {
            id: "call_fold_big",
            name: "read",
            input: { path: "fold.txt" },
            output: bigFoldText,
          },
        ],
      }),
      userEntry("msg_u2", "what did it contain?"),
    ];
    host.registerSession("ses_fold", {
      model: makeSessionModel(model.id, model.providerID),
      history,
    });

    const plugin = createLiveCompactPlugin({ configPath, env });
    const cleanup = await host.setup(plugin);

    // 连续 step.ended：cost=0，需要按模型单价自动补算
    host.emit({
      id: "evt_step_1",
      type: "session.step.ended",
      data: {
        sessionID: "ses_fold",
        assistantMessageID: "msg_step_1",
        finish: "tool-calls",
        cost: 0,
        tokens: { input: 400, output: 80, reasoning: 40, cache: { read: 8000, write: 0 } },
      },
    });
    await waitFor(() => readState("ses_fold", stateDir, env).lastUsage?.stepId === "msg_step_1");
    let state = readState("ses_fold", stateDir, env);
    // 400*0.15 + (80+40)*0.6 + 8000*0.003 = 60 + 72 + 24 = 156 → /1e6
    assert.ok(Math.abs(state.lastUsage.estimatedCost - 0.000156) < 1e-9);
    assert.equal(state.lastUsage.cached, 8000);

    host.emit({
      id: "evt_step_2",
      type: "session.step.ended",
      data: {
        sessionID: "ses_fold",
        assistantMessageID: "msg_step_2",
        finish: "stop",
        cost: 0,
        tokens: { input: 500, output: 100, reasoning: 50, cache: { read: 15500, write: 0 } },
      },
    });
    await waitFor(() => readState("ses_fold", stateDir, env).lastUsage?.stepId === "msg_step_2");
    state = readState("ses_fold", stateDir, env);
    // 500*0.15 + (100+50)*0.6 + 15500*0.003 = 75 + 90 + 46.5 = 211.5 → /1e6
    assert.ok(Math.abs(state.lastUsage.estimatedCost - 0.0002115) < 1e-9);
    assert.equal(state.lastUsage.totalInput, 16000);
    assert.equal(state.lastUsage.cached, 15500);
    assert.deepEqual(state.seenStepIds, ["msg_step_1", "msg_step_2"]);
    assert.equal(state.controllerSnapshot.steps, 2);
    assert.equal(state.controllerSnapshot.stats.input, 24400);
    assert.equal(state.controllerSnapshot.stats.cached, 23500);

    // 重复的 assistantMessageID 应去重
    host.emit({
      id: "evt_step_2_dup",
      type: "session.step.ended",
      data: {
        sessionID: "ses_fold",
        assistantMessageID: "msg_step_2",
        cost: 0,
        tokens: { input: 9999, output: 1, reasoning: 0, cache: { read: 0, write: 0 } },
      },
    });
    await sleep(30);
    state = readState("ses_fold", stateDir, env);
    assert.deepEqual(state.seenStepIds, ["msg_step_1", "msg_step_2"]);
    assert.equal(state.controllerSnapshot.steps, 2);

    // context：触发 <live_compact_notice> 临时尾注（不污染持久化历史）
    const event1 = await host.runContext("ses_fold");
    const noticeMessage = event1.messages.at(-1);
    assert.equal(noticeMessage.role, "user");
    const noticeText = noticeMessage.content.map((block) => block.text ?? "").join("");
    assert.ok(noticeText.includes("<live_compact_notice>"), "应注入临时 notice");
    assert.ok(noticeText.includes("Completed ranges: r2"), "notice 应列出可折叠的短句柄 group id");
    assert.equal(noticeText.includes("rmsg_a1"), false, "notice 不应暴露原始高熵 group id");
    assert.ok(
      !JSON.stringify(host.sessions.get("ses_fold").history).includes("<live_compact_notice>"),
      "notice 不得写入持久化历史",
    );

    // 模型单独调用 live_compact_context fold；先模拟宿主把维护工具调用写入历史
    const foldCallId = "call_fold_ctx";
    const foldChanges = [
      { start_id: "rmsg_a1", text: "Read big file; content summarized for ongoing work." },
    ];
    const maintenanceEntry = assistantEntry("msg_maint", {
      finish: "tool-calls",
      tools: [
        {
          id: foldCallId,
          name: "live_compact_context",
          input: { action: "fold", changes: foldChanges },
          output: "",
          status: "running",
        },
      ],
    });
    host.sessions.get("ses_fold").history.push(maintenanceEntry);

    const foldResult = await host.runTool(
      "live_compact_context",
      { action: "fold", changes: foldChanges },
      toolCtx("ses_fold", foldCallId),
    );
    const receipt = JSON.parse(foldResult.content);
    assert.equal(receipt.ok, true);
    assert.equal(receipt.applied, 1);

    state = readState("ses_fold", stateDir, env);
    assert.equal(state.folds.length, 1);
    const foldId = state.folds[0].id;
    assert.ok(foldId.startsWith("fold:"));
    assert.equal(state.folds[0].firstSourceId, "msg_a1");
    assert.ok(state.folds[0].summaryText.includes("<penro_directory>"));
    assert.ok(state.receipts[foldCallId]);
    assert.equal(state.controllerSnapshot.stats.folds, 1);

    // 模拟维护工具结果完成写入历史
    const maintenanceTool = maintenanceEntry.content.find((part) => part.type === "tool");
    maintenanceTool.state = {
      status: "completed",
      input: maintenanceTool.state.input,
      content: [{ type: "text", text: foldResult.content }],
    };

    // 下一轮 context：投影为带 <penro_directory> 的摘要 + penro_receipt
    const event2 = await host.runContext("ses_fold");
    const summaryMessage = event2.messages.find(
      (message) => message?.id === "msg_a1" && message.role === "assistant",
    );
    assert.ok(summaryMessage, "应找到折叠后的摘要消息");
    const summaryText = summaryMessage.content.map((block) => block.text ?? "").join("");
    assert.ok(summaryText.includes("<penro_directory>"));
    assert.ok(summaryText.includes("Read big file; content summarized"));
    assert.ok(summaryText.includes(`[shadow:${foldId}]`));
    const projectedJson = JSON.stringify(event2.messages);
    assert.ok(!projectedJson.includes("FOLD_PAYLOAD_MARKER"), "折叠后请求视图不应包含原文");
    const projectedToolResultIds = event2.messages
      .filter((message) => message?.role === "tool")
      .flatMap((message) =>
        (message.content ?? [])
          .filter((part) => part?.type === "tool-result")
          .map((part) => part.id),
      );
    assert.ok(
      !projectedToolResultIds.includes("call_fold_big"),
      "被折叠的 tool-result 应被移除",
    );
    const receiptMessage = event2.messages.find((message) => message?.role === "tool");
    assert.ok(receiptMessage, "维护调用的 tool 消息应保留并替换为回执");
    assert.ok(receiptMessage.content[0].result.value.includes("<penro_receipt>"));

    // 持久化历史仍未改变
    const persistedAssistant = host.sessions
      .get("ses_fold")
      .history.find((entry) => entry.id === "msg_a1");
    const persistedTool = persistedAssistant.content.find((part) => part.type === "tool");
    assert.equal(persistedTool.state.content[0].text, bigFoldText);

    // read fold:<id> 召回原文
    const readFold = await host.runTool(
      "live_compact_context",
      { action: "read", target: foldId },
      toolCtx("ses_fold", "call_read_fold"),
    );
    assert.ok(readFold.content.includes("FOLD_PAYLOAD_MARKER"));

    await cleanup();
  });
});

// ---------------------------------------------------------------------------
// 6. 跨进程持久化
// ---------------------------------------------------------------------------

describe("跨进程持久化", () => {
  test("销毁第一个插件实例后，同 stateDir 的第二个实例恢复 L2 cuts、L3 folds、stats 与 sessionOverrides", async () => {
    const dir = makeTempDir();
    const stateDir = join(dir, "xdg-state", "opencode", "live-compact");
    const configPath = join(dir, "live-compact.jsonc");
    writeFileSync(
      configPath,
      JSON.stringify({
        enabled: true,
        allowSubAgents: true,
        reserveTokens: 0,
        localCutKeepRounds: 0,
        localCutChunkMin: 500,
      }),
      "utf8",
    );
    const env = makeEnv(stateDir, dir);
    const model = makeModel({ limit: { context: 20000, output: 4096 } });
    const foldOutput = bigOutput("PERSIST_FOLD_MARKER", 64000);
    const cutOutput = bigOutput("PERSIST_CUT_MARKER", 32000);

    const initialHistory = () => [
      userEntry("msg_u1", "start"),
      assistantEntry("msg_a1", {
        text: "read fold file",
        tools: [
          {
            id: "call_fold_big",
            name: "read",
            input: { path: "fold.txt" },
            output: foldOutput,
          },
        ],
      }),
      assistantEntry("msg_a2", {
        text: "read l2 file",
        tools: [
          {
            id: "call_l2_big",
            name: "read",
            input: { path: "l2.txt" },
            output: cutOutput,
          },
        ],
      }),
      userEntry("msg_u2", "summarize"),
    ];

    // ---- 第一个进程 ----
    const host1 = new MockHost({ configPath, models: [model] });
    host1.registerSession("ses_persist", {
      model: makeSessionModel(model.id, model.providerID),
      history: initialHistory(),
    });
    let cleanup1 = await host1.setup(createLiveCompactPlugin({ configPath, env }));

    const event1 = await host1.runContext("ses_persist");
    const noticeText = event1.messages
      .at(-1)
      .content.map((block) => block.text ?? "")
      .join("");
    assert.ok(noticeText.includes("<live_compact_notice>"));

    // fold G1（rmsg_a1）
    const foldCallId = "call_fold_persist";
    const foldChanges = [{ start_id: "rmsg_a1", text: "First big file summarized." }];
    const maintenanceEntry = assistantEntry("msg_maint", {
      finish: "tool-calls",
      tools: [
        {
          id: foldCallId,
          name: "live_compact_context",
          input: { action: "fold", changes: foldChanges },
          output: "",
          status: "running",
        },
      ],
    });
    host1.sessions.get("ses_persist").history.push(maintenanceEntry);
    const foldResult = await host1.runTool(
      "live_compact_context",
      { action: "fold", changes: foldChanges },
      toolCtx("ses_persist", foldCallId),
    );
    assert.equal(JSON.parse(foldResult.content).ok, true);
    const mt = maintenanceEntry.content.find((part) => part.type === "tool");
    mt.state = {
      status: "completed",
      input: mt.state.input,
      content: [{ type: "text", text: foldResult.content }],
    };

    // L2：idle 对剩余 G2 产生 cut
    await host1.fireIdle("ses_persist");
    let state = readState("ses_persist", stateDir, env);
    assert.equal(state.folds.length, 1);
    assert.ok(state.cuts.call_l2_big, "L2 应切分剩余 group");
    const foldId = state.folds[0].id;

    // /live-compact preset experimental 写入 sessionOverrides
    await host1.runCommand(
      "live-compact",
      "ses_persist",
      "/live-compact preset experimental",
    );
    assert.ok(host1.feedback.at(-1).text.includes("preset 已设置为 `experimental`"));
    state = readState("ses_persist", stateDir, env);
    assert.equal(state.sessionOverrides.preset, "experimental");
    const statsBefore = structuredClone(state.controllerSnapshot.stats);
    assert.ok(statsBefore.cuts >= 1);
    assert.equal(statsBefore.folds, 1);

    await cleanup1();
    cleanup1 = null;

    // ---- 第二个进程（全新插件实例，同 stateDir）----
    const host2 = new MockHost({ configPath, models: [model] });
    host2.registerSession("ses_persist", {
      model: makeSessionModel(model.id, model.providerID),
      history: structuredClone(host1.sessions.get("ses_persist").history),
    });
    const cleanup2 = await host2.setup(createLiveCompactPlugin({ configPath, env }));

    // 命令状态报告应反映恢复后的 cuts / folds / stats / overrides
    await host2.runCommand("live-compact", "ses_persist", "/live-compact status");
    const statusText = host2.feedback.at(-1).text;
    assert.ok(statusText.includes("已记录 cut：1"), `status 应显示恢复的 cuts: ${statusText}`);
    assert.ok(statusText.includes("已折叠：1"), `status 应显示恢复的 folds: ${statusText}`);
    assert.ok(/cuts=1/.test(statusText), "stats 应恢复 cuts=1");
    assert.ok(/folds=1/.test(statusText), "stats 应恢复 folds=1");
    assert.ok(statusText.includes('"preset":"experimental"'), "sessionOverrides 应恢复");
    assert.ok(statusText.includes("preset：experimental"));

    // 第二个实例的 context 投影应无缝恢复 L3 摘要与 L2 卡片
    const event2 = await host2.runContext("ses_persist");
    const summaryMessage = event2.messages.find(
      (message) => message?.id === "msg_a1" && message.role === "assistant",
    );
    assert.ok(summaryMessage, "恢复后应投影 L3 折叠摘要");
    assert.ok(
      summaryMessage.content.map((b) => b.text ?? "").join("").includes(`[shadow:${foldId}]`),
    );
    const toolMessage = event2.messages.find((message) => message?.role === "tool");
    assert.ok(toolMessage);
    const cutPart = toolMessage.content.find((item) => item?.id === "call_l2_big");
    assert.ok(cutPart, "恢复后仍应保留 L2 cut 的 tool-result");
    assert.ok(cutPart.result.value.startsWith("spine-checkpoint"));
    assert.ok(cutPart.result.value.includes("cut:call_l2_big"));

    const restoredState = readState("ses_persist", stateDir, env);
    assert.equal(restoredState.sessionOverrides.preset, "experimental");
    assert.equal(restoredState.folds.length, 1);
    assert.ok(restoredState.cuts.call_l2_big);
    assert.ok(restoredState.controllerSnapshot.stats.folds >= 1);
    assert.ok(restoredState.controllerSnapshot.stats.cuts >= 1);

    await cleanup2();
  });
});

// ---------------------------------------------------------------------------
// 7. /live-compact 命令与子代理过滤
// ---------------------------------------------------------------------------

describe("/live-compact 命令", () => {
  function commandHost(dir) {
    const stateDir = join(dir, "xdg-state", "opencode", "live-compact");
    const configPath = join(dir, "live-compact.jsonc");
    writeFileSync(
      configPath,
      JSON.stringify({
        enabled: true,
        allowSubAgents: false,
        localCutKeepRounds: 0,
        localCutChunkMin: 500,
      }),
      "utf8",
    );
    const env = makeEnv(stateDir, dir);
    const host = new MockHost({ configPath, models: [makeModel()] });
    return { stateDir, configPath, env, host };
  }

  test("status / local-cut off / freeze / unfreeze / preset / reset", async () => {
    const dir = makeTempDir();
    const { stateDir, configPath, env, host } = commandHost(dir);
    const output = bigOutput("CMD_PAYLOAD_MARKER", 40000);
    host.registerSession("ses_cmd", {
      history: [
        userEntry("msg_u1", "read"),
        assistantEntry("msg_a1", {
          text: "ok",
          tools: [{ id: "call_cmd", name: "read", input: { path: "big.txt" }, output }],
        }),
        userEntry("msg_u2", "summarize"),
      ],
    });
    const freezeOutput = bigOutput("FREEZE_PAYLOAD_MARKER", 40000);
    host.registerSession("ses_freeze", {
      history: [
        userEntry("msg_u1", "read"),
        assistantEntry("msg_a1", {
          text: "ok",
          tools: [{ id: "call_freeze", name: "read", input: { path: "big.txt" }, output: freezeOutput }],
        }),
        userEntry("msg_u2", "summarize"),
      ],
    });

    const cleanup = await host.setup(createLiveCompactPlugin({ configPath, env }));

    // ses_cmd: context → idle 产生 cut
    await host.runContext("ses_cmd");
    await host.fireIdle("ses_cmd");
    let state = readState("ses_cmd", stateDir, env);
    assert.ok(state.cuts.call_cmd);

    // status
    await host.runCommand("live-compact", "ses_cmd", "/live-compact status");
    let feedback = host.feedback.at(-1).text;
    assert.ok(feedback.includes("## Live Compact 状态"));
    assert.ok(feedback.includes("已记录 cut：1"));
    assert.ok(feedback.includes("preset：latest"));

    // local-cut off：context 看到原文
    await host.runCommand("live-compact", "ses_cmd", "/live-compact local-cut off");
    feedback = host.feedback.at(-1).text;
    assert.ok(feedback.includes("`localCut` 已关闭"));
    state = readState("ses_cmd", stateDir, env);
    assert.equal(state.sessionOverrides.localCut, false);
    const offEvent = await host.runContext("ses_cmd");
    const offTool = offEvent.messages
      .find((message) => message?.role === "tool")
      .content.find((item) => item?.id === "call_cmd");
    assert.equal(offTool.result.value, output, "local-cut off 后 context 应看到原文");

    // preset experimental
    await host.runCommand("live-compact", "ses_cmd", "/live-compact preset experimental");
    feedback = host.feedback.at(-1).text;
    assert.ok(feedback.includes("preset 已设置为 `experimental`"));
    state = readState("ses_cmd", stateDir, env);
    assert.equal(state.sessionOverrides.preset, "experimental");
    assert.equal(state.controllerSnapshot.settings.preset, "experimental");

    // reset
    await host.runCommand("live-compact", "ses_cmd", "/live-compact reset");
    feedback = host.feedback.at(-1).text;
    assert.ok(feedback.includes("已清除当前会话的所有覆写"));
    state = readState("ses_cmd", stateDir, env);
    assert.deepEqual(state.sessionOverrides, {});

    // freeze / unfreeze（独立会话）
    await host.runContext("ses_freeze");
    await host.runCommand("live-compact", "ses_freeze", "/live-compact freeze");
    assert.ok(host.feedback.at(-1).text.includes("已冻结"));
    let freezeState = readState("ses_freeze", stateDir, env);
    assert.equal(freezeState.sessionOverrides.frozen, true);
    await host.fireIdle("ses_freeze");
    freezeState = readState("ses_freeze", stateDir, env);
    assert.deepEqual(freezeState.cuts, {}, "冻结会话不应产生新 L2 切点");

    await host.runCommand("live-compact", "ses_freeze", "/live-compact unfreeze");
    assert.ok(host.feedback.at(-1).text.includes("已解冻"));
    await host.fireIdle("ses_freeze");
    freezeState = readState("ses_freeze", stateDir, env);
    assert.ok(freezeState.cuts.call_freeze, "解冻后 L2 小切恢复");

    await cleanup();
  });
});

describe("子代理过滤", () => {
  test("parentID 存在且 allowSubAgents:false 时跳过 L1/L2/L3 改写，但允许显式 read 已归档内容", async () => {
    const dir = makeTempDir();
    const stateDir = join(dir, "xdg-state", "opencode", "live-compact");
    const configPath = join(dir, "live-compact.jsonc");
    writeFileSync(
      configPath,
      JSON.stringify({
        enabled: true,
        allowSubAgents: false,
        localCutKeepRounds: 0,
        localCutChunkMin: 500,
      }),
      "utf8",
    );
    const env = makeEnv(stateDir, dir);
    const host = new MockHost({ configPath, models: [makeModel()] });
    const big = bigOutput("SUB_PAYLOAD_MARKER", 40000);
    host.registerSession("ses_sub", {
      parentID: "ses_parent",
      history: [
        userEntry("msg_u1", "read"),
        assistantEntry("msg_a1", {
          text: "ok",
          tools: [{ id: "call_sub_big", name: "read", input: { path: "big.txt" }, output: big }],
        }),
        userEntry("msg_u2", "summarize"),
      ],
    });
    // 预置一条归档，验证显式 read 仍可用
    rememberOriginal(
      {
        targetId: "ingress:call_sub_archived",
        toolCallId: "ingress:call_sub_archived",
        toolName: "read",
        archiveKind: "ingress",
        text: "SUB_ARCHIVED_SECRET_PAYLOAD",
      },
      "ses_sub",
      shadowRoot({ stateDir }),
    );

    const cleanup = await host.setup(createLiveCompactPlugin({ configPath, env }));

    // context 不注入指令、不改写
    const event = await host.runContext("ses_sub");
    assert.ok(
      !event.system.some((part) => part.text.includes("<live_compact_instructions>")),
      "子代理不应注入系统提示",
    );
    assert.ok(
      !JSON.stringify(event.messages).includes("spine-checkpoint"),
      "子代理不应应用投影",
    );

    // execute.after 跳过（保持原文）
    const l1Event = {
      tool: "read",
      info: { name: "read" },
      codemode: false,
      sessionID: "ses_sub",
      agent: "build",
      messageID: "msg_a_sub",
      id: "call_sub_l1",
      input: { path: "big.txt" },
      status: "completed",
      result: {
        output: { type: "text", content: big },
        content: [{ type: "text", text: big }],
        metadata: {},
      },
    };
    const originalContent = structuredClone(l1Event.result.content);
    await host.fireExecuteAfter(l1Event);
    assert.deepEqual(l1Event.result.content, originalContent, "子代理 L1 应跳过");

    // experimental.idle 跳过（不产生 cuts）
    await host.fireIdle("ses_sub");
    const state = readState("ses_sub", stateDir, env);
    assert.deepEqual(state.cuts, {}, "子代理不应产生 L2 切点");
    assert.equal(state.controllerSnapshot, null);

    // 显式 read 已归档内容仍然可用
    const readResult = await host.runTool(
      "live_compact_context",
      { action: "read", target: "ingress:call_sub_archived" },
      toolCtx("ses_sub", "call_read_sub"),
    );
    assert.ok(readResult.content.includes("SUB_ARCHIVED_SECRET_PAYLOAD"));

    await cleanup();
  });
});

// ---------------------------------------------------------------------------
// 8. 回归：含 synthetic 子代理回传消息的 L3 fold 与多工作区实例共享状态
// ---------------------------------------------------------------------------

describe("回归：synthetic 消息一致性与多工作区实例事件去重", () => {
  test("含 synthetic / skill / location-switched / 非后台 shell 消息时，notice 后执行 fold 成功且不报 No current fold notice", async () => {
    const dir = makeTempDir();
    const stateDir = join(dir, "xdg-state", "opencode", "live-compact");
    const configPath = join(dir, "live-compact.jsonc");
    writeFileSync(
      configPath,
      JSON.stringify({
        enabled: true,
        localCut: false,
        stageFold: true,
        reserveTokens: 0,
        foldConservatism: 1,
      }),
      "utf8",
    );
    const env = makeEnv(stateDir, dir);
    const model = makeModel({ limit: { context: 20000, output: 4096 } });
    const host = new MockHost({ configPath, models: [model] });
    const big1 = bigOutput("SYN_FOLD_FACT_ALPHA", 64000);
    const big2 = bigOutput("SYN_FOLD_FACT_BETA", 32000);

    host.registerSession("ses_syn_fold", {
      model: makeSessionModel(model.id, model.providerID),
      history: [
        userEntry("msg_u1", "start orchestration"),
        assistantEntry("msg_a1", {
          text: "read alpha",
          tools: [{ id: "call_alpha", name: "read", input: { path: "alpha.txt" }, output: big1 }],
        }),
        {
          id: "msg_syn1",
          type: "synthetic",
          text: '<background-result kind="subagent" state="completed">subagent alpha finished</background-result>',
        },
        {
          id: "msg_loc1",
          type: "location-switched",
          location: { directory: "/tmp/workspace-a" },
        },
        {
          id: "msg_sh1",
          type: "shell",
          command: "git status",
          output: { output: "clean" },
        },
        assistantEntry("msg_a2", {
          text: "read beta",
          tools: [{ id: "call_beta", name: "read", input: { path: "beta.txt" }, output: big2 }],
        }),
        {
          id: "msg_syn2",
          type: "synthetic",
          text: '<background-result kind="subagent" state="completed">subagent beta finished</background-result>',
        },
      ],
    });

    const cleanup = await host.setup(createLiveCompactPlugin({ configPath, env }));

    const ctxEvent = await host.runContext("ses_syn_fold");
    const noticeText = ctxEvent.messages
      .at(-1)
      .content.map((b) => b.text ?? "")
      .join("");
    assert.ok(noticeText.includes("<live_compact_notice>"), "应向包含 synthetic 的会话注入 fold notice");

    const foldCallId = "call_fold_syn";
    const foldChanges = [{ start_id: "rmsg_a1", text: "Alpha work folded cleanly." }];
    host.sessions.get("ses_syn_fold").history.push(
      assistantEntry("msg_fold_syn", {
        finish: "tool-calls",
        tools: [
          {
            id: foldCallId,
            name: "live_compact_context",
            input: { action: "fold", changes: foldChanges },
            output: "",
            status: "running",
          },
        ],
      }),
    );

    const foldRes = await host.runTool(
      "live_compact_context",
      { action: "fold", changes: foldChanges },
      toolCtx("ses_syn_fold", foldCallId),
    );
    const parsed = JSON.parse(foldRes.content);
    assert.equal(parsed.ok, true, "含 synthetic 消息时 fold 必须校验通过");
    assert.equal(parsed.applied, 1);

    const foldState = readState("ses_syn_fold", stateDir, env);
    assert.equal(foldState.folds.length, 1);
    const readBack = await host.runTool(
      "live_compact_context",
      { action: "read", target: foldState.folds[0].target },
      toolCtx("ses_syn_fold", "call_recall_syn"),
    );
    assert.ok(readBack.content.includes("SYN_FOLD_FACT_ALPHA"), "应能从 fold 归档召回原文");

    await cleanup();
  });

  test("同进程多工作区插件实例共享会话池：全局事件只记账一次且不覆写 cuts 与 fold grant", async () => {
    const dir = makeTempDir();
    const stateDir = join(dir, "xdg-state", "opencode", "live-compact");
    const configPath = join(dir, "live-compact.jsonc");
    writeFileSync(
      configPath,
      JSON.stringify({
        enabled: true,
        localCut: true,
        stageFold: true,
        reserveTokens: 0,
        localCutKeepRounds: 0,
        localCutChunkMin: 400,
        localCutGuardUserSpans: 0,
        localCutMaxRewriteRatio: 0,
      }),
      "utf8",
    );
    const env = makeEnv(stateDir, dir);
    const model = makeModel({ limit: { context: 20000, output: 4096 } });

    // 模拟 3 个活跃工作区在同一个 opencode serve 进程中各挂载一次插件
    const hostA = new MockHost({ configPath, models: [model] });
    const hostB = new MockHost({ configPath, models: [model] });
    const hostC = new MockHost({ configPath, models: [model] });

    const big1 = bigOutput("MULTI_INST_A", 64000);
    const big2 = bigOutput("MULTI_INST_B", 16000);
    hostA.registerSession("ses_multi", {
      model: makeSessionModel(model.id, model.providerID),
      history: [
        userEntry("msg_u1", "start"),
        assistantEntry("msg_a1", {
          text: "first",
          tools: [{ id: "call_m1", name: "read", input: { path: "a.txt" }, output: big1 }],
        }),
        assistantEntry("msg_a2", {
          text: "second",
          tools: [{ id: "call_m2", name: "read", input: { path: "b.txt" }, output: big2 }],
        }),
        userEntry("msg_u2", "continue"),
      ],
    });

    const cleanupA = await hostA.setup(createLiveCompactPlugin({ configPath, env }));
    const cleanupB = await hostB.setup(createLiveCompactPlugin({ configPath, env }));
    const cleanupC = await hostC.setup(createLiveCompactPlugin({ configPath, env }));

    // 先由三个实例都收到一条 step.ended（广播同一全局事件），确认只记账一次
    const stepEvent1 = {
      type: "session.step.ended",
      data: {
        sessionID: "ses_multi",
        assistantMessageID: "msg_a1",
        model: makeSessionModel(model.id, model.providerID),
        tokens: { input: 1000, output: 100, reasoning: 0, cache: { read: 5000, write: 0 } },
        cost: 0,
      },
    };
    hostA.emit(stepEvent1);
    hostB.emit(stepEvent1);
    hostC.emit(stepEvent1);

    await waitFor(() => {
      const s = readState("ses_multi", stateDir, env);
      return s.seenStepIds?.includes("msg_a1");
    });
    await sleep(40);
    let state = readState("ses_multi", stateDir, env);
    assert.equal(state.controllerSnapshot.stats.input, 6000, "3 个实例广播同一 step 事件只能记账 1 次");

    // 工作区 A 执行 idle 产生 L2 cuts，再执行 context 生成 fold notice/grant
    await hostA.fireIdle("ses_multi");
    state = readState("ses_multi", stateDir, env);
    const cutsBeforeBroadcast = Object.keys(state.cuts).length;
    assert.ok(cutsBeforeBroadcast >= 1, "工作区 A 应落盘 L2 cuts");

    // 再把第二条 step.ended 广播给全部 3 个实例，确保工作区 B/C 不会用陈旧快照覆写 cuts
    const stepEvent2 = {
      type: "session.step.ended",
      data: {
        sessionID: "ses_multi",
        assistantMessageID: "msg_a2",
        model: makeSessionModel(model.id, model.providerID),
        tokens: { input: 500, output: 50, reasoning: 0, cache: { read: 5500, write: 0 } },
        cost: 0,
      },
    };
    hostB.emit(stepEvent2);
    hostC.emit(stepEvent2);
    hostA.emit(stepEvent2);

    await waitFor(() => {
      const s = readState("ses_multi", stateDir, env);
      return s.seenStepIds?.includes("msg_a2");
    });
    await sleep(40);
    state = readState("ses_multi", stateDir, env);
    assert.equal(
      Object.keys(state.cuts).length,
      cutsBeforeBroadcast,
      "广播 step.ended 后磁盘上的 L2 cuts 不得被其他工作区实例覆写清零",
    );
    assert.equal(
      state.controllerSnapshot.stats.input,
      12000,
      "累计 input 应严格等于 6000 + 6000（无 3 倍重复记账）",
    );

    // 销毁工作区 B/C 后，工作区 A 的状态池仍存活可用；全部销毁后重新启动仍能从磁盘恢复
    await cleanupB();
    await cleanupC();
    const ctxAfter = await hostA.runContext("ses_multi");
    assert.ok(JSON.stringify(ctxAfter.messages).includes("spine-checkpoint"));
    await cleanupA();

    const hostRestart = new MockHost({ configPath, models: [model] });
    hostRestart.registerSession("ses_multi", {
      model: makeSessionModel(model.id, model.providerID),
      history: hostA.sessions.get("ses_multi").history,
    });
    const cleanupRestart = await hostRestart.setup(createLiveCompactPlugin({ configPath, env }));
    const ctxRestart = await hostRestart.runContext("ses_multi");
    assert.ok(
      JSON.stringify(ctxRestart.messages).includes("spine-checkpoint"),
      "全部实例销毁重启后，仍能从磁盘完整恢复 L2 cuts",
    );
    await cleanupRestart();
  });

  test("含 provider.internal 断连失败 assistant 时（模拟 seq=993），notice 后 fold 校验通过", async () => {
    const dir = makeTempDir();
    const stateDir = join(dir, "xdg-state", "opencode", "live-compact");
    const configPath = join(dir, "live-compact.jsonc");
    writeFileSync(
      configPath,
      JSON.stringify({
        enabled: true,
        localCut: false,
        stageFold: true,
        reserveTokens: 0,
        foldConservatism: 1,
      }),
      "utf8",
    );
    const env = makeEnv(stateDir, dir);
    const model = makeModel({ limit: { context: 20000, output: 4096 } });
    const host = new MockHost({ configPath, models: [model] });
    const big1 = bigOutput("EOF_FOLD_FACT_ALPHA", 64000);
    const big2 = bigOutput("EOF_FOLD_FACT_BETA", 24000);

    const history = [
      userEntry("msg_u1", "start"),
      assistantEntry("msg_a1", {
        text: "read alpha",
        tools: [{ id: "call_a1", name: "read", input: { path: "alpha.txt" }, output: big1 }],
      }),
      // 模拟 OpenCode 实机 seq=993：provider.internal 断连且工具从未运行（无 time.ran）
      {
        id: "msg_eof_993",
        type: "assistant",
        agent: "orchestrator",
        finish: "error",
        error: { type: "provider.internal", message: "unexpected EOF" },
        content: [
          { type: "reasoning", text: "interrupted thought" },
          {
            type: "tool",
            id: "call_eof_993",
            name: "shell",
            executed: false,
            time: { created: 1000, completed: 1001 },
            state: {
              status: "error",
              input: {},
              error: { type: "provider.internal", message: "unexpected EOF" },
            },
          },
        ],
      },
      assistantEntry("msg_a2", {
        text: "read beta",
        tools: [{ id: "call_a2", name: "read", input: { path: "beta.txt" }, output: big2 }],
      }),
      userEntry("msg_u2", "continue"),
    ];
    host.registerSession("ses_eof_fold", {
      model: makeSessionModel(model.id, model.providerID),
      history,
    });

    const cleanup = await host.setup(createLiveCompactPlugin({ configPath, env }));

    // 模拟真实 OpenCode V2 ih()：event.messages 不包含 msg_eof_993 及其未运行工具，但含 1 条 system 消息
    const hostMessages = [
      ...historyToMessages(history.filter((h) => h.id !== "msg_eof_993")),
      { role: "system", content: "Today's date is now: Tue Dec 29 2026" },
    ];
    const ctxEvent = await host.runContext("ses_eof_fold", { messages: hostMessages });
    const noticeText = ctxEvent.messages
      .at(-1)
      .content.map((b) => b.text ?? "")
      .join("");
    assert.ok(noticeText.includes("<live_compact_notice>"));

    const foldCallId = "call_fold_eof";
    const foldChanges = [{ start_id: "rmsg_a1", text: "Alpha work folded cleanly." }];
    host.sessions.get("ses_eof_fold").history.push(
      assistantEntry("msg_fold_eof", {
        finish: "tool-calls",
        tools: [
          {
            id: foldCallId,
            name: "live_compact_context",
            input: { action: "fold", changes: foldChanges },
            output: "",
            status: "running",
          },
        ],
      }),
    );

    const foldRes = await host.runTool(
      "live_compact_context",
      { action: "fold", changes: foldChanges },
      toolCtx("ses_eof_fold", foldCallId),
    );
    const parsed = JSON.parse(foldRes.content);
    assert.equal(parsed.ok, true, "含 provider.internal 失败条目时 fold 必须校验通过");
    assert.equal(parsed.applied, 1);

    await cleanup();
  });

  test("方案 A 对账：上游插件导致历史前缀差异且尾锚未变时安全复用 context 前缀；真实上下文变更仍严格拒绝", async () => {
    const dir = makeTempDir();
    const stateDir = join(dir, "xdg-state", "opencode", "live-compact");
    const configPath = join(dir, "live-compact.jsonc");
    writeFileSync(
      configPath,
      JSON.stringify({
        enabled: true,
        localCut: false,
        stageFold: true,
        reserveTokens: 0,
        foldConservatism: 1,
      }),
      "utf8",
    );
    const env = makeEnv(stateDir, dir);
    const model = makeModel({ limit: { context: 20000, output: 4096 } });
    const host = new MockHost({ configPath, models: [model] });
    const big1 = bigOutput("RECONCILE_ALPHA", 64000);
    const big2 = bigOutput("RECONCILE_BETA", 24000);

    const history = [
      userEntry("msg_u1", "start"),
      assistantEntry("msg_a1", {
        text: "read alpha",
        tools: [{ id: "call_r1", name: "read", input: { path: "a.txt" }, output: big1 }],
      }),
      assistantEntry("msg_a2", {
        text: "read beta",
        tools: [{ id: "call_r2", name: "read", input: { path: "b.txt" }, output: big2 }],
      }),
      userEntry("msg_u2", "go on"),
    ];
    host.registerSession("ses_reconcile", {
      model: makeSessionModel(model.id, model.providerID),
      history,
    });

    const cleanup = await host.setup(createLiveCompactPlugin({ configPath, env }));

    // 1) 模拟上游插件在 onContext 前额外注入了一条历史前导消息（history 中不存在），但尾部锚点 msg_u2 一致
    const messagesWithUpstreamExtra = [
      { id: "msg_upstream_injected", role: "user", content: [{ type: "text", text: "upstream preamble" }] },
      ...historyToMessages(history),
    ];
    const ctx1 = await host.runContext("ses_reconcile", { messages: messagesWithUpstreamExtra });
    assert.ok(JSON.stringify(ctx1.messages.at(-1)).includes("<live_compact_notice>"));

    const foldCallId = "call_fold_rec";
    const foldChanges = [{ start_id: "rmsg_a1", text: "Alpha folded via reconciled prefix." }];
    host.sessions.get("ses_reconcile").history.push(
      assistantEntry("msg_fold_rec", {
        finish: "tool-calls",
        tools: [
          {
            id: foldCallId,
            name: "live_compact_context",
            input: { action: "fold", changes: foldChanges },
            output: "",
            status: "running",
          },
        ],
      }),
    );

    const foldRes = await host.runTool(
      "live_compact_context",
      { action: "fold", changes: foldChanges },
      toolCtx("ses_reconcile", foldCallId),
    );
    assert.equal(JSON.parse(foldRes.content).ok, true, "尾锚一致时应安全对账并成功 fold");
    // 将第一轮 fold 工具标记为 completed（与真实宿主执行完成后的历史一致）
    host.sessions.get("ses_reconcile").history.at(-1).content[0].state.status = "completed";
    host.sessions.get("ses_reconcile").history.at(-1).content[0].state.content = [
      { type: "text", text: foldRes.content },
    ];

    const logText = readFileSync(join(stateDir, "events.jsonl"), "utf8");
    assert.ok(logText.includes('"event":"fold_prefix_reconciled"'), "对账必须写入显式审计日志");

    // 2) 若 notice 之后确实插入了新的用户轮（尾锚变化），不得复用快照，必须严格报过期错误
    host.sessions.get("ses_reconcile").history.push(
      assistantEntry("msg_a3", {
        text: "more work",
        tools: [{ id: "call_r3", name: "read", input: { path: "c.txt" }, output: bigOutput("DRIFT_C", 40000) }],
      }),
      userEntry("msg_u3", "turn 3"),
    );
    const ctx2 = await host.runContext("ses_reconcile");
    assert.ok(JSON.stringify(ctx2.messages.at(-1)).includes("<live_compact_notice>"));
    // 在 notice 之后真实追加一条新用户消息再调用 fold
    host.sessions.get("ses_reconcile").history.push(
      userEntry("msg_u4_real_drift", "actually wait, new user input"),
      assistantEntry("msg_fold_drift", {
        finish: "tool-calls",
        tools: [
          {
            id: "call_fold_drift",
            name: "live_compact_context",
            input: { action: "fold", changes: [{ start_id: "rmsg_a2", text: "should reject" }] },
            output: "",
            status: "running",
          },
        ],
      }),
    );
    await assert.rejects(
      () =>
        host.runTool(
          "live_compact_context",
          { action: "fold", changes: [{ start_id: "rmsg_a2", text: "should reject" }] },
          toolCtx("ses_reconcile", "call_fold_drift"),
        ),
      /Fold notice expired because context changed since notice/,
    );

    await cleanup();
  });

  test("模拟 OpenCode prepareSource 清模块缓存：独立导入的两份 src/index.js 副本仍共享 globalThis 状态池且按 location 过滤，step.ended 只记账 1 次", async () => {
    const dir = makeTempDir();
    const stateDir = join(dir, "xdg-state", "opencode", "live-compact");
    const configPath = join(dir, "live-compact.jsonc");
    writeFileSync(
      configPath,
      JSON.stringify({
        enabled: true,
        localCut: true,
        stageFold: true,
        reserveTokens: 0,
        localCutKeepRounds: 0,
        localCutChunkMin: 400,
        localCutGuardUserSpans: 0,
        localCutMaxRewriteRatio: 0,
      }),
      "utf8",
    );
    const env = makeEnv(stateDir, dir);
    const model = makeModel({ limit: { context: 20000, output: 4096 } });

    // 通过带不同 query 的动态 import 模拟 OpenCode prepareSource 清除模块缓存后的两份独立模块实例
    const modA = await import(`../src/index.js?prepareSource=wsA_${Date.now()}`);
    const modB = await import(`../src/index.js?prepareSource=wsB_${Date.now()}`);
    assert.notEqual(modA, modB, "两份动态导入应当是相互独立的模块实例");

    const locA = { directory: join(dir, "workspace-a") };
    const locB = { directory: join(dir, "workspace-b") };
    const hostA = new MockHost({ configPath, models: [model], location: locA });
    const hostB = new MockHost({ configPath, models: [model], location: locB });

    const sessionInit = {
      model: makeSessionModel(model.id, model.providerID),
      location: locA,
      history: [
        userEntry("msg_u1", "start"),
        assistantEntry("msg_a1", {
          text: "big read",
          tools: [{ id: "call_cache_1", name: "read", input: { path: "a.txt" }, output: bigOutput("CACHE_BUST", 48000) }],
        }),
        userEntry("msg_u2", "continue"),
      ],
    };
    hostA.registerSession("ses_cache_bust", sessionInit);
    // hostB 也能通过全局 session.get 查到同一会话（带 location: locA），模拟服务端全局查询
    hostB.registerSession("ses_cache_bust", sessionInit);

    const cleanupA = await hostA.setup(modA.createLiveCompactPlugin({ configPath, env }));
    const cleanupB = await hostB.setup(modB.createLiveCompactPlugin({ configPath, env }));

    // 广播冷启动 step.ended 到两个不同工作区的独立模块实例
    const stepEvt = {
      type: "session.step.ended",
      data: {
        sessionID: "ses_cache_bust",
        assistantMessageID: "msg_step_cb_1",
        model: makeSessionModel(model.id, model.providerID),
        tokens: { input: 1000, output: 100, reasoning: 0, cache: { read: 4000, write: 0 } },
        cost: 0,
      },
    };
    hostB.emit(stepEvt);
    hostA.emit(stepEvt);

    await waitFor(() => {
      const s = readState("ses_cache_bust", stateDir, env);
      return s.seenStepIds?.includes("msg_step_cb_1");
    });
    await sleep(40);

    const logLines = readFileSync(join(stateDir, "events.jsonl"), "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l));
    const usageForStep = logLines.filter(
      (r) => r.event === "usage" && r.stepId === "msg_step_cb_1",
    );
    assert.equal(usageForStep.length, 1, "跨独立模块实例广播同一 step.ended 只能写入 1 条 usage 日志");

    const state = readState("ses_cache_bust", stateDir, env);
    assert.equal(state.controllerSnapshot.stats.input, 5000, "累计 input 必须严格为 1 倍");

    await cleanupB();
    await cleanupA();
  });

  test("长高熵消息 ID 在 notice 中展示为低熵短句柄（r2..r3），模型复制短句柄提交 fold 成功并可召回原文", async () => {
    const dir = makeTempDir();
    const stateDir = join(dir, "xdg-state", "opencode", "live-compact");
    const configPath = join(dir, "live-compact.jsonc");
    writeFileSync(
      configPath,
      JSON.stringify({
        enabled: true,
        localCut: false,
        stageFold: true,
        reserveTokens: 0,
        foldConservatism: 1,
      }),
      "utf8",
    );
    const env = makeEnv(stateDir, dir);
    const model = makeModel({ limit: { context: 20000, output: 4096 } });
    const host = new MockHost({ configPath, models: [model] });

    const idU1 = "msg_2bcf5f096001X6QYbLJ1x6FIcC";
    const idA1 = "msg_2bd6d932c00139Mv3XRVlNOzWU";
    const idA2 = "msg_2bd727f0b001rd8fxSn3WvvyYQ";
    const idU2 = "msg_2bd729f39001NeG4lbwJf0MM0e";
    host.registerSession("ses_short_handle_e2e", {
      model: makeSessionModel(model.id, model.providerID),
      history: [
        userEntry(idU1, "start"),
        assistantEntry(idA1, {
          text: "first long read",
          tools: [{ id: "call_sh1", name: "read", input: { path: "a.txt" }, output: bigOutput("SHORT_HANDLE_ALPHA", 36000) }],
        }),
        assistantEntry(idA2, {
          text: "second long read",
          tools: [{ id: "call_sh2", name: "read", input: { path: "b.txt" }, output: bigOutput("SHORT_HANDLE_BETA", 36000) }],
        }),
        userEntry(idU2, "next"),
      ],
    });

    const cleanup = await host.setup(createLiveCompactPlugin({ configPath, env }));
    const ctxEvent = await host.runContext("ses_short_handle_e2e");
    const noticeText = ctxEvent.messages
      .at(-1)
      .content.map((b) => b.text ?? "")
      .join("");
    assert.ok(noticeText.includes("<live_compact_notice>"));
    assert.ok(noticeText.includes("r2..r3"), `notice 应展示短句柄 r2..r3，实际: ${noticeText}`);
    assert.equal(noticeText.includes(idA1), false, "notice 中不得出现 30 位高熵消息 ID");
    assert.equal(noticeText.includes(idA2), false, "notice 中不得出现 30 位高熵消息 ID");

    const foldCallId = "call_fold_short_e2e";
    const foldChanges = [{ start_id: "r2", end_id: "r3", text: "Alpha and beta folded via short handles." }];
    host.sessions.get("ses_short_handle_e2e").history.push(
      assistantEntry("msg_fold_short_e2e", {
        finish: "tool-calls",
        tools: [
          {
            id: foldCallId,
            name: "live_compact_context",
            input: { action: "fold", changes: foldChanges },
            output: "",
            status: "running",
          },
        ],
      }),
    );

    const foldRes = await host.runTool(
      "live_compact_context",
      { action: "fold", changes: foldChanges },
      toolCtx("ses_short_handle_e2e", foldCallId),
    );
    const parsed = JSON.parse(foldRes.content);
    assert.equal(parsed.ok, true);
    assert.equal(parsed.applied, 1);

    const state = readState("ses_short_handle_e2e", stateDir, env);
    assert.equal(state.folds.length, 1);
    assert.equal(state.folds[0].firstSourceId, idA1);

    const recallRes = await host.runTool(
      "live_compact_context",
      { action: "read", target: state.folds[0].target },
      toolCtx("ses_short_handle_e2e", "call_recall_short_e2e"),
    );
    assert.ok(recallRes.content.includes("SHORT_HANDLE_ALPHA"));
    const findBetaRes = await host.runTool(
      "live_compact_context",
      { action: "find", target: state.folds[0].target, query: "SHORT_HANDLE_BETA" },
      toolCtx("ses_short_handle_e2e", "call_find_short_e2e"),
    );
    assert.ok(findBetaRes.content.includes("SHORT_HANDLE_BETA"));

    await cleanup();
  });

  test("通过 OpenCode ctx.options 与项目级 .opencode/live-compact.jsonc 配置插件（无需自定义环境变量）", async () => {
    const dir = makeTempDir();
    const workspaceDir = join(dir, "workspace");
    const openCodeConfigDir = join(dir, "opencode-config");
    const customStateDir = join(dir, "runtime-state");
    mkdirSync(join(workspaceDir, ".opencode"), { recursive: true });
    mkdirSync(openCodeConfigDir, { recursive: true });

    // 用户级配置：默认 localCut=true，localCutKeepRounds=5
    writeFileSync(
      join(openCodeConfigDir, "live-compact.jsonc"),
      JSON.stringify({ enabled: true, localCut: true, localCutKeepRounds: 5 }),
      "utf8",
    );
    // 项目级配置：覆盖 localCutKeepRounds=2
    writeFileSync(
      join(workspaceDir, ".opencode", "live-compact.jsonc"),
      JSON.stringify({ localCutKeepRounds: 2, allowSubAgents: true }),
      "utf8",
    );

    const dsModel = makeModel({ providerID: "magpie", id: "opencode-go/deepseek-v4.1-flash" });
    const otherModel = makeModel({ providerID: "magpie", id: "agy-cli/gemini-4-neon" });
    const env = {
      ...process.env,
      OPENCODE_CONFIG_DIR: openCodeConfigDir,
      XDG_STATE_HOME: join(dir, "xdg-state"),
    };

    // ctx.options 覆盖 stateDir 并为 *deepseek* 关闭 localCut
    const host = new MockHost({
      models: [dsModel, otherModel],
      location: { directory: workspaceDir },
      options: {
        stateDir: customStateDir,
        models: {
          "*deepseek*": { localCut: false },
        },
      },
    });
    host.registerSession("ses_ds", {
      model: makeSessionModel(dsModel.id, dsModel.providerID),
      history: [userEntry("u1", "hi"), assistantEntry("a1", { text: "ok" })],
    });
    host.registerSession("ses_other", {
      model: makeSessionModel(otherModel.id, otherModel.providerID),
      history: [userEntry("u2", "hi"), assistantEntry("a2", { text: "ok" })],
    });

    const cleanup = await host.setup(createLiveCompactPlugin({ env }));

    const dsStatusRaw = await host.runTool(
      "live_compact_context",
      { action: "status" },
      toolCtx("ses_ds", "call_status_ds"),
    );
    const dsStatus = JSON.parse(dsStatusRaw.content);
    assert.equal(dsStatus.effective.localCut, false);
    assert.equal(dsStatus.effective.localCutKeepRounds, 2);
    assert.equal(dsStatus.effective.stateDir, customStateDir);
    assert.deepEqual(dsStatus.matchedPatterns, ["*deepseek*"]);
    assert.ok(dsStatus.configSources.some((s) => s.type === "user-file"));
    assert.ok(dsStatus.configSources.some((s) => s.type === "project-file"));
    assert.ok(dsStatus.configSources.some((s) => s.type === "ctx.options"));

    const otherStatusRaw = await host.runTool(
      "live_compact_context",
      { action: "status" },
      toolCtx("ses_other", "call_status_other"),
    );
    const otherStatus = JSON.parse(otherStatusRaw.content);
    assert.equal(otherStatus.effective.localCut, true);
    assert.equal(otherStatus.effective.localCutKeepRounds, 2);
    assert.deepEqual(otherStatus.matchedPatterns, []);

    await cleanup();
  });

  test("回归（2026-12-30 01:42 故障）：correction:false 直接通过；校验拒绝后即使 context 早于 session.step.ended 仍重发 retry notice 并重试成功", async () => {
    const dir = makeTempDir();
    const stateDir = join(dir, "xdg-state", "opencode", "live-compact");
    const configPath = join(dir, "live-compact.jsonc");
    writeFileSync(
      configPath,
      JSON.stringify({
        enabled: true,
        allowSubAgents: true,
        localCut: false,
        stageFold: true,
        preset: "latest",
        foldConservatism: 1,
        activeWorkHysteresis: 1,
      }),
      "utf8",
    );
    const env = makeEnv(stateDir, dir);
    const model = makeModel({ limit: { context: 16000, output: 2048 } });
    const host = new MockHost({ configPath, models: [model] });
    const sessionID = "ses_retry_race_reg";
    host.registerSession(sessionID, {
      model: makeSessionModel(model.id, model.providerID),
      history: [
        userEntry("u_retry_1", "start work"),
        assistantEntry("a_retry_1", {
          text: "first step",
          tools: [{ id: "c_r1", name: "read", input: { path: "a.js" }, output: bigOutput("RETRY_ALPHA", 28000) }],
        }),
        assistantEntry("a_retry_2", {
          text: "second step",
          tools: [{ id: "c_r2", name: "read", input: { path: "b.js" }, output: bigOutput("RETRY_BETA", 28000) }],
        }),
        userEntry("u_retry_2", "continue"),
      ],
    });

    const cleanup = await host.setup(createLiveCompactPlugin({ configPath, env }));

    // 1) 首轮 context 发出 notice（r2..r3）
    const ctx1 = await host.runContext(sessionID);
    const notice1 = ctx1.messages.at(-1).content.map((b) => b.text ?? "").join("");
    assert.ok(notice1.includes("<live_compact_notice>"));
    assert.ok(notice1.includes("Omit correction/override"));

    // 2) 第一次提交故意带非实验态 correction: true -> 失败并记录 retry followUp（不触发 session.step.ended）
    const badCallId = "call_fold_bad_flag";
    host.sessions.get(sessionID).history.push(
      assistantEntry("a_fold_bad", {
        finish: "tool-calls",
        tools: [
          {
            id: badCallId,
            name: "live_compact_context",
            input: { action: "fold", changes: [{ start_id: "r2", end_id: "r3", text: "sum", correction: true }] },
            status: "running",
          },
        ],
      }),
    );
    await assert.rejects(
      () =>
        host.runTool(
          "live_compact_context",
          { action: "fold", changes: [{ start_id: "r2", end_id: "r3", text: "sum", correction: true }] },
          toolCtx(sessionID, badCallId),
        ),
      /"correction: true" is only supported when preset="experimental"/,
    );
    // 宿主将失败工具结果写回历史
    const badToolPart = host.sessions.get(sessionID).history.at(-1).content.find((p) => p.type === "tool");
    badToolPart.state.status = "error";
    badToolPart.state.error = '"correction: true" is only supported when preset="experimental".';

    // 3) 模拟真实 3ms 竞态：在 session.step.ended 尚未到达之前，OpenCode 立刻发起下一轮 context！
    const ctxRetry = await host.runContext(sessionID);
    const retryNotice = ctxRetry.messages.at(-1).content.map((b) => b.text ?? "").join("");
    assert.ok(retryNotice.includes("<live_compact_notice>"), "即使 session.step.ended 晚到，也必须发放 retry notice");
    assert.ok(retryNotice.includes("Retry notice:"), "重试 notice 应显式标明 Retry notice");

    // 4) 此时迟到的 session.step.ended 才到达（推进 steps），不应破坏已发放的 retry grant
    host.emit({
      type: "session.step.ended",
      data: {
        sessionID,
        assistantMessageID: "a_fold_bad",
        model: makeSessionModel(model.id, model.providerID),
        tokens: { input: 14000, output: 300, cache: { read: 12000, write: 0 } },
      },
    });
    await sleep(30);

    // 5) 模型按报错提示去掉 correction:true（甚至带无害的 correction:false）立即重试 -> 必须成功！
    const retryCallId = "call_fold_retry_ok";
    const retryChanges = [{ start_id: "r2", end_id: "r3", text: "Retried summary preserving alpha & beta.", correction: false }];
    host.sessions.get(sessionID).history.push(
      assistantEntry("a_fold_retry_ok", {
        finish: "tool-calls",
        tools: [
          {
            id: retryCallId,
            name: "live_compact_context",
            input: { action: "fold", changes: retryChanges },
            status: "running",
          },
        ],
      }),
    );
    const retryRes = await host.runTool(
      "live_compact_context",
      { action: "fold", changes: retryChanges },
      toolCtx(sessionID, retryCallId),
    );
    const parsed = JSON.parse(retryRes.content);
    assert.equal(parsed.ok, true);
    assert.equal(parsed.applied, 1);

    const state = readState(sessionID, stateDir, env);
    assert.equal(state.folds.length, 1);
    assert.equal(state.controllerSnapshot.paused, false);
    assert.equal(state.controllerSnapshot.strikes, 0);

    await cleanup();
  });
});

// ---------------------------------------------------------------------------
// 9. 审计修复回归（P0/P1）
// ---------------------------------------------------------------------------

describe("审计回归：首轮 fidelityContract / enabled:false / appendOnly", () => {
  test("轻模型首轮 onContext 即注入 fidelityContract（configure 早于 appendSystemInstructions）", async () => {
    const dir = makeTempDir();
    const stateDir = join(dir, "xdg-state", "opencode", "live-compact");
    const configPath = join(dir, "live-compact.jsonc");
    writeFileSync(configPath, JSON.stringify({ enabled: true, allowSubAgents: true }), "utf8");
    const env = makeEnv(stateDir, dir);
    const model = makeModel();
    const host = new MockHost({ configPath, models: [model] });
    host.registerSession("ses_reg_fidelity", {
      model: makeSessionModel(model.id, model.providerID),
      history: [userEntry("msg_u1", "hello"), assistantEntry("msg_a1", { text: "hi" })],
    });
    const cleanup = await host.setup(createLiveCompactPlugin({ configPath, env }));

    const first = await host.runContext("ses_reg_fidelity");
    const systemText = first.system.map((part) => part.text ?? "").join("\n");
    assert.ok(systemText.includes("<live_compact_instructions>"));
    assert.ok(
      systemText.includes(fidelityContract),
      "首轮 context 就应注入 fidelityContract，不能等到后续 step/configure",
    );
    await cleanup();
  });

  test("enabled:false 时 onContext 不注入系统提示、不改写消息且不持久化状态文件", async () => {
    const dir = makeTempDir();
    const stateDir = join(dir, "xdg-state", "opencode", "live-compact");
    const configPath = join(dir, "live-compact.jsonc");
    writeFileSync(
      configPath,
      JSON.stringify({ enabled: false, allowSubAgents: true, localCut: true, stageFold: true }),
      "utf8",
    );
    const env = makeEnv(stateDir, dir);
    const host = new MockHost({ configPath, models: [makeModel()] });
    const history = [
      userEntry("msg_u1", "read"),
      assistantEntry("msg_a1", {
        text: "ok",
        tools: [
          {
            id: "call_disabled",
            name: "read",
            input: { path: "big.txt" },
            output: bigOutput("DISABLED_PAYLOAD", 30000),
          },
        ],
      }),
      userEntry("msg_u2", "next"),
    ];
    host.registerSession("ses_reg_disabled", { history });
    const cleanup = await host.setup(createLiveCompactPlugin({ configPath, env }));

    const system = [{ type: "text", text: "base system" }];
    const event = await host.runContext("ses_reg_disabled", { system });
    assert.deepEqual(event.system, [{ type: "text", text: "base system" }], "不应注入系统提示");
    assert.deepEqual(event.messages, historyToMessages(history), "不应改写消息");
    assert.equal(
      existsSync(sessionStatePath("ses_reg_disabled", stateDir, env)),
      false,
      "enabled:false 不应持久化状态文件",
    );
    await cleanup();
  });

  test("appendOnly 生效时 onContext 跳过 folds / receipts / cuts 的原地投影", async () => {
    const dir = makeTempDir();
    const stateDir = join(dir, "xdg-state", "opencode", "live-compact");
    const configPath = join(dir, "live-compact.jsonc");
    writeFileSync(
      configPath,
      JSON.stringify({
        enabled: true,
        allowSubAgents: true,
        appendOnlyReasoningGuard: "on",
      }),
      "utf8",
    );
    const env = makeEnv(stateDir, dir);
    const host = new MockHost({ configPath, models: [makeModel()] });
    const history = [
      userEntry("msg_u1", "read"),
      assistantEntry("msg_a1", {
        text: "ok",
        tools: [
          {
            id: "call_proj",
            name: "read",
            input: { path: "big.txt" },
            output: bigOutput("APPEND_ONLY_PAYLOAD", 20000),
          },
          {
            id: "call_receipt",
            name: "read",
            input: { path: "small.txt" },
            output: "receipt-original",
          },
        ],
      }),
      userEntry("msg_u2", "next"),
    ];
    host.registerSession("ses_reg_append_only", { history });

    // 预置会触发 folds / receipts / cuts 的会话状态
    const state = createEmptySessionState("ses_reg_append_only");
    state.cuts = { call_proj: { cardText: "CUT_CARD_TEXT" } };
    state.receipts = { call_receipt: "RECEIPT_TEXT" };
    state.folds = [
      {
        firstSourceId: "msg_a1",
        coveredSourceIds: ["msg_a1", "tool:call_proj"],
        summaryText: "FOLD_SUMMARY_TEXT",
        callId: "call_prev",
        correction: false,
        deleteOnly: false,
      },
    ];
    saveSessionState(state, stateDir, { env });

    const cleanup = await host.setup(createLiveCompactPlugin({ configPath, env }));
    const event = await host.runContext("ses_reg_append_only");
    const projectedJson = JSON.stringify(event.messages);
    assert.ok(projectedJson.includes("APPEND_ONLY_PAYLOAD"), "原文不应被 cuts / folds 替换");
    assert.ok(projectedJson.includes("receipt-original"), "工具结果不应被 receipts 替换");
    assert.equal(projectedJson.includes("CUT_CARD_TEXT"), false);
    assert.equal(projectedJson.includes("FOLD_SUMMARY_TEXT"), false);
    assert.equal(projectedJson.includes("RECEIPT_TEXT"), false);
    assert.equal(projectedJson.includes("<live_compact_notice>"), false, "appendOnly 时不应注入 notice");
    await cleanup();
  });
});

describe("审计回归：onIdle pruneShadow / modelCatalog 节流 / status 展示", () => {
  test("onIdle 执行 L2 小切后按 shadowMaxMb 调用 pruneShadow 淘汰超限旧归档", async () => {
    const dir = makeTempDir();
    const stateDir = join(dir, "xdg-state", "opencode", "live-compact");
    const configPath = join(dir, "live-compact.jsonc");
    writeFileSync(
      configPath,
      JSON.stringify({
        enabled: true,
        allowSubAgents: true,
        shadowMaxMb: 0.06,
        localCut: true,
        localCutKeepRounds: 0,
        localCutChunkMin: 400,
        localCutMaxRewriteRatio: 0,
      }),
      "utf8",
    );
    const env = makeEnv(stateDir, dir);
    const host = new MockHost({ configPath, models: [makeModel()] });
    const output = bigOutput("PRUNE_SHADOW_PAYLOAD", 40000);
    host.registerSession("ses_reg_prune", {
      history: [
        userEntry("msg_u1", "read big"),
        assistantEntry("msg_a1", {
          text: "ok",
          tools: [{ id: "call_prune", name: "read", input: { path: "big.txt" }, output }],
        }),
        userEntry("msg_u2", "summarize"),
      ],
    });

    // 预置另一会话的旧归档，使总占用超过 shadowMaxMb
    const shadowPath = shadowRoot({ stateDir });
    const old = rememberOriginal(
      {
        targetId: "ingress:call_old",
        toolCallId: "ingress:call_old",
        toolName: "read",
        archiveKind: "ingress",
        text: bigOutput("OLD_SESSION_ARCHIVE", 30000),
      },
      "ses_reg_prune_other",
      shadowPath,
    );
    assert.equal(old.status, "stored");
    assert.equal(existsSync(old.path), true);

    const cleanup = await host.setup(createLiveCompactPlugin({ configPath, env }));
    await host.runContext("ses_reg_prune");
    await host.fireIdle("ses_reg_prune");

    const state = readState("ses_reg_prune", stateDir, env);
    assert.ok(state.cuts.call_prune, "应生成 L2 cut");
    assert.equal(existsSync(old.path), false, "超出 shadowMaxMb 的旧会话归档应被 pruneShadow 淘汰");
    assert.ok(
      state.cuts.call_prune.backupPath && existsSync(state.cuts.call_prune.backupPath),
      "当前会话的新归档应保留",
    );
    await cleanup();
  });

  test("modelCatalog 对未知模型在 MODEL_REFRESH_MS 内节流，不再每次请求都调用 ctx.model.list()", async () => {
    const dir = makeTempDir();
    const stateDir = join(dir, "xdg-state", "opencode", "live-compact");
    const configPath = join(dir, "live-compact.jsonc");
    writeFileSync(configPath, JSON.stringify({ enabled: true, allowSubAgents: true }), "utf8");
    const env = makeEnv(stateDir, dir);
    const listedModel = makeModel();
    const host = new MockHost({ configPath, models: [listedModel] });
    host.registerSession("ses_reg_unknown_model", {
      model: makeSessionModel("unknown-model-x", "gateway"),
      history: [userEntry("msg_u1", "hello"), assistantEntry("msg_a1", { text: "hi" })],
    });
    const cleanup = await host.setup(createLiveCompactPlugin({ configPath, env }));

    await host.runContext("ses_reg_unknown_model");
    assert.equal(host.modelListCalls, 1);
    await host.runContext("ses_reg_unknown_model");
    await host.runContext("ses_reg_unknown_model");
    assert.equal(host.modelListCalls, 1, "未知模型在刷新窗口内不应每次请求都重调 model.list");

    await sleep(300);
    await host.runContext("ses_reg_unknown_model");
    assert.equal(host.modelListCalls, 2, "超过刷新窗口后允许重新拉取");
    await cleanup();
  });

  test("/live-compact status 展示 model.variant 与 cacheHitRate，缺失 sessionID 时抛出明确错误", async () => {
    const dir = makeTempDir();
    const stateDir = join(dir, "xdg-state", "opencode", "live-compact");
    const configPath = join(dir, "live-compact.jsonc");
    writeFileSync(configPath, JSON.stringify({ enabled: true, allowSubAgents: true }), "utf8");
    const env = makeEnv(stateDir, dir);
    const model = makeModel();
    const host = new MockHost({ configPath, models: [model] });
    host.registerSession("ses_reg_status_variant", {
      model: makeSessionModel(model.id, model.providerID),
      history: [userEntry("msg_u1", "hello"), assistantEntry("msg_a1", { text: "hi" })],
    });
    const cleanup = await host.setup(createLiveCompactPlugin({ configPath, env }));

    host.emit({
      id: "evt_status_usage",
      type: "session.step.ended",
      data: {
        sessionID: "ses_reg_status_variant",
        assistantMessageID: "msg_status_usage",
        model: makeSessionModel(model.id, model.providerID),
        tokens: { input: 400, output: 100, reasoning: 0, cache: { read: 3600, write: 0 } },
        cost: 0,
      },
    });
    await waitFor(
      () => readState("ses_reg_status_variant", stateDir, env).lastUsage?.stepId === "msg_status_usage",
    );

    await host.runCommand("live-compact", "ses_reg_status_variant", "/live-compact status");
    const feedback = host.feedback.at(-1).text;
    assert.ok(feedback.includes("#low"), `status 应展示 model.variant，实际: ${feedback}`);
    assert.ok(feedback.includes("缓存命中率：90.0%"), `status 应展示 cacheHitRate，实际: ${feedback}`);

    const command = host.commands.get("live-compact");
    await assert.rejects(
      () => command.execute({ prompt: "/live-compact status" }),
      /缺少有效的 sessionID/,
    );
    await assert.rejects(
      () => command.execute({ sessionID: "   ", prompt: "/live-compact status" }),
      /缺少有效的 sessionID/,
    );
    await cleanup();
  });
});
