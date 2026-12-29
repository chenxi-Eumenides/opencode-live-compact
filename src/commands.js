// OpenCode V2 `/live-compact` 命令模块（零依赖纯 ESM）。
// parseLiveCompactCommand 为纯函数，方便单元测试；createLiveCompactCommand 返回 OpenCode V2
// CommandDefinition（name: "live-compact"）。

const VALID_PRESETS = new Set(["latest", "vnext", "paper-v1", "experimental"]);
const TRI_STATE_VALUES = new Set(["on", "off", "default"]);

const NO_ARG_COMMANDS = new Set([
  "status",
  "freeze",
  "unfreeze",
  "disable",
  "enable",
  "reset",
  "help",
]);

const HELP_TEXT = [
  "## `/live-compact` 命令帮助",
  "",
  "查看与调整当前会话的 Live Compact 配置（会话级覆写优先于配置文件默认值）：",
  "",
  "- `/live-compact` 或 `/live-compact status`：查看当前会话状态、模型、命中规则、L1/L2/L3 与统计",
  "- `/live-compact preset <latest|vnext|paper-v1|experimental>`：切换当前会话 preset",
  "- `/live-compact local-cut <on|off|default>`：临时开启/关闭/恢复默认 L2 本地小切",
  "- `/live-compact ingress <on|off|default>`：临时开启/关闭/恢复默认 L1 入站归档",
  "- `/live-compact fold <on|off|default>`：临时开启/关闭/恢复默认 L3 阶段折叠",
  "- `/live-compact freeze` / `unfreeze`：冻结/解冻当前会话新增压缩（保留已有归档与召回）",
  "- `/live-compact disable` / `enable`：停用/启用当前会话的 Live Compact 插件",
  "- `/live-compact reset`：清除会话级覆写，恢复配置文件默认",
  "- `/live-compact help`：显示本帮助",
  "",
  "说明：`default` 表示删除该项会话覆写，回到配置文件/按模型规则解析的值。",
].join("\n");

// ---------------------------------------------------------------------------
// 解析
// ---------------------------------------------------------------------------

/**
 * 解析 `/live-compact` 命令文本（纯函数）。
 * 接受 `"/live-compact preset latest"`、`"preset latest"`、`""` 等形态；
 * 返回 `{ ok, command, args, value?, error?, raw }`。
 */
export function parseLiveCompactCommand(rawText) {
  const raw = typeof rawText === "string" ? rawText : "";
  let text = raw.trim();

  // 去掉可能的命令前缀（/live-compact 或 live-compact）
  if (text.startsWith("/")) {
    const match = /^\/live-compact(?:\s+|$)/i.exec(text);
    if (match) text = text.slice(match[0].length).trim();
  } else if (/^live-compact(?:\s+|$)/i.test(text)) {
    text = text.replace(/^live-compact(?:\s+|$)/i, "").trim();
  }

  if (!text) {
    return { ok: true, command: "status", args: [], value: undefined, raw };
  }

  const tokens = text.split(/\s+/);
  const command = tokens[0].toLowerCase().replace(/^\/+/, "");
  const args = tokens.slice(1);

  if (NO_ARG_COMMANDS.has(command)) {
    if (args.length > 0) {
      return {
        ok: false,
        command,
        args,
        error: `子命令 \`${command}\` 不接受参数：${args.join(" ")}`,
        raw,
      };
    }
    return { ok: true, command, args, value: undefined, raw };
  }

  if (command === "preset") {
    const value = (args[0] ?? "").toLowerCase();
    if (args.length !== 1 || !VALID_PRESETS.has(value)) {
      return {
        ok: false,
        command,
        args,
        error: `用法：/live-compact preset <latest|vnext|paper-v1|experimental>（收到：${args.join(" ") || "空"}）`,
        raw,
      };
    }
    return { ok: true, command, args, value, raw };
  }

  if (command === "local-cut" || command === "ingress" || command === "fold") {
    const value = (args[0] ?? "").toLowerCase();
    if (args.length !== 1 || !TRI_STATE_VALUES.has(value)) {
      return {
        ok: false,
        command,
        args,
        error: `用法：/live-compact ${command} <on|off|default>（收到：${args.join(" ") || "空"}）`,
        raw,
      };
    }
    return { ok: true, command, args, value, raw };
  }

  return {
    ok: false,
    command: command || "unknown",
    args,
    error: `未知子命令：${command || "(空)"}。输入 /live-compact help 查看帮助。`,
    raw,
  };
}

