# OpenCode Live Compact

面向 **OpenCode V2** 的零外部依赖纯 ESM 上下文压缩插件。将 **Live Compact（L1 入站归档 + L2 本地确定性小切）** 与 **Penro Loop v1.2.0（L3 缓存经济学阶段折叠 + Shadow 无损原文归档）** 融合为三层引擎：所有压缩只在请求期投影生效，**不破坏原始会话历史**，被压缩的工具输出与历史阶段均可通过工具按需精确召回。

> 本项目采用 [Apache License 2.0](LICENSE) 开源；上游衍生归属与第三方许可详见 [NOTICE](NOTICE) 与 [LICENSE-MIT](LICENSE-MIT)。

---

## 安装

### 方式一：通过 OpenCode V2 CLI 直接安装（推荐）

OpenCode V2 原生支持从 GitHub 仓库自动拉取、安装与更新插件，无需发布 npm 或本地构建：

```bash
opencode plugin add github:chenxi-Eumenides/opencode-live-compact
```

常用维护命令：

```bash
opencode plugin check      # 检查更新
opencode plugin update     # 更新已安装插件
opencode plugin remove github:chenxi-Eumenides/opencode-live-compact
```

### 方式二：在 `opencode.jsonc` 中声明

编辑 `~/.config/opencode/opencode.jsonc`，在 `"plugins"` 数组中加入：

```jsonc
{
  "plugins": [
    "github:chenxi-Eumenides/opencode-live-compact"
  ]
}
```

### 方式三：本地单文件打包安装（适合离线或二次开发）

```bash
git clone https://github.com/chenxi-Eumenides/opencode-live-compact.git
cd opencode-live-compact
# 方式 A：打包到仓库内 dist/opencode-live-compact.js（可自行复制到 ~/.config/opencode/plugins/）
npm run build:bundle
# 方式 B：一步打包并安装为独立单文件插件
bun build ./src/index.js --target=bun --format=esm --outfile ~/.config/opencode/plugins/opencode-live-compact.js
```

两种方式产物均为独立单文件：`npm run build:bundle` 输出到仓库内 `dist/opencode-live-compact.js`，可直接复制到 `~/.config/opencode/plugins/opencode-live-compact.js`；直接执行 `bun build ... --outfile ~/.config/opencode/plugins/opencode-live-compact.js` 则省去复制步骤。安装后不依赖开发目录中的多文件运行。

安装完成后，在 OpenCode 会话中运行 `/live-compact status` 确认生效。

> [!IMPORTANT]
> 如果你此前启用了其他上下文改写类插件（如 `@tarquinen/opencode-dcp`），建议在 `opencode.jsonc` 中停用后再启用本插件，避免多个插件同时改写 `session.context` 消息流造成冲突。

---

## 工作原理

插件不自行额外调用大模型，也不修改 OpenCode 持久化数据库中的原始消息；所有缩略与折叠都在发给模型前的请求视图上完成，OpenCode 原生上下文压缩继续作为兜底。

| 层级 | 机制 | 触发点 | 原文保障 |
| --- | --- | --- | --- |
| **L1 入站归档** | 超过动态阈值的工具输出（JSON / NDJSON / 长日志）先落盘本地 Shadow 归档，再替换为结构化预览与 `[shadow:ingress:<id>]` 指针 | `tool.hook("execute.after")` | 落盘失败即保持原文（fail-closed） |
| **L2 本地确定性小切** | 回合空闲时挑出较早轮次中偏大的已完成工具结果，不调用模型，在后续请求期投影为 `spine-checkpoint` 精简卡片 | `session.hook("experimental.idle")` + `session.hook("context")` | 原文落盘 `cut:<id>`，随时召回 |
| **L3 阶段折叠（Penro Loop）** | 结合上下文占用、KV 缓存命中与单价比例核算收益；仅在折叠净收益为正时于请求末尾附带一次性 `<live_compact_notice>`（采用低熵短句柄 `r<n>`/`x<n>`），邀请模型通过 `live_compact_context(action="fold")` 将已完成阶段折叠为带 `<penro_directory>` 的摘要 | `session.hook("context")` + `live_compact_context` | 折叠前原文落盘 `fold:<id>`，支持目录检索与分页召回 |

### 缓存与安全护栏

