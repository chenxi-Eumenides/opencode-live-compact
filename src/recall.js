// 归档召回：按 toolCallId / cut:<id> / ingress:<id> / fold:<id>[:catalog][#L1-L20] 取回原文，
// 或在当前会话全部 Shadow 归档中做安全 literal/正则搜索。
// Ported from pi-live-compact/src/recall.mjs for OpenCode Live Compact.
// 直接接收 sessionId 字符串与 shadow 根目录（shadowPath），不依赖宿主 session 管理器。
import { directory } from "./penro-directory.js";
import { archiveTarget } from "./penro-ids.js";
import { Script, createContext } from "node:vm";
import { safeSliceStart, temporaryOutputPath } from "./plan.js";
import { readShadowRecord, shadowRecords, shadowTarget } from "./shadow.js";

const MAX_TEXT = 20000;
const MAX_MATCHES = 100;
const MAX_HIT_LINES = 5;
const MAX_PREVIEW_CHARS = 160;
const RECALL_SCAN_MAX_BYTES = 64 * 1024 * 1024;
const regexMatchLines = new Script(`
  expression.lastIndex = 0;
  if (!expression.test(text)) {
    result = null;
  } else {
    const lines = text.split("\\n");
    const found = [];
    let more = false;
    for (let i = 0; i < lines.length; i++) {
      expression.lastIndex = 0;
      if (!expression.test(lines[i])) continue;
      if (found.length < maxLines) {
        found.push({ line: i + 1, raw: lines[i].slice(0, maxPreview + 1) });
      } else {
        more = true;
        break;
      }
    }
    result = { found, more };
  }
`);

function matcher(pattern, forceLiteral = false) {
  // 仅识别合法 JS flag 集，避免把 /etc/hosts 这类路径误当正则。
  const regex = forceLiteral ? null : /^\/(.*)\/([dgimsuvy]*)$/s.exec(pattern);
  if (!regex) {
    return (text) => {
      if (!text.includes(pattern)) return null;
      const lines = text.split("\n");
      const matchLines = [];
      let moreMatches = false;
      for (let i = 0; i < lines.length; i++) {
        if (!lines[i].includes(pattern)) continue;
        if (matchLines.length < MAX_HIT_LINES) {
          matchLines.push({ line: i + 1, preview: safeSliceStart(lines[i], MAX_PREVIEW_CHARS) });
        } else {
          moreMatches = true;
          break;
        }
      }
      return { matchLines, ...(moreMatches ? { moreMatches: true } : {}) };
    };
  }
  const context = createContext({
    expression: new RegExp(regex[1], regex[2]), text: "", maxLines: MAX_HIT_LINES, maxPreview: MAX_PREVIEW_CHARS, result: null,
  });
  return (text) => {
    context.text = text;
    context.result = null;
    regexMatchLines.runInContext(context, { timeout: 250 });
    const outcome = context.result;
    if (!outcome) return null;
    const matchLines = Array.from(outcome.found, ({ line, raw }) => ({ line, preview: safeSliceStart(raw, MAX_PREVIEW_CHARS) }));
    return { matchLines, ...(outcome.more ? { moreMatches: true } : {}) };
  };
}

function positiveInteger(value, fallback) {
  return Number.isSafeInteger(value) && value > 0 ? value : fallback;
}

function recordInfo(record) {
  const fullOutputPath = temporaryOutputPath(record.fullOutputPath);
  return {
    toolCallId: record.toolCallId,
    toolName: record.toolName,
    lines: record.lines,
    bytes: record.bytes,
    ...(fullOutputPath ? { fullOutputPath } : {}),
  };
}

function excerpt(record, offset, limit, charOffset = 1) {
  const lines = record.text.split("\n");
  const start = positiveInteger(offset, 1) - 1;
  const end = Math.min(start + positiveInteger(limit, lines.length), lines.length);
  const selected = lines.slice(start, end).join("\n");
  const from = charOffset - 1;
  if (!Number.isSafeInteger(charOffset) || from < 0 || from > selected.length
    || (from > 0 && /[\uDC00-\uDFFF]/.test(selected.charAt(from)) && /[\uD800-\uDBFF]/.test(selected.charAt(from - 1)))) {
    return { error: "字符位置无效，请使用上次返回的 nextCharOffset。" };
  }
  let text = selected.slice(from, from + MAX_TEXT);
  if (from + text.length < selected.length && /[\uD800-\uDBFF]$/.test(text)) text = text.slice(0, -1);
  return {
    ...recordInfo(record), text, offset: start + 1,
    linesReturned: start < end && text.length > 0 ? text.split("\n").length : 0,
    truncated: from > 0 || from + text.length < selected.length || start > 0 || end < lines.length,
    ...(from + text.length < selected.length ? { nextCharOffset: from + text.length + 1 } : {}),
  };
}

