// Derived from Penro Loop v1.2.0 by Xiangjin Xie (muzhi-xie/penro-loop).
// Apache-2.0, see NOTICE and LICENSE. Adapted for OpenCode Live Compact (L1 入站归档).
import { resolve, sep } from "node:path";
import { realpathSync } from "node:fs";
import { validArchiveId } from "./penro-ids.js";
import { jsonArraySamples, jsonPreview, jsonValuePreview, previewKeys } from "./penro-structure-view.js";
import {
  POLICY_PRIORS,
  computeBashIngressThreshold,
  measuredPreviewFloorBase,
  shouldOffloadMeasuredIngress,
} from "./penro-policy.js";
import { estimateTokens, safeSliceEnd, safeSliceStart } from "./plan.js";
import { rememberOriginal } from "./shadow.js";

/**
 * 默认不参与 L1 入站归档的工具：控制/元工具、写入类工具、子代理与任务类工具。
 * 可用 effectiveConfig.ingressExcludedTools 继续追加（合并不是替换）。
 */
export const DEFAULT_INGRESS_EXCLUDED_TOOLS = Object.freeze([
  "live_compact_context",
  "live_compact_recall",
  "edit",
  "write",
  "todowrite",
  "todo_write",
  "subagent",
  "subagent_run",
  "job_kill",
  "job_list",
  "task_cancel",
  "task_status",
  "task_result",
  "apply_patch",
  "patch",
  "multiedit",
]);

const reads = new Set(["read", "read_file", "view", "fs_read", "str_replace_editor"]);
const diagnostic = /error\b|exception\b|\b(?:fail(?:ed)?|fatal|panic:|traceback|TS\d+|HTTP [45]\d\d)/i;
const pressureTools = new Set(["bash", "powershell", "grep", "find", "ls", "glob", "fs_search"]);

function excludedTools(config) {
  const set = new Set(DEFAULT_INGRESS_EXCLUDED_TOOLS);
  const extra = config?.ingressExcludedTools;
  if (Array.isArray(extra)) {
    for (const name of extra) if (typeof name === "string") set.add(name);
  } else if (extra && typeof extra === "object" && Array.isArray(extra.append)) {
    for (const name of extra.append) if (typeof name === "string") set.add(name);
  }
  return set;
}

// 防止归档路径落在 Shadow 保险库内部（避免自我归档/污染备份）。
function touchesVault(args, path, cwd) {
  if (typeof path !== "string" || path.trim() === "") return false;
  let root = resolve(path);
  try {
    root = realpathSync(root);
  } catch {
    // Shadow 路径尚不存在时回退到 resolve 结果。
  }
  let input = "";
  try {
    input = JSON.stringify(args ?? {})
      .replaceAll("\\\\", "/")
      .toLowerCase();
  } catch {
    // 参数不可序列化时仍继续检查显式路径字段。
    input = "";
  }
  if (
    input.includes(root.replaceAll("\\", "/").toLowerCase()) ||
    /live-compact[\\/]shadow|compaction-spine[\\/]shadow|spine-shadow/.test(input)
  ) {
    return true;
  }
  for (const candidate of [args?.path, args?.file_path, args?.filePath, args?.file, args?.directory]) {
    if (typeof candidate !== "string") continue;
    let full = resolve(cwd ?? process.cwd(), candidate);
    if (full === root || full.startsWith(root + sep)) return true;
    try {
      full = realpathSync(full);
    } catch {
      // 路径尚不存在时用 resolve 结果判断即可。
    }
    if (full === root || full.startsWith(root + sep)) return true;
  }
  return false;
}

