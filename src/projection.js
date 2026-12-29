// OpenCode V2 消息投影桥接层：把持久化会话状态（L2 本地小切 / L3 阶段折叠 / 回执）投影成
// 当次请求可发送的 OpenCode AI 消息，并把 OpenCode messages / session.context 历史统一转换为
// Penro 标准 ProjectionEntry[]，保证 context、experimental.idle 与 live_compact_context 三处
// 看到的 sourceId / groupsOf 完全一致。
// 零外部依赖，纯 ESM。所有函数不修改原始持久化历史。

// ---------------------------------------------------------------------------
// 通用小工具
// ---------------------------------------------------------------------------

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

// 深拷贝消息，避免路由层后续改写污染宿主持久化对象。
function cloneValue(value) {
  if (value === undefined) return undefined;
  try {
    return structuredClone(value);
  } catch {
    return JSON.parse(JSON.stringify(value));
  }
}

function safeStringify(value) {
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

// 是否为纯文本内容块（execute.after content 数组 / tool-result content 数组共用判定）。
function isTextContentPart(part) {
  if (typeof part === "string") return true;
  if (!isPlainObject(part)) return false;
  return part.type === "text" || part.type === "error-text";
}

function joinTextParts(parts) {
  return parts.join("\n");
}

// ---------------------------------------------------------------------------
// 1. 工具结果文本提取与替换（execute.after 与 context tool-result 两套形状）
// ---------------------------------------------------------------------------

/**
 * 从工具结果中提取纯文本与保留块。
 * 兼容：
 *  - execute.after 的 `{ content: string | Array, metadata? }`
 *  - context/tool-result 的 `{ type: "text" | "error-text" | "json" | "content", value }`
 * 返回 `{ text, hasNonText, nonTextParts }`；nonTextParts 用于保护 image/media 不丢失。
 */
export function extractToolResultText(result) {
  const collectFromArray = (array) => {
    const texts = [];
    const nonTextParts = [];
    for (const part of array) {
      if (typeof part === "string") {
        texts.push(part);
        continue;
      }
      if (!isPlainObject(part)) continue;
      if (part.type === "text" && typeof part.text === "string") {
        texts.push(part.text);
      } else if (part.type === "text" && typeof part.value === "string") {
        texts.push(part.value);
      } else if (part.type === "error-text" && typeof part.value === "string") {
        texts.push(part.value);
      } else if (isTextContentPart(part)) {
        if (typeof part.text === "string") texts.push(part.text);
        else if (typeof part.value === "string") texts.push(part.value);
      } else {
        nonTextParts.push(part);
      }
    }
    return { text: joinTextParts(texts), hasNonText: nonTextParts.length > 0, nonTextParts };
  };

  if (result === null || result === undefined) {
    return { text: "", hasNonText: false, nonTextParts: [] };
  }
  if (typeof result === "string") {
    return { text: result, hasNonText: false, nonTextParts: [] };
  }
  if (Array.isArray(result)) {
    return collectFromArray(result);
  }
  if (!isPlainObject(result)) {
    return { text: String(result), hasNonText: false, nonTextParts: [] };
  }

  // tool-result.result 形状
  if (typeof result.type === "string" && Object.hasOwn(result, "value")) {
    switch (result.type) {
      case "text":
      case "error-text":
        return {
          text: typeof result.value === "string" ? result.value : String(result.value ?? ""),
          hasNonText: false,
          nonTextParts: [],
        };
      case "json":
        return {
          text: typeof result.value === "string" ? result.value : safeStringify(result.value),
          hasNonText: false,
          nonTextParts: [],
        };
      case "content":
        if (Array.isArray(result.value)) return collectFromArray(result.value);
        return { text: String(result.value ?? ""), hasNonText: false, nonTextParts: [] };
      default:
        break;
    }
  }

  // execute.after.result 形状：{ output, content, metadata }
  if (Object.hasOwn(result, "content")) {
    const content = result.content;
    if (typeof content === "string") {
      return { text: content, hasNonText: false, nonTextParts: [] };
    }
    if (Array.isArray(content)) return collectFromArray(content);
  }

  // 兜底：value 字段
  if (typeof result.value === "string") {
    return { text: result.value, hasNonText: false, nonTextParts: [] };
  }
  return { text: "", hasNonText: false, nonTextParts: [] };
}

/**
 * 构造新的 execute.after `result`：保留 metadata 等字段，更新 content 为替换文本；
 * 若原 content 是数组且含非文本块（image/media），只替换文本块并保留非文本块。
 */
export function replaceExecuteAfterResult(result, replacementText) {
  const text = String(replacementText ?? "");
  if (!isPlainObject(result)) {
    return { content: text };
  }
  const content = result.content;
  if (Array.isArray(content)) {
    const nonText = content.filter((part) => !isTextContentPart(part));
    if (nonText.length > 0) {
      return { ...result, content: [...nonText, { type: "text", text }] };
    }
  }
  return { ...result, content: text };
}

/**
 * 更新 context 事件 `tool-result.result` 为新文本；保留非文本 image/media 块。
 * 返回新的 result 对象（不原地改原对象，调用方赋值到 part.result）。
 */
export function replaceContextToolResult(partResult, replacementText) {
  const text = String(replacementText ?? "");
  if (!isPlainObject(partResult)) {
    return { type: "text", value: text };
  }
  if (partResult.type === "content" && Array.isArray(partResult.value)) {
    const nonText = partResult.value.filter((part) => !isTextContentPart(part));
    if (nonText.length > 0) {
      return { ...partResult, type: "content", value: [...nonText, { type: "text", text }] };
    }
  }
  // text / error-text / json / content(纯文本) 统一替换为 text
  return { ...partResult, type: "text", value: text };
}

// ---------------------------------------------------------------------------
// 2. 投影辅助：消息 sourceId、tool-call/tool-result 定位、回执文本
// ---------------------------------------------------------------------------

// 与 toPenroProjectionFromMessages 完全一致的 sourceId 规则，避免两处漂移。
function messageSourceId(message, index) {
  if (!isPlainObject(message)) return null;
  if (message.role === "user") {
    return typeof message.id === "string" && message.id ? message.id : `user:${index}`;
  }
  if (message.role === "assistant") {
    return typeof message.id === "string" && message.id ? message.id : `asst:${index}`;
  }
  return null;
}

function messageContainsToolResult(message, sourceId) {
  if (typeof sourceId !== "string" || !sourceId.startsWith("tool:")) return false;
  const callId = sourceId.slice("tool:".length);
  if (message?.role !== "tool" || !Array.isArray(message.content)) return false;
  return message.content.some((part) => part?.type === "tool-result" && part?.id === callId);
}

function messageHasToolCall(message, callId) {
  if (message?.role !== "assistant" || !Array.isArray(message.content)) return false;
  return message.content.some(
    (part) =>
      (part?.type === "tool-call" || part?.type === "toolCall") &&
      typeof part.id === "string" &&
      part.id === callId,
  );
}

// 把 receipts 中记录的任意值渲染成简短的 <penro_receipt> 文本。
function receiptTextOf(value) {
  let body = "";
  if (typeof value === "string") {
    body = value;
  } else if (isPlainObject(value)) {
    if (typeof value.text === "string") body = value.text;
    else if (typeof value.receipt === "string") body = value.receipt;
    else if (typeof value.markdown === "string") body = value.markdown;
    else body = safeStringify(value);
  } else {
    body = String(value ?? "");
  }
  if (/^\s*<penro_receipt\b/i.test(body)) return body;
  const maxLength = 2000;
  const clipped = body.length > maxLength ? `${body.slice(0, maxLength)}…[truncated]` : body;
  return `<penro_receipt>\n${clipped}\n</penro_receipt>`;
}

function cutCardTextOf(cut) {
  if (typeof cut === "string") return cut;
  if (!isPlainObject(cut)) return undefined;
  if (typeof cut.cardText === "string" && cut.cardText) return cut.cardText;
  if (typeof cut.text === "string" && cut.text) return cut.text;
  return undefined;
}

// ---------------------------------------------------------------------------
// 3. 会话投影：L3 folds -> L3 receipts -> L2 cuts -> transient notice -> 完整性检查
// ---------------------------------------------------------------------------

/**
 * 将会话级状态投影到 OpenCode `context` 事件的 messages。
 * 不修改原始 messages；返回 `{ messages, appliedCuts, appliedFolds, appliedReceipts, noticeAppended }`。
 *
 * sessionState 约定：
 *  - folds: [{ firstSourceId, coveredSourceIds, summaryText, deleteOnly, correction, callId }]
 *  - receipts: { [maintenanceCallId]: string | object }
 *  - cuts: { [toolCallId]: { cardText } | string }
 */
export function applySessionProjectionToMessages(messages, sessionState = {}, options = {}) {
  const { applyLocalCut = true, transientNotice = null } = options ?? {};
  const source = Array.isArray(messages) ? messages : [];
  let projected = cloneValue(source);
  const state = isPlainObject(sessionState) ? sessionState : {};
  const stats = { appliedCuts: 0, appliedFolds: 0, appliedReceipts: 0, noticeAppended: false };

  // 提前记录每条消息的原始索引与 sourceId：后续删除/替换不会让 fallback ID 漂移。
  const meta = new WeakMap();
  projected.forEach((message, index) => {
    if (isPlainObject(message)) {
      meta.set(message, { index, sourceId: messageSourceId(message, index) });
    }
  });

  const folds = Array.isArray(state.folds) ? state.folds : [];
  const receiptsMap = isPlainObject(state.receipts) ? state.receipts : {};
  const foldedToolIds = new Set();
  const foldedAssistantIds = new Set();

  // ---- 步骤 1：L3 folds ----
  for (let foldIndex = 0; foldIndex < folds.length; foldIndex += 1) {
    const fold = folds[foldIndex];
    if (!isPlainObject(fold)) continue;

    const coveredSourceIds = Array.isArray(fold.coveredSourceIds)
      ? fold.coveredSourceIds
      : Array.isArray(fold.sourceIds)
        ? fold.sourceIds
        : [];
    const covered = new Set();
    if (typeof fold.firstSourceId === "string" && fold.firstSourceId) covered.add(fold.firstSourceId);
    for (const id of coveredSourceIds) {
      if (typeof id === "string" && id) covered.add(id);
    }

    const coveredAssistantIds = new Set();
    const coveredToolIds = new Set();
    for (const id of covered) {
      if (id.startsWith("tool:")) coveredToolIds.add(id.slice("tool:".length));
      else coveredAssistantIds.add(id);
    }

    const rawCallId = typeof fold.callId === "string" && fold.callId
      ? fold.callId.startsWith("tool:") ? fold.callId.slice("tool:".length) : fold.callId
      : null;
    let maintenanceCallId = null;
    if (rawCallId) {
      if (fold.correction === true) {
        // 实验性更正：solo-call（维护调用）的 assistant + tool 一起被更正摘要替换。
        maintenanceCallId = rawCallId;
        coveredToolIds.add(rawCallId);
      } else if (!Object.hasOwn(receiptsMap, rawCallId) && !Object.hasOwn(receiptsMap, fold.callId)) {
        // 兼容折叠记录直接用 callId 指向被折叠工具调用的形态；
        // 若该 callId 已登记在 receipts 中，则它是维护调用本身，必须保留给回执步骤处理。
        coveredToolIds.add(rawCallId);
      }
    }

    for (const id of coveredToolIds) foldedToolIds.add(id);
    for (const id of coveredAssistantIds) foldedAssistantIds.add(id);

    const summaryText = typeof fold.summaryText === "string"
      ? fold.summaryText
      : typeof fold.summary === "string"
        ? fold.summary
        : "";
    const deleteOnly = fold.deleteOnly === true;
    const shouldInsert = !deleteOnly && summaryText.trim() !== "";
    const firstSourceId = typeof fold.firstSourceId === "string" && fold.firstSourceId
      ? fold.firstSourceId
      : null;

    // 定位锚点：优先 firstSourceId，其次最早出现的被覆盖 assistant，再次 correction 的 solo-call assistant。
    let anchorMessage = null;
    if (firstSourceId) {
      anchorMessage = projected.find((message) => {
        if (!isPlainObject(message)) return false;
        const info = meta.get(message);
        if (info?.sourceId === firstSourceId) return true;
        return messageContainsToolResult(message, firstSourceId);
      }) ?? null;
    }
    if (!anchorMessage && coveredAssistantIds.size > 0) {
      anchorMessage = projected.find((message) => {
        if (message?.role !== "assistant") return false;
        const info = meta.get(message);
        return Boolean(info && coveredAssistantIds.has(info.sourceId));
      }) ?? null;
    }
    if (!anchorMessage && fold.correction === true && maintenanceCallId) {
      anchorMessage = projected.find((message) => messageHasToolCall(message, maintenanceCallId)) ?? null;
    }

    const anchorMeta = anchorMessage ? meta.get(anchorMessage) : undefined;
    let replacement = null;
    if (shouldInsert) {
      const replacementId = firstSourceId ?? anchorMeta?.sourceId
        ?? (maintenanceCallId ? `fold:${maintenanceCallId}` : `fold:${foldIndex}`);
      replacement = {
        id: replacementId,
        role: "assistant",
        content: [{ type: "text", text: summaryText }],
      };
      meta.set(replacement, {
        index: anchorMeta ? anchorMeta.index : Number.MAX_SAFE_INTEGER,
        sourceId: replacementId,
      });
    }

    let changed = false;
    const next = [];
    for (const message of projected) {
      const info = isPlainObject(message) ? meta.get(message) : undefined;
      const isAnchor = anchorMessage !== null && message === anchorMessage;

      if (isAnchor && replacement && message?.role === "assistant") {
        // 原位替换为合法 assistant 文本摘要消息
        next.push(replacement);
        changed = true;
        continue;
      }
      if (isAnchor && replacement) {
        // 锚点不是 assistant（如 tool 消息）：在它之前插入摘要，原消息继续做过滤
        next.push(replacement);
        changed = true;
      }

      if (message?.role === "assistant" && info) {
        const coveredAssistant = coveredAssistantIds.has(info.sourceId);
        const soloCorrection = fold.correction === true && Boolean(maintenanceCallId)
          && messageHasToolCall(message, maintenanceCallId);
        if (coveredAssistant || soloCorrection) {
          changed = true;
          continue;
        }
      }

      if (message?.role === "tool" && Array.isArray(message.content)) {
        const kept = [];
        let dropped = false;
        for (const part of message.content) {
          if (part?.type === "tool-result" && typeof part.id === "string" && coveredToolIds.has(part.id)) {
            dropped = true;
            continue;
          }
          kept.push(part);
        }
        if (dropped) {
          changed = true;
          if (kept.length === 0) continue;
          const cloned = { ...message, content: kept };
          meta.set(cloned, info);
          next.push(cloned);
          continue;
        }
      }
      next.push(message);
    }

    projected = next;
    if (changed) stats.appliedFolds += 1;
  }

  // ---- 步骤 2：L3 receipts（维护调用结果替换为简短 <penro_receipt>） ----
  const receiptedIds = new Set();
  if (Object.keys(receiptsMap).length > 0) {
    for (const message of projected) {
      if (message?.role !== "tool" || !Array.isArray(message.content)) continue;
      let modified = false;
      const parts = message.content.map((part) => {
        if (part?.type !== "tool-result" || typeof part.id !== "string") return part;
        if (!Object.hasOwn(receiptsMap, part.id)) return part;
        const replacementText = receiptTextOf(receiptsMap[part.id]);
        const result = replaceContextToolResult(part.result, replacementText);
        receiptedIds.add(part.id);
        stats.appliedReceipts += 1;
        modified = true;
        return { ...part, result };
      });
      if (modified) message.content = parts;
    }
  }

  // ---- 步骤 3：L2 cuts（仅当 applyLocalCut === true） ----
  if (applyLocalCut === true) {
    const cuts = isPlainObject(state.cuts) ? state.cuts : {};
    for (const message of projected) {
      if (message?.role !== "tool" || !Array.isArray(message.content)) continue;
      let modified = false;
      const parts = message.content.map((part) => {
        if (part?.type !== "tool-result" || typeof part.id !== "string") return part;
        // 不覆盖已被 L3 折叠删除或已替换为回执的条目
        if (foldedToolIds.has(part.id) || receiptedIds.has(part.id)) return part;
        if (!Object.hasOwn(cuts, part.id)) return part;
        const cardText = cutCardTextOf(cuts[part.id]);
        if (typeof cardText !== "string" || !cardText) return part;
        const result = replaceContextToolResult(part.result, cardText);
        stats.appliedCuts += 1;
        modified = true;
        return { ...part, result };
      });
      if (modified) message.content = parts;
    }
  }

  // ---- 步骤 4：L3 临时 notice（仅本次请求可见，不写入持久化历史） ----
  if (typeof transientNotice === "string" && transientNotice.trim() !== "") {
    projected.push({
      role: "user",
      content: [{ type: "text", text: transientNotice }],
    });
    stats.noticeAppended = true;
  }

  // ---- 步骤 5：安全完整性检查 ----
  // 绝不留下孤立的 tool-result（对应 tool-call 已被删除），也不留下空的 tool 消息。
  const activeToolCallIds = new Set();
  for (const message of projected) {
    if (message?.role !== "assistant" || !Array.isArray(message.content)) continue;
    for (const part of message.content) {
      if ((part?.type === "tool-call" || part?.type === "toolCall") && typeof part.id === "string") {
        activeToolCallIds.add(part.id);
      }
    }
  }
  const cleaned = [];
  for (const message of projected) {
    if (message?.role === "tool") {
      const parts = Array.isArray(message.content) ? message.content : [];
      const kept = parts.filter(
        (part) => !(part?.type === "tool-result" && !(typeof part.id === "string" && activeToolCallIds.has(part.id))),
      );
      if (kept.length === 0) continue;
      if (kept.length !== parts.length) message.content = kept;
    }
    cleaned.push(message);
  }

  return {
    messages: cleaned,
    appliedCuts: stats.appliedCuts,
    appliedFolds: stats.appliedFolds,
    appliedReceipts: stats.appliedReceipts,
    noticeAppended: stats.noticeAppended,
  };
}

// ---------------------------------------------------------------------------
// 4. OpenCode messages -> Penro ProjectionEntry[]
// ---------------------------------------------------------------------------

function normalizeUserContent(content) {
  if (typeof content === "string") return [{ type: "text", text: content }];
  if (!Array.isArray(content)) return [];
  const blocks = [];
  for (const part of content) {
    if (typeof part === "string") {
      blocks.push({ type: "text", text: part });
      continue;
    }
    if (!isPlainObject(part)) continue;
    if (part.type === "text") {
      blocks.push({ type: "text", text: typeof part.text === "string" ? part.text : String(part.value ?? "") });
    } else {
      blocks.push({ ...part });
    }
  }
  return blocks;
}

function normalizeNonTextBlock(part) {
  if (!isPlainObject(part)) return { type: "image", value: part };
  if (part.type === "image" || part.type === "media") return { ...part };
  if (part.type === "file") return { type: "image", ...part };
  return { ...part };
}

/**
 * 将（已投影后的）OpenCode `event.messages` 转换为 penro-fold / plan 标准的
 * `ProjectionEntry[]`（`{ index, sourceId, message }`）。
 * - user -> 一条 entry
 * - assistant -> 一条 entry（text / thinking / toolCall）
 * - tool -> 每个 tool-result part 拆成独立 entry（sourceId = "tool:" + part.id）
 */
export function toPenroProjectionFromMessages(messages) {
  const entries = [];
  const list = Array.isArray(messages) ? messages : [];
  list.forEach((message, index) => {
    if (!isPlainObject(message)) return;
    if (message.role === "user") {
      const sourceId = typeof message.id === "string" && message.id ? message.id : `user:${index}`;
      entries.push({
        index: entries.length,
        sourceId,
        message: { role: "user", content: normalizeUserContent(message.content) },
      });
      return;
    }
    if (message.role === "assistant") {
      const sourceId = typeof message.id === "string" && message.id ? message.id : `asst:${index}`;
      const content = [];
      for (const part of Array.isArray(message.content) ? message.content : []) {
        if (!isPlainObject(part)) continue;
        if (part.type === "text" && typeof part.text === "string") {
          content.push({ type: "text", text: part.text });
        } else if (part.type === "reasoning" || part.type === "thinking") {
          const text = typeof part.text === "string"
            ? part.text
            : typeof part.thinking === "string" ? part.thinking : "";
          content.push({ type: "thinking", thinking: text });
        } else if (part.type === "tool-call" || part.type === "toolCall") {
          content.push({
            type: "toolCall",
            id: typeof part.id === "string" ? part.id : part.toolCallId,
            name: typeof part.name === "string" ? part.name : part.toolName ?? "",
            arguments: part.input !== undefined ? part.input : part.arguments ?? {},
          });
        } else if (part.type === "image" || part.type === "file" || part.type === "media") {
          content.push({ ...part });
        }
      }
      entries.push({
        index: entries.length,
        sourceId,
        message: { role: "assistant", content, stopReason: "stop" },
      });
      return;
    }
    if (message.role === "tool") {
      const parts = Array.isArray(message.content) ? message.content : [];
      parts.forEach((part, partIndex) => {
        if (!isPlainObject(part) || part.type !== "tool-result") return;
        const toolCallId = typeof part.id === "string" && part.id
          ? part.id
          : `call_${index}_${partIndex}`;
        const sourceId = `tool:${toolCallId}`;
        const extracted = extractToolResultText(part.result);
        const content = [];
        if (extracted.text !== "" || extracted.nonTextParts.length === 0) {
          content.push({ type: "text", text: extracted.text });
        }
        for (const nonText of extracted.nonTextParts) {
          content.push(normalizeNonTextBlock(nonText));
        }
        const isError = part.result?.type === "error-text" || part.isError === true;
        entries.push({
          index: entries.length,
          sourceId,
          message: {
            role: "toolResult",
            toolCallId,
            toolName: typeof part.name === "string" ? part.name : "",
            content,
            isError,
          },
        });
      });
    }
  });
  return entries;
}

// ---------------------------------------------------------------------------
// 5. session.context 权威历史 -> OpenCode messages -> 统一投影
// ---------------------------------------------------------------------------

/** 返回最后一条已完成 compaction 在 history 中的下标；没有时返回 -1。 */
export function extractLastCompactionIndex(history) {
  const list = Array.isArray(history) ? history : Array.isArray(history?.data) ? history.data : [];
  let found = -1;
  for (let i = 0; i < list.length; i += 1) {
    const entry = list[i];
    if (entry && entry.type === "compaction" && entry.status === "completed") found = i;
  }
  return found;
}

function historyUserToMessage(entry) {
  const content = [];
  if (Array.isArray(entry.skills)) {
    for (const skill of entry.skills) {
      if (isPlainObject(skill) && typeof skill.text === "string") {
        content.push({ type: "text", text: skill.text });
      }
    }
  }
  if (typeof entry.text === "string" && entry.text !== "") {
    content.push({ type: "text", text: entry.text });
  }
  if (Array.isArray(entry.files)) {
    for (const file of entry.files) {
      if (isPlainObject(file)) content.push({ ...file });
      else if (file !== undefined && file !== null) content.push({ type: "file", value: file });
    }
  }
  // 与 OpenCode V2 Bh()/zn() 一致：无文本、无技能文本且无附件的空 user 条目不会进入上下文。
  if (content.length === 0) return null;
  return {
    ...(typeof entry.id === "string" && entry.id ? { id: entry.id } : {}),
    role: "user",
    content,
  };
}

// 将 history assistant 的 tool.state 转为 context tool-result.result 形状。
function toolStateToResult(state) {
  const contentParts = Array.isArray(state.content) ? state.content : [];
  const blocks = [];
  for (const item of contentParts) {
    if (typeof item === "string") {
      blocks.push({ type: "text", text: item });
    } else if (isPlainObject(item) && item.type === "text") {
      blocks.push({ type: "text", text: typeof item.text === "string" ? item.text : String(item.value ?? "") });
    } else if (isPlainObject(item)) {
      blocks.push({ ...item });
    } else if (item !== undefined && item !== null) {
      blocks.push({ type: "text", text: String(item) });
    }
  }
  const textBlocks = blocks.filter((block) => block.type === "text");
  const nonTextBlocks = blocks.filter((block) => block.type !== "text");
  const text = joinTextParts(textBlocks.map((block) => block.text));

  const hasError = state.status === "error" || (state.error !== undefined && state.error !== null && state.error !== false);
  if (hasError) {
    const errorText = typeof state.error === "string"
      ? state.error
      : state.error ? safeStringify(state.error) : "";
    const combined = [text, errorText].filter(Boolean).join("\n") || "Tool execution failed";
    return { type: "error-text", value: combined };
  }
  if (nonTextBlocks.length > 0) {
    return {
      type: "content",
      value: [...nonTextBlocks, ...(text ? [{ type: "text", text }] : [])],
    };
  }
  return { type: "text", value: text };
}

// 与 OpenCode V2 内部 PM()/ih() 一致：判断工具 part 是否已经开始运行或已完成。
function isExecutedToolPart(part) {
  if (!isPlainObject(part) || part.type !== "tool") return false;
  if (part.time?.ran !== undefined && part.time?.ran !== null) return true;
  return part.state?.status === "completed";
}

function isToolInputErrorPart(part) {
  if (!isPlainObject(part) || part.type !== "tool") return false;
  if (part.state?.status !== "error") return false;
  const errType = part.state?.error?.type;
  return typeof errType === "string" && errType.startsWith("tool.input");
}

function hasNonEmptyNative(value) {
  return isPlainObject(value) && Object.keys(value).length > 0;
}

function historyAssistantToMessages(entry) {
  const rawParts = Array.isArray(entry.content) ? entry.content.filter(isPlainObject) : [];
  const hasError = entry.error !== undefined && entry.error !== null;
  const isAborted = hasError && entry.error?.type === "aborted";

  // 与 OpenCode V2 内部 ih() 对齐：
  // 1) 非 aborted 报错（如 provider.internal 断连）时，只保留到最后一个已运行/已完成的工具调用（含该调用），
  //    若无任何已运行工具则整条截断为空数组并剔除。
  let bounded = rawParts;
  if (hasError && !isAborted) {
    let lastExecutedIdx = -1;
    for (let i = rawParts.length - 1; i >= 0; i -= 1) {
      const part = rawParts[i];
      if (part.type === "tool" && part.executed !== true && isExecutedToolPart(part)) {
        lastExecutedIdx = i;
        break;
      }
    }
    bounded = rawParts.slice(0, lastExecutedIdx + 1);
  }

  // 2) 报错条目中未实际运行（且非 tool.input*）的 tool part 会被宿主剔除。
  //    注意：无 error 但正在运行中的工具（如当前 live_compact_context fold）必须保留。
  const kept = hasError
    ? bounded.filter(
        (part) => part.type !== "tool" || isExecutedToolPart(part) || isToolInputErrorPart(part),
      )
    : bounded;

  const assistantContent = [];
  const toolResults = [];
  for (let i = 0; i < kept.length; i += 1) {
    const part = kept[i];
    if (part.type === "reasoning" || part.type === "thinking") {
      if (hasError) {
        const hasFollowUp = kept
          .slice(i + 1)
          .some(
            (next) =>
              next.type === "tool" ||
              (next.type === "text" && typeof next.text === "string" && next.text.trim() !== ""),
          );
        if (!hasFollowUp) continue;
      }
      const text =
        typeof part.text === "string"
          ? part.text
          : typeof part.thinking === "string"
            ? part.thinking
            : "";
      if (text === "" && !hasNonEmptyNative(part.native)) continue;
      assistantContent.push({ type: "reasoning", text });
    } else if (part.type === "text") {
      const text = typeof part.text === "string" ? part.text : "";
      if (hasError ? text.trim() === "" : text === "") continue;
      assistantContent.push({ type: "text", text });
    } else if (part.type === "tool") {
      const callId = part.id ?? part.toolCallId ?? part.callID;
      const name = part.name ?? part.toolName ?? "";
      const state = isPlainObject(part.state) ? part.state : {};
      assistantContent.push({
        type: "tool-call",
        id: callId,
        name,
        input: state.input !== undefined ? state.input : {},
      });
      // providerExecuted 工具结果内联在 assistant 内，不生成独立 role:"tool" 消息；
      // 尚未完成的工具调用（pending/running）还没有结果消息；
      // 尤其是 live_compact_context fold 在工具执行期间必须作为“单独调用”出现。
      const pendingTool = state.status === "pending" || state.status === "running";
      if (!pendingTool && part.executed !== true) {
        toolResults.push({
          type: "tool-result",
          id: callId,
          name,
          result: toolStateToResult(state),
        });
      }
    } else if (part.type === "image" || part.type === "file" || part.type === "media") {
      assistantContent.push({ ...part });
    }
  }

  // 与 OpenCode V2 ih() 一致：assistantContent 为空时不产生空壳 assistant 消息。
  const messages = [];
  if (assistantContent.length > 0) {
    messages.push({
      ...(typeof entry.id === "string" && entry.id ? { id: entry.id } : {}),
      role: "assistant",
      content: assistantContent,
    });
  }
  if (toolResults.length > 0) {
    messages.push({ role: "tool", content: toolResults });
  }
  return messages;
}

function historyTextUserToMessage(entry, text) {
  return {
    ...(typeof entry.id === "string" && entry.id ? { id: entry.id } : {}),
    role: "user",
    content: [{ type: "text", text }],
  };
}

function historyShellToMessage(entry) {
  if (entry.metadata?.background === true) return null;
  const command = typeof entry.command === "string" ? entry.command : "";
  const output = typeof entry.output?.output === "string" ? entry.output.output : "";
  const text = `The following shell command was executed by the user:\n\nCommand:\n${command}\n\nOutput:\n${output}`;
  return historyTextUserToMessage(entry, text);
}

// 与 OpenCode V2 内部 Bh() 渲染规则对齐：把历史中的非 assistant 用户侧条目
// （user / synthetic / skill / location-switched / 非后台 shell）统一转为 role:"user"。
function historyEntryToMessages(entry) {
  if (!isPlainObject(entry)) return [];
  if (entry.type === "user") {
    const message = historyUserToMessage(entry);
    return message ? [message] : [];
  }
  if (entry.type === "synthetic" || entry.type === "skill") {
    return [historyTextUserToMessage(entry, typeof entry.text === "string" ? entry.text : "")];
  }
  if (entry.type === "location-switched") {
    const directory = entry.location?.directory;
    if (typeof directory !== "string" || !directory) return [];
    return [historyTextUserToMessage(entry, `The working directory has been changed to ${directory}.`)];
  }
  if (entry.type === "shell") {
    const message = historyShellToMessage(entry);
    return message ? [message] : [];
  }
  if (entry.type === "assistant") return historyAssistantToMessages(entry);
  // idle / system / agent-switched / model-switched / compaction 等跳过
  return [];
}

/**
 * 从 `ctx.session.context({ sessionID })` 权威历史构建标准 `ProjectionEntry[]`。
 * 若存在已完成的 compaction：从最后一条之后开始；有 native.messages 则以它作为窗口起点，
 * 否则从该 compaction 的 summary 起。随后走与 context 完全相同的投影与转换路径，
 * 保证三处组 ID（sourceId / groupsOf）100% 一致。
 */
export function toPenroProjectionFromHistory(history, sessionState = {}, options = {}) {
  const { applyLocalCut = true } = options ?? {};
  const list = Array.isArray(history)
    ? history
    : Array.isArray(history?.data)
      ? history.data
      : [];

  const compactionIndex = extractLastCompactionIndex(list);
  const messages = [];
  let start = 0;

  if (compactionIndex >= 0) {
    const compaction = list[compactionIndex];
    const nativeMessages = compaction?.native?.messages;
    if (Array.isArray(nativeMessages) && nativeMessages.length > 0) {
      messages.push(...cloneValue(nativeMessages));
    } else {
      const summary = typeof compaction?.summary === "string" ? compaction.summary : "";
      messages.push({
        ...(typeof compaction?.id === "string" && compaction.id ? { id: compaction.id } : {}),
        role: "user",
        content: [{ type: "text", text: summary }],
      });
    }
    start = compactionIndex + 1;
  }

  for (let i = start; i < list.length; i += 1) {
    messages.push(...historyEntryToMessages(list[i]));
  }

  const projected = applySessionProjectionToMessages(messages, sessionState, { applyLocalCut });
  return toPenroProjectionFromMessages(projected.messages);
}