function foldIndex(sessionId, root) {
  const rows = [];
  for (const ref of shadowRecords(sessionId, root)) {
    if (ref.version !== "v3") continue;
    try {
      const meta = readShadowRecord(ref, sessionId, { metadataOnly: true });
      if (meta?.archiveKind === "fold" && /^fold:[a-f0-9-]+$/.test(meta.targetId)) {
        rows.push(`${meta.ts} ${meta.targetId}:catalog (${meta.bytes} bytes)`);
      }
    } catch { /* A damaged record cannot hide other entries. */ }
  }
  const text = rows.sort().reverse().join("\n");
  return { toolCallId: "fold:index", text, lines: rows.length, bytes: Buffer.byteLength(text) };
}

function renderArchive(record, catalog) {
  if (record.archiveKind !== "fold") return record;
  const pages = directory(JSON.parse(record.text), record.targetId, record.transcriptVersion === 2);
  const text = catalog ? pages.catalog : pages.transcript;
  return { ...record, text, lines: text.split("\n").length };
}

function normalizeShadowTarget(raw) {
  if (typeof raw !== "string") return raw;
  const trimmed = raw.trim();
  // 容忍模型直接复制整段标记（如 "[shadow:ingress:call_1]" 或 "[shadow:fold:uuid]#L1-L20"）。
  const wrapped = /^\[shadow:([^\]]+)\](.*)$/.exec(trimmed);
  if (wrapped) return `${wrapped[1]}${wrapped[2]}`;
  return trimmed;
}

function readTarget(args, sessionId, root, onRead) {
  const { toolCallId, query, offset, limit, charOffset } = args;
  const normalizedTarget = normalizeShadowTarget(toolCallId);
  const parsed = archiveTarget(normalizedTarget);
  if (!parsed || parsed.resultSeq !== undefined) {
    return {
      error: `Invalid archive target "${String(toolCallId)}". Use ingress:<id>, cut:<id>, fold:<id>, fold:<id>:catalog, fold:<id>#L1-L20, or fold:index.`,
    };
  }
  const { key, first, last } = parsed;
  const start = first ? Number(first) : positiveInteger(offset, 1);
  const end = last ? Number(last) : first ? start : undefined;
  if (!Number.isSafeInteger(start) || start < 1 || (end !== undefined && (!Number.isSafeInteger(end) || end < start))) {
    return { error: "Invalid line range" };
  }
  const catalog = key.startsWith("fold:") && key.endsWith(":catalog");
  const base = catalog ? key.slice(0, -8) : key;
  const candidates = base.startsWith("cut:") ? [base.slice(4)] :
    /^(ingress|fold):/.test(base) ? [base] : ["ingress:" + base, base];
  let source;
  let record = key === "fold:index" ? foldIndex(sessionId, root) : undefined;
  let skipped = 0;
  for (const id of candidates) {
    if (record) break;
    const filter = base.startsWith("cut:") ? { cutId: id } : { toolCallId: id };
    // O(1) 直查当前 v3 目标键；未命中或损坏再回退扫描目录（兼容 v2 与别名）。
    try {
      const direct = shadowTarget(sessionId, id, root);
      const found = readShadowRecord({ dir: direct.dir, key: direct.key, version: "v3" }, sessionId, filter);
      if (found) {
        record = renderArchive(found, catalog);
        if (!catalog) source = found.archiveKind === "ingress" ? found.targetId : direct.key + ".txt";
        break;
      }
    } catch (error) {
      if (error.toolCallId === id) return { error: `备份校验失败（${error.message}）。` };
    }
    for (const ref of shadowRecords(sessionId, root)) {
      try {
        const found = readShadowRecord(ref, sessionId, filter);
        if (found) {
          record = renderArchive(found, catalog);
          // File reads and all tool aliases identify the same verified body.
          // Ingress uses the original trial key, even after settlement.
          if (!catalog) source = found.archiveKind === "ingress" ? found.targetId : ref.key + ".txt";
          break;
        }
      } catch (error) {
        if (error.toolCallId === id) return { error: `备份校验失败（${error.message}）。` };
        skipped++;
      }
    }
  }
  if (!record) {
    return {
      error: `当前会话中没有 target="${key}" 的可读备份。请核对 [shadow:...] 标记中的 ID，或用 action="find"（不带 target）搜索归档，或用 action="read" target="fold:index" 查看折叠目录。`,
      skipped,
    };
  }
  if (query !== undefined) {
    if (typeof query !== "string" || !query || query.length > 512) return { error: "Invalid query" };
    const hits = [];
    const lines = record.text.split("\n");
    for (let i = start - 1; i < Math.min(end ?? lines.length, lines.length); i++) {
      const line = lines[i];
      const at = line.indexOf(query);
      if (at < 0) continue;
      let left = Math.max(0, at - 60);
      if (left > 0 && /[\uDC00-\uDFFF]/.test(line.charAt(left))
        && /[\uD800-\uDBFF]/.test(line.charAt(left - 1))) {
        left -= 1;
      }
      let right = Math.min(line.length, at + Math.max(160, query.length + 40));
      if (right < line.length && /[\uD800-\uDBFF]/.test(line.charAt(right - 1))
        && /[\uDC00-\uDFFF]/.test(line.charAt(right))) {
        right -= 1;
      }
      hits.push({ line: i + 1, text: line.slice(left, right) });
      if (hits.length >= Math.min(positiveInteger(limit, 20), MAX_MATCHES)) break;
    }
    onRead?.(record.toolCallId, hits.length && query.trim() ? source : undefined);
    return { ...recordInfo(record), hits };
  }
  const page = excerpt(record, start, end ? end - start + 1 : limit, charOffset);
  if (!page.error) onRead?.(record.toolCallId, page.text.trim() ? source : undefined);
  return page;
}