// ---------------------------------------------------------------------------
// handlers 解析（容忍适配器使用常见别名）
// ---------------------------------------------------------------------------

function resolveHandler(handlers, names) {
  if (!handlers || typeof handlers !== "object") return undefined;
  for (const name of names) {
    if (typeof handlers[name] === "function") return handlers[name].bind(handlers);
  }
  return undefined;
}

function extractOverrides(session) {
  if (!session || typeof session !== "object") return {};
  if (session.overrides && typeof session.overrides === "object") return { ...session.overrides };
  if (session.sessionOverrides && typeof session.sessionOverrides === "object") {
    return { ...session.sessionOverrides };
  }
  if (session.session?.overrides && typeof session.session.overrides === "object") {
    return { ...session.session.overrides };
  }
  return {};
}

async function readSession(handlers, sessionID) {
  const getter = resolveHandler(handlers, ["getSession"]);
  if (!getter) return { overrides: {}, session: undefined };
  const session = await getter(sessionID);
  return { overrides: extractOverrides(session), session };
}

async function writeOverrides(handlers, sessionID, overrides) {
  const setter = resolveHandler(handlers, ["setSessionOverrides"]);
  if (!setter) {
    throw new Error("live-compact 命令缺少可用的会话覆写写入处理器（setSessionOverrides）");
  }
  await setter(sessionID, overrides);
}

// ---------------------------------------------------------------------------
// 状态渲染
// ---------------------------------------------------------------------------

function boolLabel(value) {
  if (value === true) return "开启";
  if (value === false) return "关闭";
  return "默认";
}