function structured(text, lines, preset) {
  // The measured preview cost is part of the frozen paper-v1 offload decision.
  const paper = preset === "paper-v1";
  // Only paper-v1 needs the exact opener beyond the preview budget.
  let openAt;
  if (paper) {
    const leading = /^\s*[[{]/.exec(text);
    if (!leading) return undefined;
    openAt = leading[0].length - 1;
  } else if (!/^\s*[[{]/.test(text.slice(0, 64))) {
    return undefined;
  }
  const keys = paper ? (obj) => Object.keys(obj).slice(0, 32).join(", ").slice(0, 500) : previewKeys;
  try {
    const obj = JSON.parse(text);
    if (!obj || typeof obj !== "object") return undefined;
    if (Array.isArray(obj)) {
      if (!obj.length) return paper ? undefined : "JSON array (0)";
      const [first, last] = paper
        ? [obj[0], obj.at(-1)].map((value) => JSON.stringify(value).slice(0, 500))
        : jsonArraySamples(text, obj.length);
      return `JSON array (${obj.length})\nFirst: ${first}\nLast: ${last}`;
    }
    const sample = paper ? text.slice(openAt, openAt + 1000) : jsonValuePreview(text, 1000);
    return `JSON object keys: ${keys(obj)}\nSample: ${sample}`;
  } catch {
    // 不是完整 JSON，继续尝试 NDJSON。
  }
  if (lines.length < 2) return undefined;
  const records = lines.filter((line) => /\S/.test(line));
  if (records.length < 2) return undefined;
  try {
    const first = JSON.parse(records[0]);
    for (const line of [...records.slice(0, 16), ...records.slice(-16)]) {
      const record = JSON.parse(line);
      if (!record || typeof record !== "object" || Array.isArray(record)) return undefined;
    }
    const sample = (line) => (paper ? line.slice(0, 700) : jsonPreview(line, 700));
    return `NDJSON (${records.length} records) keys: ${keys(first)}\nFirst: ${sample(records[0])}\nLast: ${sample(records.at(-1))}`;
  } catch {
    return undefined;
  }
}

function excerpt(lines) {
  const head = safeSliceStart(lines.slice(0, 30).join("\n"), 1500);
  const tail = safeSliceEnd(lines.slice(-35).join("\n"), 1750);
  const error = lines.findIndex((line) => diagnostic.test(line));
  const parts = [head];
  if (error >= 0) {
    const at = lines[error].search(diagnostic);
    const startAt = Math.max(0, at - 150);
    const head = safeSliceStart(lines[error], at + 450);
    const snippet = safeSliceEnd(head, head.length - startAt);
    parts.push(`[first error @ line ${error + 1}] ${snippet}`);
  }
  parts.push(
    lines.length > 65 ? `[omitted lines 31–${lines.length - 35}, edges may be clipped]` : "[middle omitted]",
    tail,
  );
  return parts.join("\n");
}

function pressureCandidate({ toolName, isError }) {
  return pressureTools.has(toolName) && isError === false;
}

function shadowOptions(shadowMaxBytes) {
  return Number.isFinite(shadowMaxBytes) && shadowMaxBytes >= 1
    ? { shadowMaxBytes: Math.floor(shadowMaxBytes) }
    : {};
}

/**
 * L1 入站归档：把超阈值工具结果改写为带 shadow 指针的短预览，原文先落盘 Shadow。
 *
 * fail-closed 语义：任何一个前置条件不满足、或 Shadow 落盘失败（既非 stored 也非 exists），
 * 都返回 undefined，调用方必须保留原文。
 *
 * @returns {{ target: string, preview: string, savedTokens: number, originalTokens: number,
 *             previewTokens: number, backupPath: string|undefined, reason: string }|undefined}
 */
export function offloadToolResult({
  toolName,
  callId,
  text,
  isError,
  input,
  cwd,
  sessionId,
  shadowPath,
  shadowMaxBytes,
  controller,
  effectiveConfig,
  room,
  guarded,
  fullOutputPath,
}) {
  const name = typeof toolName === "string" ? toolName : "";
  if (typeof text !== "string" || text.length === 0) return undefined;
  if (!controller || !controller.policy) return undefined;
  if (effectiveConfig?.enabled === false || effectiveConfig?.frozen === true) return undefined;
  if (effectiveConfig?.ingressOffload === false) return undefined;
  if (!sessionId || !shadowPath) return undefined;
  if (!validArchiveId("ingress", callId)) return undefined;
  if (excludedTools(effectiveConfig).has(name)) return undefined;
  if (name === "str_replace_editor" && input?.command !== "view") return undefined;
  if (touchesVault(input, shadowPath, cwd)) return undefined;
  if (typeof text.isWellFormed === "function" && !text.isWellFormed()) return undefined;

  const read = reads.has(name);
  const preset = controller.settings?.preset ?? effectiveConfig?.preset ?? "latest";
  const policy = controller.policy;
  const cw = controller.cacheWriteMultiplier ?? 1;
  const readCap = POLICY_PRIORS.DEFAULT_READ_HARD_CAP;
  const minTokens =
    Number.isSafeInteger(effectiveConfig.ingressMinTokens) && effectiveConfig.ingressMinTokens > 0
      ? effectiveConfig.ingressMinTokens
      : 0;

  const base = read
    ? readCap
    : computeBashIngressThreshold(
        controller.rates,
        cw,
        controller.latest,
        policy.getCarrySteps(),
        POLICY_PRIORS.DEFAULT_PREVIEW_TOKENS,
        policy.getOffloadPrior(),
        readCap,
      );
  const dynamicThreshold = isError
    ? Math.max(POLICY_PRIORS.ERROR_INGRESS_FLOOR_TOKENS, base)
    : base;
  const threshold = minTokens > 0 ? Math.max(dynamicThreshold, minTokens) : dynamicThreshold;

  const large = text.length > 200000;
  const roomTokens = Number.isFinite(room) ? room : controller.room;
  const total = estimateTokens(text);
  // 接近窗口压力时，允许更早归档，避免下一次请求直接超窗。
  const pressure =
    !large &&
    preset === "latest" &&
    Number.isFinite(roomTokens) &&
    roomTokens > 0 &&
    total >= roomTokens &&
    pressureCandidate({ toolName: name, isError: isError === true });
  const floor = pressure
    ? Math.min(threshold, Math.max(minTokens, 2 * POLICY_PRIORS.DEFAULT_PREVIEW_TOKENS))
    : threshold;
  if (!large && Buffer.byteLength(text) * 2 < floor) return undefined;
  if (!large && total <= floor) return undefined;

  const lines = text.split("\n");
  const body = (!isError && structured(text, lines, preset)) || excerpt(lines);
  const target = "ingress:" + callId;
  const preview = `${body}\n[shadow:${target}]\n[Live Compact ingress preview: ${lines.length} lines, ~${total} tokens. Use live_compact_context read ${target}#L1-L120 or find with query.]`;
  const cost = estimateTokens(preview);
  const bodyTokens = estimateTokens(body);
  if (cost >= total) return undefined;

  const priced =
    large ||
    read ||
    (total > threshold &&
      shouldOffloadMeasuredIngress(
        controller.rates,
        cw,
        controller.latest,
        policy.getCarrySteps(),
        total,
        cost,
        policy.getOffloadPrior(),
        readCap,
        bodyTokens,
      ));
  if (
    !priced &&
    (!pressure ||
      cost >= roomTokens ||
      total < 2 * measuredPreviewFloorBase(cost, bodyTokens) ||
      !guarded?.())
  ) {
    return undefined;
  }

  const backup = rememberOriginal(
    {
      targetId: target,
      toolCallId: target,
      toolName: name,
      text,
      archiveKind: "ingress",
      ...(typeof fullOutputPath === "string" && fullOutputPath ? { fullOutputPath } : {}),
    },
    sessionId,
    shadowPath,
    shadowOptions(shadowMaxBytes),
  );
  if (backup.status !== "stored" && backup.status !== "exists") return undefined;

  const savedTokens = total - cost;
  controller.recordOffload(target, savedTokens, backup.path);

  const reason = !priced
    ? "append-only-pressure"
    : large
      ? "large"
      : read
        ? "read"
        : pressure
          ? "pressure"
          : "threshold";

  return {
    target,
    preview: typeof preview.toWellFormed === "function" ? preview.toWellFormed() : preview,
    savedTokens,
    originalTokens: total,
    previewTokens: cost,
    backupPath: backup.path,
    reason,
  };
}