- **Prompt Cache 经济学决策**：L3 折叠先权衡重写前缀带来的缓存失效成本与后续轮次节省，而非盲目频繁改写。
- **签名推理护栏（`appendOnlyReasoningGuard`）**：自动识别 `redacted_thinking`、`thoughtSignature`、`encryptedContent` 等加密签名推理块并暂停历史改写，避免破坏带签名的推理链；同时不误判明文 `reasoning_content`。
- **低熵短句柄通知**：`<live_compact_notice>` 向模型暴露顺序短编号（如 `r2..r15`、`x3..x5`），既减少抄错与 token 开销，也避免高熵长消息 ID 被脱敏/DLP 网关误判为密钥。
- **防误触退避**：模型在未收到 `<live_compact_notice>` 或混杂其他工具调用时调用 `fold`，会被明确拒绝并累计退避计数。
- **子代理隔离**：默认 `allowSubAgents: false`，自动跳过子代理（subagent）会话的改写，但保留显式 `read`/`find` 召回已有归档的能力。
- **跨进程与多工作区持久化**：每个会话的切点、折叠、估计器快照与临时命令覆写均原子写入状态目录（`0o700`/`0o600`），重启后自动恢复；多工作区共享进程内状态池并按归属去重，避免重复记账。

---

## 模式选择与三档预设

### 运行模式

通过配置开关可自由组合三层能力（全局或按模型单独设定）：

| 模式 | 配置要点 | 行为 |
| --- | --- | --- |
| **三层融合（默认）** | 无需额外配置 | 同时启用 L1 入站归档 + L2 本地小切 + L3 阶段折叠 |
| **Pure Penro Loop** | `"localCut": false` | 仅启用 L1 入站归档与 L3 阶段折叠，停用 L2 本地小切（常用于强推理或大窗口模型） |
| **仅本地小切** | `"ingressOffload": false, "stageFold": false` | 仅做零模型消耗的 L2 本地卡片裁剪与原文归档 |

### Penro Loop v1.2.0 三档预设对照

| 维度 | `latest`（默认，`vnext` 别名） | `paper-v1`（论文基线） | `experimental`（实验特性） |
| --- | --- | --- | --- |
| 归档与重读识别 | 识别真实读/搜索操作，过滤报错调用与非读命令 | 论文版路径匹配策略 | 同 `latest` |
| 摘要折叠估算 | 纯摘要与混合折叠独立预测比率（计入目录开销） | 单一有界保留比率 | 同 `latest` |
| 宽泛检索（`find`） | 返回前 20 条匹配并提示收窄范围 | 超过 20 条匹配时报错提示收窄 | 同 `latest` |
| 活跃工作迟滞与保守度 | 可配置 `activeWorkHysteresis` 与 `foldConservatism` | 严格固定基线参数 | 同 `latest` |
| 摘要事实修正 | 原位替换 | 原位替换 | 额外支持 `correction: true` 与 `override: true` |

---

## 配置与按模型覆盖

插件跟随 OpenCode 运行时配置与目录约定，**不定义也不依赖任何自定义插件环境变量**，且**无需创建配置文件即可按内置默认值运行**。

配置来源按优先级（低 → 高）自动合并：
1. **内置默认值**
2. **用户级配置文件**：`<OpenCode 配置目录>/live-compact.jsonc`（配置目录依次取 `ctx.paths.config` / `ctx.config.dir` / `ctx.app.paths.config` → `OPENCODE_CONFIG_DIR` → 插件所在 `plugins/` 上级目录 → `$XDG_CONFIG_HOME/opencode` → `~/.config/opencode`），修改后通过 `mtimeMs` 自动热重载，下一轮请求立即生效
3. **工作区项目级配置**：`<ctx.location.directory>/.opencode/live-compact.jsonc`（同样支持热重载）
4. **OpenCode 插件运行时选项（`ctx.options`）**：在 `opencode.jsonc` 的 `"plugins"` 数组中通过 `{ "package": "<包名或本地插件目录>", "options": { ... } }` 直接传入（`models` 会与配置文件按规则键合并，亦支持 `options.configPath` 指定自定义配置文件）

状态与 Shadow 归档目录（`stateDir`）默认跟随 OpenCode 状态目录：`<OpenCode 状态目录>/live-compact`。状态目录依次取 `ctx.paths.state` / `ctx.app.paths.state` → `ctx.paths.data` / `ctx.app.paths.data` 下的 `storage` → `$XDG_STATE_HOME/opencode` → `~/.local/state/opencode`，再拼接 `live-compact` 子目录；可在配置或 `ctx.options.stateDir` 中覆盖。

### 快速配置示例

完整带注释配置见 [config.example.jsonc](config.example.jsonc)。常用片段：

