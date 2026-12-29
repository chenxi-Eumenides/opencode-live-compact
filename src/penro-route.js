// 路由前置判断：会话暂停状态与 append-only 推理保护（OpenCode V2 投影消息格式）。
// Derived from Penro Loop v1.2.0 by Xiangjin Xie. Apache-2.0, see NOTICE and LICENSE.
// Adapted from pi-live-compact/src/penro-route.js for OpenCode V2 projected messages.

/**
 * 会话是否暂停：全局关闭、会话覆写关闭或冻结都视为暂停。
 * @param {object|undefined} state 会话状态（含 sessionOverrides）
 * @param {object|undefined} effectiveConfig 已解析的生效配置
 */
export function sessionPaused(state, effectiveConfig) {
  return (
    effectiveConfig?.enabled === false ||
    state?.sessionOverrides?.enabled === false ||
    state?.sessionOverrides?.frozen === true
  );
}

const present = (value) => typeof value === "string" && value.trim().length > 0;

// 明确代表加密/签名推理的 providerMetadata 字段名（小写比较）。
// 注意：普通网关的 reasoningField: "reasoning_content" 是明文推理字段，不在列表内，
// 不能被误判为签名推理。
const PROTECTED_METADATA_KEYS = new Set([
  "signature",
  "thoughtsignature",
  "thought_signature",
  "encryptedcontent",
  "encrypted_content",
  "encrypted",
  "redacted",
  "reasoning_opaque",
  "reasoningopaque",
]);

function hasProtectedMetadata(value, depth = 0) {
  if (!value || typeof value !== "object" || depth > 8) return false;
  if (Array.isArray(value)) {
    return value.some((item) => hasProtectedMetadata(item, depth + 1));
  }
  for (const [key, child] of Object.entries(value)) {
    const lower = key.toLowerCase();
    if (PROTECTED_METADATA_KEYS.has(lower)) {
      // { redacted: false } 之类显式假值不算受保护标记；空的加密字段也不算。
      if (lower === "redacted" && child === false) continue;
      if (child === false || child === null || child === undefined || child === "") continue;
      return true;
    }
    if (child && typeof child === "object" && hasProtectedMetadata(child, depth + 1)) {
      return true;
    }
  }
  return false;
}

// 兼容 provider 直接提供的 reasoning_details / reasoning_opaque 结构。
function protectedDetails(value) {
  if (!value || typeof value !== "object") return false;
  if (present(value.reasoning_opaque) || present(value.reasoningOpaque)) return true;
  const details = value.reasoning_details ?? value.reasoningDetails;
  if (Array.isArray(details)) {
    for (const item of details) {
      if (!item || typeof item !== "object") continue;
      if (item.redacted === true) return true;
      if (
        [
          item.data,
          item.signature,
          item.thoughtSignature,
          item.thinkingSignature,
          item.encrypted_content,
          item.encryptedContent,
        ].some(present)
      ) {
        return true;
      }
    }
  }
  return false;
}

// OpenCode V2 投影中，推理分片通常是 { type: "reasoning", text, providerMetadata }。
// 明文推理（如 reasoning_content）不应命中任何签名规则。
const REASONING_BLOCK_TYPES = new Set([
  "thinking",
  "reasoning",
  "reasoning.encrypted",
  "redacted_thinking",
]);

function signedBlock(block) {
  if (!block || typeof block !== "object") return false;
  if (block.redacted_thinking === true) return true;
  if (block.type === "redacted_thinking") return true;
  if (block.redacted === true) return true;
  if (present(block.thoughtSignature) || present(block.thought_signature)) return true;
  if (protectedDetails(block)) return true;
  if (
    hasProtectedMetadata(block.providerMetadata) ||
    hasProtectedMetadata(block.provider_metadata)
  ) {
    return true;
  }
  if (REASONING_BLOCK_TYPES.has(block.type)) {
    if (
      [block.signature, block.thinkingSignature, block.encrypted_content, block.encryptedContent, block.data].some(
        present,
      )
    ) {
      return true;
    }
  }
  return false;
}

function protectedMessage(entry) {
  const message = entry?.message ?? entry;
  if (!message || typeof message !== "object" || message.role !== "assistant") return false;
  if (protectedDetails(message)) return true;
  if (
    hasProtectedMetadata(message.providerMetadata) ||
    hasProtectedMetadata(message.provider_metadata)
  ) {
    return true;
  }
  if (!Array.isArray(message.content)) return false;
  return message.content.some((block) => signedBlock(block));
}

// Responses 协议判断：只在 api 或 package 明确指向 responses 时生效。
// api 可能是字符串，也可能是 { id, npm, url } 对象形态。
function responsesProtocol(model) {
  const rawApi = model?.api;
  const api =
    rawApi && typeof rawApi === "object"
      ? [rawApi.id, rawApi.npm, rawApi.url].filter(Boolean).join(" ")
      : String(rawApi ?? "");
  const pkg = String(model?.package ?? "");
  return /responses/i.test(api) || /responses/i.test(pkg);
}

/**
 * 判断当前消息历史是否必须 append-only（禁止原位改写/删除旧消息）。
 * 返回 undefined 表示可以改写；否则返回原因字符串。
 *
 * @param {"auto"|"on"|"off"} mode appendOnlyReasoningGuard 配置
 * @param {object|undefined} model 模型信息（id/providerID/api/package）
 * @param {Array<object>|undefined} messages 投影消息（或 { message } 包装）
 * @returns {"forced"|"protected-replay"|"responses"|undefined}
 */
export function appendOnlyReason(mode, model, messages) {
  if (mode === "on") return "forced";
  if (mode === "off") return undefined;
  if (Array.isArray(messages) && messages.some(protectedMessage)) return "protected-replay";

  const rawId = model?.id ?? model?.modelID ?? "";
  const name = String(rawId).split("/").at(-1);
  const match = /^gpt-(\d+)(?:\.(\d+))?/i.exec(name);
  const isResponsesModel =
    /^(?:o3|o4)\b/i.test(name) ||
    (match && (+match[1] > 6 || (+match[1] === 6 && Number(match[2] ?? 0) >= 2)));
  if (isResponsesModel && responsesProtocol(model)) return "responses";
  return undefined;
}
