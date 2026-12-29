// OpenCode Live Compact telemetry.
// Ported from pi-live-compact/src/telemetry.mjs for the OpenCode V2 host.
// 遥测日志为尽力而为的 JSONL 追加写入，任何失败都不能影响压缩或宿主回合；
// 失败时在 stderr 输出一次简短告警（OPENCODE_LIVE_COMPACT_DEBUG=1 时每次输出）。
import { closeSync, constants, fchmodSync, fstatSync, lstatSync, mkdirSync, openSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { homedir } from "node:os";
import pkg from "../package.json" with { type: "json" };

// 使用静态 JSON 导入，确保单文件打包部署时版本号直接内联，不依赖运行时读取相对路径的 package.json。
const { version } = pkg;
const appendFlags = constants.O_WRONLY | constants.O_CREAT | constants.O_APPEND
  | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
const DEFAULT_LOG_MAX_BYTES = 1024 * 1024;
let warned = false;

/** 默认状态目录：优先 OPENCODE_LIVE_COMPACT_STATE_DIR，其次 XDG_STATE_HOME，最后 ~/.local/state。 */
export function defaultStateDir(env = process.env) {
  return env.OPENCODE_LIVE_COMPACT_STATE_DIR
    || join(env.XDG_STATE_HOME || join(homedir(), ".local", "state"), "opencode-live-compact");
}

// 兼容两种调用方式：
//   logEvent(record, { logPath, stateDir, logMaxKb, env, debug })
//   logEvent(record, process.env) / logEvent(record)
function normalizeOptions(input) {
  if (!input || typeof input !== "object") return { env: process.env };
  if ("logPath" in input || "stateDir" in input || "logMaxKb" in input || "env" in input || "debug" in input) {
    return { ...input, env: input.env ?? process.env };
  }
  return { env: input };
}

function resolveMaxBytes(options, env) {
  const configured = options.logMaxKb ?? env.OPENCODE_LIVE_COMPACT_LOG_MAX_KB;
  const bytes = Number(configured) * 1024;
  return Number.isFinite(bytes) && bytes >= 1 ? bytes : DEFAULT_LOG_MAX_BYTES;
}

function warnFailure(error, options, env) {
  const debug = options.debug === true || env.OPENCODE_LIVE_COMPACT_DEBUG === "1";
  if (!debug && warned) return;
  warned = true;
  const message = error?.message ?? String(error);
  process.stderr.write(`[opencode-live-compact] telemetry write failed: ${message}\n`);
}

function openLog(file) {
  const fd = openSync(file, appendFlags, 0o600);
  try {
    const info = fstatSync(fd);
    if (!info.isFile()) throw new Error("Log is not a file");
    if (process.platform !== "win32" && (info.mode & 0o777) !== 0o600) fchmodSync(fd, 0o600);
    return { fd, info };
  } catch (error) {
    closeSync(fd);
    throw error;
  }
}

/** 解析遥测日志路径：options.logPath > options.stateDir > env.OPENCODE_LIVE_COMPACT_LOG > 默认状态目录/events.jsonl。 */
export function telemetryPath(options = {}) {
  const normalized = normalizeOptions(options);
  const { env } = normalized;
  if (typeof normalized.logPath === "string" && normalized.logPath) return normalized.logPath;
  if (typeof normalized.stateDir === "string" && normalized.stateDir) return join(normalized.stateDir, "events.jsonl");
  if (typeof env.OPENCODE_LIVE_COMPACT_LOG === "string" && env.OPENCODE_LIVE_COMPACT_LOG) {
    return env.OPENCODE_LIVE_COMPACT_LOG;
  }
  return join(defaultStateDir(env), "events.jsonl");
}

export function logEvent(event, options = {}) {
  const normalized = normalizeOptions(options);
  const { env } = normalized;
  let opened;
  try {
    const file = telemetryPath(normalized);
    const maxBytes = resolveMaxBytes(normalized, env);
    const line = `${JSON.stringify({ timestamp: new Date().toISOString(), ...event, version, turnIndex: event?.turnIndex ?? null, tailTokens: event?.tailTokens ?? null })}\n`;
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    const current = lstatSync(file, { throwIfNoEntry: false });
    if (current && !current.isFile()) {
      throw new Error(`Log path is not a regular file: ${file}`);
    }
    opened = openLog(file);
    if (opened.info.size && opened.info.size + Buffer.byteLength(line) > maxBytes) {
      const old = opened.info;
      closeSync(opened.fd);
      opened = undefined;
      const latest = lstatSync(file, { throwIfNoEntry: false });
      if (latest?.ino === old.ino && latest.dev === old.dev) renameSync(file, `${file}.1`);
      opened = openLog(file);
    }
    writeFileSync(opened.fd, line);
  } catch (error) {
    // 遥测失败只告警，不影响调用方。
    warnFailure(error, normalized, env);
  } finally {
    if (opened) {
      try { closeSync(opened.fd); } catch { /* Closing a best-effort telemetry descriptor cannot affect the host turn. */ }
    }
  }
}