function renderStatusMarkdown(sessionID, report) {
  if (typeof report === "string") return report;
  const info = report && typeof report === "object" ? report : {};
  if (typeof info.markdown === "string") return info.markdown;
  if (info.ok === false && info.error) return `❌ 读取状态失败：${info.error}`;

  const effective = info.effective ?? info.effectiveConfig ?? info.config ?? {};
  const overrides = info.overrides ?? info.sessionOverrides ?? {};
  const state = info.state ?? {};
  const settings = info.controller?.settings ?? info.settings ?? info.policy ?? {};
  const stats = info.stats ?? state.stats ?? {};

  const knownShape = Boolean(
    info.effectiveConfig ||
      info.effective ||
      info.config ||
      info.layers ||
      info.controller ||
      info.preset !== undefined ||
      info.state ||
      info.overrides,
  );
  if (!knownShape && Object.keys(info).length > 0) {
    return "```json\n" + JSON.stringify(info, null, 2) + "\n```";
  }

  const model = info.model ?? info.modelKey ?? info.sessionModel ?? info.session?.model ?? null;
  const modelLabel = (() => {
    if (typeof model === "string") return model.trim() || "未知";
    if (model && typeof model === "object") {
      const base = [model.providerID, model.id ?? model.modelID].filter(Boolean).join("/");
      const variant = typeof model.variant === "string" && model.variant ? `#${model.variant}` : "";
      if (base) return `${base}${variant}`;
      return variant || "未知";
    }
    return "未知";
  })();

  const matched = info.matchedPatterns ?? info.matchedRules ?? effective.matchedPatterns ?? [];
  const matchedLabel = Array.isArray(matched) && matched.length > 0
    ? matched.join(", ")
    : typeof matched === "string" && matched
      ? matched
      : "无";

  const preset = info.preset ?? effective.preset ?? settings.preset ?? "未知";
  const lambda = info.lambda ?? settings.lambda ?? "未知";
  const layers = info.layers && typeof info.layers === "object" ? info.layers : null;

  const l1 = layers?.l1Ingress?.enabled ?? effective.ingressOffload;
  const l2 = layers?.l2LocalCut?.enabled ?? effective.localCut;
  const l3 = layers?.l3StageFold?.enabled ?? effective.stageFold;

  const cutsCount = layers?.l2LocalCut?.cuts ??
    (state.cuts && typeof state.cuts === "object" ? Object.keys(state.cuts).length : stats.cuts ?? 0);
  const foldsCount = layers?.l3StageFold?.folds ??
    (Array.isArray(state.folds) ? state.folds.length : stats.folds ?? 0);
  const receiptsCount = layers?.l3StageFold?.receipts ??
    (state.receipts && typeof state.receipts === "object" ? Object.keys(state.receipts).length : stats.receipts ?? 0);

  const frozen = info.frozen === true || effective.frozen === true || overrides.frozen === true;
  const disabled = info.enabled === false || effective.enabled === false || overrides.enabled === false;

  const lines = [
    `## Live Compact 状态 (${sessionID ?? "未知会话"})`,
    `- 插件状态：${disabled ? "已停用" : "启用"}${frozen ? "；已冻结新增压缩" : ""}`,
    `- 模型：${modelLabel}`,
    `- 命中规则：${matchedLabel}`,
    `- preset：${preset}`,
    `- λ：${lambda}`,
    `- L1 入站归档：${boolLabel(l1)}`,
    `- L2 本地小切：${boolLabel(l2)}（已记录 cut：${cutsCount}）`,
    `- L3 阶段折叠：${boolLabel(l3)}（已折叠：${foldsCount}，回执：${receiptsCount}）`,
  ];

  if (info.blocked) {
    const blocked = typeof info.blocked === "string" ? info.blocked : info.blocked.message ?? JSON.stringify(info.blocked);
    lines.push(`- 阻塞原因：${blocked}`);
  }
  if (info.rule) {
    lines.push(`- 规则详情：\`${typeof info.rule === "string" ? info.rule : JSON.stringify(info.rule)}\``);
  }
  if (Object.keys(overrides).length > 0) {
    lines.push(`- 会话覆写：\`${JSON.stringify(overrides)}\``);
  }
  if (Array.isArray(info.configSources) && info.configSources.length > 0) {
    const sources = info.configSources
      .map((source) =>
        typeof source === "string"
          ? source
          : source && typeof source === "object" && source.type
            ? [source.type, source.path].filter(Boolean).join(": ")
            : JSON.stringify(source),
      )
      .join(", ");
    lines.push(`- 配置来源：${sources}`);
  }

  const cacheRate = info.cacheHitRate ?? info.cacheHit ?? stats.cacheHitRate ?? stats.cacheHit;
  if (cacheRate !== undefined) {
    lines.push(`- 缓存命中率：${typeof cacheRate === "number" ? `${(cacheRate * 100).toFixed(1)}%` : cacheRate}`);
  }

  const shadowArchives = info.shadowArchives ?? info.shadow?.archives ?? info.shadowCount;
  if (shadowArchives !== undefined) {
    lines.push(
      `- Shadow 归档数：${typeof shadowArchives === "object" ? JSON.stringify(shadowArchives) : shadowArchives}`,
    );
  }

  const statEntries = Object.entries(stats);
  if (statEntries.length > 0) {
    const flat = statEntries.filter(([, value]) => value === null || typeof value !== "object");
    if (flat.length > 0) {
      lines.push(`- 统计：${flat.map(([key, value]) => `${key}=${value}`).join(", ")}`);
    }
    const nested = Object.fromEntries(statEntries.filter(([, value]) => value !== null && typeof value === "object"));
    if (Object.keys(nested).length > 0) {
      lines.push(`- 详细统计：\`${JSON.stringify(nested)}\``);
    }
  } else {
    lines.push("- 统计：暂无");
  }

  return lines.join("\n");
}

// ---------------------------------------------------------------------------
// 命令定义
// ---------------------------------------------------------------------------

function promptTextOf(prompt) {
  if (typeof prompt === "string") return prompt;
  if (prompt && typeof prompt === "object" && typeof prompt.text === "string") return prompt.text;
  return "";
}

// 去掉对象中的某个键（用于 default / reset 语义），返回新对象。
function withoutKey(overrides, key) {
  const next = { ...overrides };
  delete next[key];
  return next;
}

const TRI_STATE_KEYS = new Map([
  ["local-cut", "localCut"],
  ["ingress", "ingressOffload"],
  ["fold", "stageFold"],
]);

/**
 * 创建 OpenCode V2 `/live-compact` CommandDefinition。
 *
 * handlers 约定（均支持 sync 或 async）：
 *  - sendFeedback(sessionID, markdownText)：必需，输出命令反馈
 *  - getSession(sessionID)：返回 `{ overrides?, effective?, matchedPatterns?, model?, state?, controller?, stats? }`
 *  - setSessionOverrides(sessionID, overrides)：整体替换会话覆写对象
 *  - clearOverrides(sessionID)：清除会话覆写（可选；缺省时写空对象）
 *  - getStatusReport(sessionID)：返回状态报告（可选；缺省时用 getSession 结果渲染）
 */
