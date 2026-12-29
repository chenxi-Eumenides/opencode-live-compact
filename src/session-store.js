// 每会话跨进程状态持久化：<stateDir>/sessions/<sessionKey>.json。
// 零外部依赖，纯 ESM。目录 0o700、文件 0o600，temp + rename 原子写入。
// 读写失败绝不静默吞错：损坏 JSON / IO 异常都通过 logEvent 与 stderr 明确记录。
import { createHash, randomUUID } from "node:crypto";
import {
  chmodSync,
  closeSync,
  constants,
  fchmodSync,
  fstatSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { defaultStateDir, logEvent } from "./telemetry.js";

const VERSION = 1;
const MAX_SEEN_STEPS = 512;
const MAX_STATE_BYTES = 16 * 1024 * 1024;
const PRIVATE_MODES = process.platform !== "win32";

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function sessionKey(sessionId) {
  if (typeof sessionId !== "string" || sessionId.trim() === "") {
    throw new TypeError("sessionId 必须是非空字符串");
  }
  return createHash("sha256").update(sessionId).digest("hex").slice(0, 32);
}

function resolveStateDir(stateDir, runtimeContext = process.env) {
  if (typeof stateDir === "string" && stateDir.trim() !== "") return stateDir;
  return defaultStateDir(runtimeContext);
}

/**
 * 默认空会话状态（跨进程共享的单一事实来源）。
 * @param {string} sessionId
 */
export function createEmptySessionState(sessionId) {
  return {
    version: VERSION,
    sessionId,
    updatedAt: null,
    sessionOverrides: {}, // /live-compact 运行时覆写 { enabled?, frozen?, preset?, localCut?, ingressOffload?, stageFold? }
    cuts: {}, // L2 切点映射：{ [toolCallId]: {...} }
    folds: [], // L3 折叠记录有序数组
    receipts: {}, // 自消费 fold 回执：{ [callId]: { text, createdAt } }
    excludedTargets: [], // 永久排除的 L2 targetId
    seenStepIds: [], // 已计入 usage 的 assistantMessageID（最多 512 条）
    lastUsage: null, // { input, output, reasoning, cached, cacheWrite, totalInput, estimatedCost, modelRef, stepId }
    lastModelRef: null, // 最近一次请求模型 { providerID, id, variant }
    lastUserMessageId: null, // 最近一次用户回合标识（用于 L3 新回合检测）
    compactionCount: 0, // 已同步的宿主原生压缩次数
    controllerSnapshot: null, // PenroSessionController 序列化快照
  };
}

/**
 * 会话状态文件路径：<stateDir>/sessions/<sessionKey>.json。
 * sessionKey 为 sessionId 的 sha256 前 32 位，避免路径穿越与非法字符。
 */
export function sessionStatePath(sessionId, stateDir, env = process.env) {
  const key = sessionKey(sessionId);
  return join(resolveStateDir(stateDir, env), "sessions", `${key}.json`);
}

function telemetryOptions(options = {}) {
  const out = {};
  for (const key of ["logPath", "stateDir", "logMaxKb", "ctx", "env", "debug"]) {
    if (options[key] !== undefined) out[key] = options[key];
  }
  return out;
}

function reportError(message, error, { sessionId, path, options = {}, result = "error" } = {}) {
  const detail = {
    event: "session_state",
    result,
    sessionId: sessionId ?? null,
    path: path ?? null,
    message,
  };
  if (error) {
    detail.error = error?.message ?? String(error);
    if (error.code) detail.code = error.code;
  }
  logEvent(detail, telemetryOptions(options));
  const suffix = error ? `: ${error?.message ?? error}` : "";
  process.stderr.write(`[opencode-live-compact] ${message}${suffix}\n`);
}

function normalizeLoadedState(raw, sessionId, path, options = {}) {
  if (!isPlainObject(raw)) {
    reportError(`会话状态根节点必须是 JSON 对象 (${path})`, undefined, {
      sessionId,
      path,
      options,
      result: "corrupt",
    });
    return createEmptySessionState(sessionId);
  }
  if (raw.version !== VERSION || raw.sessionId !== sessionId) {
    reportError(`会话状态版本或 sessionId 不匹配 (${path})`, undefined, {
      sessionId,
      path,
      options,
      result: "mismatch",
    });
    return createEmptySessionState(sessionId);
  }

  const state = createEmptySessionState(sessionId);
  const coerced = [];
  const assign = (key, check, apply) => {
    if (!Object.hasOwn(raw, key) || raw[key] === undefined) return;
    if (check(raw[key])) apply(raw[key]);
    else coerced.push(key);
  };

  assign("updatedAt", (v) => v === null || typeof v === "string", (v) => (state.updatedAt = v));
  assign("sessionOverrides", isPlainObject, (v) => (state.sessionOverrides = { ...v }));
  assign("cuts", isPlainObject, (v) => (state.cuts = { ...v }));
  assign(
    "folds",
    Array.isArray,
    (v) => {
      const kept = v.filter(isPlainObject);
      if (kept.length !== v.length) coerced.push("folds[]");
      state.folds = kept;
    },
  );
  assign("receipts", isPlainObject, (v) => (state.receipts = { ...v }));
  assign(
    "excludedTargets",
    Array.isArray,
    (v) => (state.excludedTargets = v.filter((item) => typeof item === "string")),
  );
  assign(
    "seenStepIds",
    Array.isArray,
    (v) =>
      (state.seenStepIds = v
        .filter((item) => typeof item === "string")
        .slice(-MAX_SEEN_STEPS)),
  );
  assign("lastUsage", (v) => v === null || isPlainObject(v), (v) => (state.lastUsage = v));
  assign("lastModelRef", (v) => v === null || isPlainObject(v), (v) => (state.lastModelRef = v));
  assign(
    "lastUserMessageId",
    (v) => v === null || typeof v === "string",
    (v) => (state.lastUserMessageId = v),
  );
  assign(
    "compactionCount",
    (v) => Number.isSafeInteger(v) && v >= 0,
    (v) => (state.compactionCount = v),
  );
  assign(
    "controllerSnapshot",
    (v) => v === null || isPlainObject(v),
    (v) => (state.controllerSnapshot = v),
  );

  if (coerced.length) {
    logEvent(
      {
        event: "session_state",
        result: "normalized",
        sessionId,
        path,
        fields: coerced,
      },
      telemetryOptions(options),
    );
  }
  return state;
}

/**
 * 读取会话状态。文件不存在返回空状态；损坏/不匹配/IO 失败记录错误后返回空状态。
 */
export function loadSessionState(sessionId, stateDir, options = {}) {
  const runtimeCtx = { ctx: options.ctx, env: options.env ?? process.env };
  const path = sessionStatePath(sessionId, stateDir, runtimeCtx);
  let fd;
  try {
    const info = lstatSync(path, { throwIfNoEntry: false });
    if (!info) return createEmptySessionState(sessionId);
    if (!info.isFile() || info.size > MAX_STATE_BYTES) {
      reportError(`会话状态路径不是普通文件或文件过大 (${path})`, undefined, {
        sessionId,
        path,
        options,
        result: "invalid_file",
      });
      return createEmptySessionState(sessionId);
    }
    fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    const opened = fstatSync(fd);
    if (!opened.isFile()) throw new Error("not a regular file");
    if (opened.size > MAX_STATE_BYTES) throw new Error("state file too large");
    const text = readFileSync(fd, "utf8");
    closeSync(fd);
    fd = undefined;

    let raw;
    try {
      raw = JSON.parse(text);
    } catch (error) {
      reportError(`会话状态 JSON 解析失败 (${path})`, error, {
        sessionId,
        path,
        options,
        result: "corrupt",
      });
      return createEmptySessionState(sessionId);
    }
    return normalizeLoadedState(raw, sessionId, path, options);
  } catch (error) {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // 关闭失败不掩盖原始读取错误。
      }
    }
    reportError(`读取会话状态失败 (${path})`, error, { sessionId, path, options });
    return createEmptySessionState(sessionId);
  }
}