```jsonc
{
  "enabled": true,
  "ingressOffload": true,   // L1 入站归档
  "localCut": true,         // L2 本地小切
  "stageFold": true,        // L3 Penro 阶段折叠
  "preset": "latest",       // "latest" | "paper-v1" | "experimental"
  "foldConservatism": "auto",

  // 按模型覆盖优先级（低 → 高）：
  // 全局 < 通配符(非 * 字符越多越优先) < bareModelID < modelID < provider/modelID < provider/modelID#variant < /live-compact 会话命令
  "models": {
    // 示例：强推理模型单独关闭 L2 小切，走 Pure Penro Loop 模式
    "claude-opus-4": {
      "localCut": false,
      "foldConservatism": "standard"
    },
    // 示例：按 provider 通配关闭某路由的压缩
    "some-provider/*": {
      "enabled": false
    },
    // 示例：针对具体模型 + variant 精细调整
    "gateway/opencode-go/deepseek-v4.1-flash#high": {
      "localCut": true,
      "foldConservatism": "light",
      "ingressExcludedTools": {
        "append": ["my_custom_tool"]
      }
    }
  }
}
```

---

## 工具与斜杠命令

### 模型工具：`live_compact_context`

插件向模型直接注册 `live_compact_context` 工具用于原文召回与阶段折叠。工具 schema 明确暴露 4 个 `action`：`read`、`find`、`fold`、`status`：

| `action` | 作用 | 示例参数 |
| --- | --- | --- |
| `read` | 按存档标识分页读取原文，支持 `ingress:<id>`、`cut:<id>`、`fold:<id>`、`fold:<id>:catalog`、`fold:index`（列出全部折叠归档索引）、`#L1-L120` 行号范围；可直接粘贴 `[shadow:...]` 包装形式，并支持 `offset` / `limit` / `charOffset` 分页 | `{"action":"read","target":"cut:call_123","offset":1,"limit":120}` |
| `find` | 在指定归档、全部归档或已完成消息分组中按字面关键词检索 | `{"action":"find","query":"TypeError","target":"ingress:call_123"}` |
| `fold` | 仅在当前轮收到 `<live_compact_notice>` 后作为唯一工具调用，提交已完成阶段摘要；普通折叠省略 `correction` / `override`（显式传入 `false` 等价于省略） | `{"action":"fold","changes":[{"start_id":"r2","end_id":"r15","text":"..."}]}` |
| `status` | 查看当前会话的模型命中规则、三层生效开关与统计信息 | `{"action":"status"}` |

> 执行层内部保留 `replace` 作为 `fold` 的向后兼容别名，但未在工具 schema 中暴露，模型不应使用。

### 用户命令：`/live-compact`

| 命令 | 说明 |
| --- | --- |
| `/live-compact status` | 查看当前会话状态、命中模型规则、L1/L2/L3 统计与估算节省 |
| `/live-compact local-cut <on\|off\|default>` | 当前会话临时开启、关闭或恢复 L2 本地小切 |
| `/live-compact ingress <on\|off\|default>` | 当前会话临时开启、关闭或恢复 L1 入站归档 |
| `/live-compact fold <on\|off\|default>` | 当前会话临时开启、关闭或恢复 L3 阶段折叠 |
| `/live-compact preset <latest\|vnext\|paper-v1\|experimental>` | 切换 Penro Loop 策略预设（会重置旧的折叠授权与策略估计） |
| `/live-compact freeze` / `unfreeze` | 冻结或解除冻结（冻结期间停止新增裁剪与折叠，已有归档仍可召回） |
| `/live-compact disable` / `enable` | 关闭或重新启用当前会话的全部压缩 |
| `/live-compact reset` | 清除当前会话的临时覆写（`sessionOverrides`），恢复配置文件默认设置；不会删除已落盘的切点与折叠记录 |
| `/live-compact help` | 显示命令用法 |

---

## 开发与测试

要求 Node.js `>= 22.18.0`，零第三方运行时依赖：

```bash
# 运行离线单元测试（无需网络，零模型消耗）
npm test

# 打包为单文件 ESM（需 Bun），输出 dist/opencode-live-compact.js，可复制到 ~/.config/opencode/plugins/ 使用
npm run build:bundle
```

---

## 致谢与姐妹项目

- **Penro Loop v1.2.0**：由 Xiangjin Xie（向近，[muzhi-xie/penro-loop](https://github.com/muzhi-xie/penro-loop)）提出，论文 *Penro Loop: The Endless Ascent Inside a Finite Context Window*（arXiv:2612.27532），采用 Apache-2.0 许可。
- **姐妹项目**：本 OpenCode V2 移植衍生自 [pi-live-compact](https://github.com/MerkyorLynn/pi-live-compact)（0.3.5）与 [dsh-live-compact](https://github.com/MerkyorLynn/dsh-live-compact)（1.3.5）。

## 许可证

- 本项目整体采用 [Apache License 2.0](LICENSE) 发布。
- 衍生自 Pi Live Compact / DSH Live Compact 的部分保留原 [MIT License](LICENSE-MIT) 版权声明，Penro Loop 衍生归属与改动说明详见 [NOTICE](NOTICE)。
