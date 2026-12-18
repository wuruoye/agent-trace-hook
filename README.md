# agent-trace-hook

> **说明**：本插件源码已迁入 [TokenBar](https://github.com/wuruoye/TokenBar) 仓库的 `Plugins/agent-trace-hook/` 作为唯一真源，并由 TokenBar（macOS / Windows）内置分发与设置页托管。本仓库保留作归档/镜像参考。

零外部依赖的跨平台 Coding Agent 生命周期 Hook 插件，在对话流内以**零上下文 Token 占用**的方式实时展示每轮模型切换、缓存命中率、首字延迟（TTFT）、生成速度（TPS）、TokenBar 等效费用与周额度占比。

支持平台：**Antigravity**（App / IDE）、**Codex**（App / CLI）、**Claude Code**（CLI / Desktop / IDE）、**Gemini CLI**、**Cursor**（macOS / Windows / Linux）。

## 展示效果

回合结束汇总（1～2 个模型严格单行，3 个及以上模型含子代理/Swarm 自动分第 2 行）：

```text
📊 #19 输出 Neon(H) · 共$0.56/周0.42‰ ｜ Carbon(H) 1步 首10s 75t/s 缓96.7% $0.22/0.28‰ ｜ Neon(H) 3步 首7.6s 111t/s 缓98.9% $0.34/0.14‰
```

中途模型切换提示：

```text
⚡ #19 切换 Carbon(H) → Neon(H) ｜ 上阶段 1步 · 缓96.7% · $0.22/周0.28‰
```

- **单模型回合**：合并展示输出模型、总费用、周额度、步数、首字、TPS 与缓存命中率，不重复打印费用。
- **子代理与 Swarm**：普通子代理（`invoke_subagent` / `run_workflow` / Codex 子线程 / Claude `isSidechain`）标为 `[子]`，Antigravity 原生 `/swarm` 成员标为 `[swarm]`。
- **插话与异步唤醒**：中途引导插话合并为 `#3~#4(插话)`，后台子代理或 Swarm 异步唤醒主会话标为 `#19+`（增量水位线游标，不重算也不漏算）。
- **零模型干扰**：Antigravity 默认使用 `systemMessage: ""` + `metadata.user_markdown`（`text-muted-foreground` 同款灰色行样式，无 `Error` 前缀、无代码框、对模型 0 Token 不可见），Codex / Claude Code / Gemini CLI / Cursor 使用各自官方的 `{ systemMessage }` 用户侧提示字段（不写入模型上下文、不阻断工具、不触发自动续跑）。

## 支持矩阵

| Agent 平台 | Hook 事件 | 输出通道 | 特性 |
| --- | --- | --- | --- |
| **Antigravity** | `PreInvocation`、`PostInvocation` | `systemMessage.metadata.user_markdown`（默认 `text-muted-foreground` 灰色行，无 `Error` 前缀） | SQLite `StepMetadata` 精准首字/TPS、`swarm/members.json` + `conversation_summaries.db` 递归子代理、`#N+` 异步唤醒游标 |
| **Codex** | `PreModelRequest`、`PostModelRequest`、`PreToolUse`、`Stop` | `{ systemMessage }` | WAL 状态库按 `(thread, turn, request, attempt)` 去重、rollout JSONL 首字与插话计数、子线程 `[子]` 归属 |
| **Claude Code** | `PreToolUse`、`SubagentStop`、`Stop` | `{ systemMessage }` | 兼容 `usage.iterations`、`ephemeral_5m` / `ephemeral_1h` 缓存写入计价、流式 `msg_id` 去重、`isSidechain` 与 `subagents/` 聚合 |
| **Gemini CLI** | `BeforeModel`、`AfterModel`、`AfterAgent` | `{ systemMessage }` | `usageMetadata`（含 thinking tokens）采样与回合汇总 |
| **Cursor** | `beforeSubmitPrompt`、`preToolUse`、`stop` | `{ systemMessage }`（绝不发 `followup_message`） | 轻量会话采样与模型切换提示 |

## 环境要求

- Node.js `>= 22.13.0`（使用内置 `node:sqlite`，零 `npm install` 依赖）

## 安装

### 方式一：一键 CLI 安装（推荐，跨平台无损合并现有配置）

```bash
git clone https://github.com/wuruoye/agent-trace-hook.git
cd agent-trace-hook

# 自动检测本机已安装的 Agent 并安装
node ./bin/cli.mjs install

# 或指定安装的 Agent 列表
node ./bin/cli.mjs install --agents antigravity,codex,claude
node ./bin/cli.mjs install --all

# 检查运行环境、TokenBar 价格表与各端安装状态
node ./bin/cli.mjs doctor

# 卸载（仅移除本插件条目，保留其他 Hook）
node ./bin/cli.mjs uninstall --all
```

### 方式二：各平台原生插件源安装

仓库根目录同时提供多端原生清单：

- **Antigravity**：`plugin.json` + `hooks.json`（软链至 `~/.gemini/config/plugins/agent-trace-hook` 即生效）
- **Claude Code**：`.claude-plugin/marketplace.json` + `.claude-plugin/plugin.json` + `hooks/claude.json`
- **Codex**：`.agents/plugins/marketplace.json` + `.codex-plugin/plugin.json` + `hooks/codex.json`

## 计费与周额度口径

- **价格源**：自动只读加载本机 [TokenBar](https://github.com/wuruoye/TokenBar) 的 `openrouter-pricing.json`（macOS / Windows / Linux 自动探测，或通过 `AGENT_TRACE_TOKENBAR_PRICING` 指定路径），未安装 TokenBar 时自动使用同步内置价表（涵盖 Gemini 4 / OpenAI GPT-6 & GPT-5 / Claude 5.5 & 4.x，含长上下文阶梯与 Anthropic `5m`/`1h` 缓存写入单价）。
- **周额度占比（自适应 `‰` / `%`）**：单轮占比 `< 1%` 显示千分比（如 `0.42‰`、`4.2‰`），`>= 1%` 自动切换百分比（如 `1.25%`、`12.0%`）。
- **Antigravity 按账号自动校准**：按本机 `credential-user-scope` 区分账号，通过本机 `RetrieveUserQuotaSummary`（及 TokenBar 本地额度记录）反推当前账号满周额度，自动吸附标准档位：`1x`（Pro，`Neon = 120` / `Carbon = 40`）、`5x`（Ultra 5x，`Neon = 600` / `Carbon = 200`，冷启动默认）、`20x`（Ultra 20x，`Neon = 2400` / `Carbon = 800`）。切号或升降配自动切换，也可在本地状态目录的 `config.json` 中显式覆盖：

```json
{
  "style": "muted",
  "antigravityTier": "5x",
  "accountTiers": {
    "<credential-user-scope>": "5x"
  },
  "weeklyQuotaUsd": {
    "neon": 600,
    "carbon": 200,
    "astra": 1000
  }
}
```

- `style`（仅 Antigravity 生效）：默认 `"muted"`（与系统步骤行同色号的 `--muted-foreground` 灰色纯文本行，无 `Error` 前缀、无代码框），可选 `"plain"`（正文色纯文本）、`"muted_quote"`、`"code_quote"`、`"code"`、`"note"`、`"error"`，亦可用环境变量 `AGENT_TRACE_STYLE` 临时覆盖。
- 环境变量 `AGENT_TRACE_AGY_TIER`（如 `1x` / `5x` / `20x`）可临时强制指定 Antigravity 档位；`AGENT_TRACE_WEEKLY_USD` / `CODEX_TRACE_WEEKLY_USD` 可为未单独配置基准的模型提供默认周额度美元值。

## 隐私与安全

- 所有状态与运行日志默认存放在本机非同步应用数据目录（macOS：`~/Library/Application Support/agent-trace-hook`，Windows：`%LOCALAPPDATA%\agent-trace-hook`，Linux：`~/.local/state/agent-trace-hook`）。
- 仅记录步数、模型名、时间戳与聚合用量，**绝不保存对话正文、工具入参、推理内容或任何凭据**。
- 所有 Hook 均采用 Fail-open 设计：任何解析或 IO 异常均退出码 `0` 输出 `{}`，绝不阻塞 Agent 正常执行。

## 测试

```bash
npm test
# 或
node ./bin/cli.mjs test
```