/**
 * 原子写入会话状态：temp（0o600）+ fsync + rename。失败记录错误并抛出。
 * 成功返回状态文件路径。
 */
export function saveSessionState(state, stateDir, options = {}) {
  if (!isPlainObject(state) || typeof state.sessionId !== "string" || state.sessionId.trim() === "") {
    throw new TypeError("saveSessionState 需要包含 sessionId 的状态对象");
  }
  const runtimeCtx = { ctx: options.ctx, env: options.env ?? process.env };
  const dir = join(resolveStateDir(stateDir, runtimeCtx), "sessions");
  const key = sessionKey(state.sessionId);
  const path = join(dir, `${key}.json`);
  const updatedAt = new Date().toISOString();

  const payload = {
    version: VERSION,
    sessionId: state.sessionId,
    updatedAt,
    sessionOverrides: state.sessionOverrides ?? {},
    cuts: state.cuts ?? {},
    folds: state.folds ?? [],
    receipts: state.receipts ?? {},
    excludedTargets: state.excludedTargets ?? [],
    seenStepIds: state.seenStepIds ?? [],
    lastUsage: state.lastUsage ?? null,
    lastModelRef: state.lastModelRef ?? null,
    lastUserMessageId: state.lastUserMessageId ?? null,
    compactionCount: state.compactionCount ?? 0,
    controllerSnapshot: state.controllerSnapshot ?? null,
  };
  const data = JSON.stringify(payload);
  const bytes = Buffer.byteLength(data);
  if (bytes > MAX_STATE_BYTES) {
    const error = new RangeError(`会话状态过大：${bytes} 字节，超过上限 ${MAX_STATE_BYTES} 字节 (${path})`);
    reportError(`会话状态过大，拒绝写入 (${path})`, error, {
      sessionId: state.sessionId,
      path,
      options,
      result: "too_large",
    });
    throw error;
  }

  const temp = join(dir, `.${key}.${process.pid}.${randomUUID()}.tmp`);
  let fd;
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    if (PRIVATE_MODES) chmodSync(dir, 0o700);
    fd = openSync(
      temp,
      constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0),
      0o600,
    );
    if (PRIVATE_MODES && (fstatSync(fd).mode & 0o777) !== 0o600) fchmodSync(fd, 0o600);
    writeFileSync(fd, data);
    fsyncSync(fd);
    closeSync(fd);
    fd = undefined;
    renameSync(temp, path);
  } catch (error) {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // 关闭失败不掩盖原始写入错误。
      }
    }
    try {
      rmSync(temp, { force: true });
    } catch {
      // 清理临时文件失败不掩盖原始写入错误。
    }
    reportError(`写入会话状态失败 (${path})`, error, {
      sessionId: state.sessionId,
      path,
      options,
    });
    throw error;
  }
  state.updatedAt = updatedAt;
  return path;
}

/**
 * 删除会话状态文件。文件不存在返回 false；IO 失败记录错误并抛出。
 */
export function deleteSessionState(sessionId, stateDir, options = {}) {
  const runtimeCtx = { ctx: options.ctx, env: options.env ?? process.env };
  const path = sessionStatePath(sessionId, stateDir, runtimeCtx);
  try {
    const info = lstatSync(path, { throwIfNoEntry: false });
    if (!info) return false;
    rmSync(path, { force: true });
    return true;
  } catch (error) {
    reportError(`删除会话状态失败 (${path})`, error, { sessionId, path, options });
    throw error;
  }
}