// sessionId 为纯字符串，root 为 Shadow 根目录（shadowPath）；省略时使用默认状态目录。
export function recallShadow(args, sessionId, root, options = {}) {
  if (!sessionId) return { error: "无可召回的持久化会话。" };
  const { toolCallId, pattern, limit, charOffset } = args ?? {};
  if (toolCallId !== undefined && (typeof toolCallId !== "string" || !toolCallId || pattern !== undefined)) {
    return { error: "请只指定 toolCallId 或 pattern 中的一项。" };
  }

  if (toolCallId !== undefined) return readTarget(args, sessionId, root, options.onRead);
  if (charOffset !== undefined) return { error: "charOffset 仅用于按 toolCallId 取回原文。" };
  const forceLiteral = args?.literal === true || options?.literal === true;
  let matches;
  if (typeof pattern !== "string" || !pattern.length || pattern.length > 512) return { error: "pattern 必须为 1–512 个字符。" };
  try {
    matches = matcher(pattern, forceLiteral);
  } catch {
    return { error: "无效的正则表达式。" };
  }
  const hits = [];
  const seen = new Set();
  const maxMatches = Math.min(positiveInteger(limit, 20), MAX_MATCHES);
  const maxScanBytes = positiveInteger(options.maxScanBytes, RECALL_SCAN_MAX_BYTES);
  let skipped = 0;
  let scannedBytes = 0;
  let scanTruncated = false;
  for (const ref of shadowRecords(sessionId, root)) {
    if (seen.has(ref.key)) continue;
    if (scannedBytes >= maxScanBytes) {
      scanTruncated = true;
      break;
    }
    let record;
    try {
      record = readShadowRecord(ref, sessionId);
      if (record) record = renderArchive(record);
    } catch (error) {
      skipped++;
      continue;
    }
    if (!record) continue;
    seen.add(ref.key);
    scannedBytes += record.bytes;
    let found;
    try {
      found = matches(record.text);
    } catch {
      return { error: "正则匹配超时。", hits, skipped };
    }
    if (!found) continue;
    hits.push({ ...recordInfo(record), ...found });
    if (hits.length >= maxMatches) break;
  }
  return { hits, skipped, ...(scanTruncated ? { scanTruncated: true, scannedBytes } : {}) };
}


