// OpenCode Live Compact telemetry.
// Ported from pi-live-compact/src/telemetry.mjs for the OpenCode V2 host.
// 遥测日志为尽力而为的 JSONL 追加写入，任何失败都不能影响压缩或宿主回合；
// 失败时在 stderr 输出一次简短告警（debug=true 时每次输出）。
import { closeSync, constants, fchmodSync, fstatSync, lstatSync, mkdirSync, openSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import pkg from "../package.json" with { type: "json" };
import { defaultStateDir } from "./config.js";

export { defaultStateDir };

// 使用静态 JSON 导入，确保单文件打包部署时版本号直接内联，不依赖运行时读取相对路径的 package.json。
const { version } = pkg;
const appendFlags = constants.O_WRONLY | constants.O_CREAT | constants.O_APPEND
  | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
const DEFAULT_LOG_MAX_BYTES = 1024 * 1024;
let warned = false;

// 兼容两种调用方式：
//   logEvent(record, { logPath, stateDir, logMaxKb, ctx, env, debug })
//   logEvent(record, process.env) / logEvent(record)
function normalizeOptions(input) {
  if (!input || typeof input !== "object") return { env: process.env };
  if (
    "logPath" in input ||
    "stateDir" in input ||
    "logMaxKb" in input ||
    "ctx" in input ||
    "env" in input ||
    "debug" in input
  ) {
    return { ...input, env: input.env ?? process.env };
  }
  return { env: input };
}

function resolveMaxBytes(options) {
  const configured = options.logMaxKb;
  const bytes = Number(configured) * 1024;
  return Number.isFinite(bytes) && bytes >= 1 ? bytes : DEFAULT_LOG_MAX_BYTES;
}

function warnFailure(error, options) {
  const debug = options.debug === true;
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

/** 解析遥测日志路径：options.logPath > options.stateDir/events.jsonl > OpenCode 默认状态目录/events.jsonl。 */
export function telemetryPath(options = {}) {
  const normalized = normalizeOptions(options);
  if (typeof normalized.logPath === "string" && normalized.logPath) return normalized.logPath;
  if (typeof normalized.stateDir === "string" && normalized.stateDir) return join(normalized.stateDir, "events.jsonl");
  return join(defaultStateDir({ ctx: normalized.ctx, env: normalized.env }), "events.jsonl");
}

export function logEvent(event, options = {}) {
  const normalized = normalizeOptions(options);
  let opened;
  try {
    const file = telemetryPath(normalized);
    const maxBytes = resolveMaxBytes(normalized);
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
    warnFailure(error, normalized);
  } finally {
    if (opened) {
      try { closeSync(opened.fd); } catch { /* Closing a best-effort telemetry descriptor cannot affect the host turn. */ }
    }
  }
}