export function createLiveCompactCommand(handlers = {}) {
  return {
    name: "live-compact",
    description: "查看与调整 OpenCode Live Compact 的当前会话配置（/live-compact help）",
    async execute(invocation) {
      const sessionID = invocation?.sessionID;
      if (typeof sessionID !== "string" || sessionID.trim() === "") {
        throw new Error("缺少有效的 sessionID，无法执行 /live-compact 命令。");
      }
      const rawText = promptTextOf(invocation?.prompt);
      const parsed = parseLiveCompactCommand(rawText);

      const sendFeedback = async (markdown) => {
        if (typeof handlers?.sendFeedback !== "function") {
          throw new Error("live-compact 命令缺少 sendFeedback 处理器");
        }
        await handlers.sendFeedback(sessionID, markdown);
      };

      if (!parsed.ok) {
        await sendFeedback(`❌ ${parsed.error}`);
        return;
      }

      try {
        if (parsed.command === "help") {
          await sendFeedback(HELP_TEXT);
          return;
        }

        if (parsed.command === "status") {
          const statusHandler = resolveHandler(handlers, ["getStatusReport"]);
          let report;
          if (statusHandler) {
            report = await statusHandler(sessionID);
          } else {
            const { overrides, session } = await readSession(handlers, sessionID);
            report = session && typeof session === "object"
              ? { ...session, overrides }
              : { overrides };
          }
          await sendFeedback(renderStatusMarkdown(sessionID, report));
          return;
        }

        if (parsed.command === "reset") {
          const clear = resolveHandler(handlers, ["clearOverrides"]);
          if (clear) await clear(sessionID);
          else await writeOverrides(handlers, sessionID, {});
          await sendFeedback("✅ 已清除当前会话的所有覆写，恢复配置文件默认值。");
          return;
        }

        const { overrides } = await readSession(handlers, sessionID);

        if (parsed.command === "preset") {
          const next = { ...overrides, preset: parsed.value };
          await writeOverrides(handlers, sessionID, next);
          await sendFeedback(
            `✅ 当前会话 preset 已设置为 \`${parsed.value}\`（有效配置中 vnext 等价于 latest；下一条消息生效）。`,
          );
          return;
        }

        if (TRI_STATE_KEYS.has(parsed.command)) {
          const key = TRI_STATE_KEYS.get(parsed.command);
          const value = parsed.value;
          const next = value === "default"
            ? withoutKey(overrides, key)
            : { ...overrides, [key]: value === "on" };
          await writeOverrides(handlers, sessionID, next);
          const label = value === "on" ? "开启" : value === "off" ? "关闭" : "恢复默认";
          await sendFeedback(`✅ 当前会话 \`${key}\` 已${label}（下一条消息生效）。`);
          return;
        }

        if (parsed.command === "freeze") {
          const next = { ...overrides, frozen: true };
          await writeOverrides(handlers, sessionID, next);
          await sendFeedback("🧊 已冻结当前会话的新增压缩；已有归档与召回仍然保留可用。");
          return;
        }

        if (parsed.command === "unfreeze") {
          const next = withoutKey(overrides, "frozen");
          await writeOverrides(handlers, sessionID, next);
          await sendFeedback("🔥 已解冻当前会话，新增压缩恢复可用。");
          return;
        }

        if (parsed.command === "disable") {
          const next = { ...overrides, enabled: false };
          await writeOverrides(handlers, sessionID, next);
          await sendFeedback("⏸️ 已停用当前会话的 Live Compact 插件行为（可用 `/live-compact enable` 恢复）。");
          return;
        }

        if (parsed.command === "enable") {
          const next = { ...overrides, enabled: true };
          await writeOverrides(handlers, sessionID, next);
          await sendFeedback("▶️ 已启用当前会话的 Live Compact 插件行为。");
          return;
        }

        await sendFeedback(HELP_TEXT);
      } catch (error) {
        const message = error?.message ?? String(error);
        try {
          await sendFeedback(`❌ \`/live-compact ${parsed.command}\` 执行失败：${message}`);
        } catch {
          // 反馈本身失败时保留原始错误继续抛出，避免静默吞错
        }
        throw error;
      }
    },
  };
}
