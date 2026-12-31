# HarnessCue

**让不同的 AI 编程助手，在同一个对话中协作。**

HarnessCue 是一个轻量、开源的本地 MCP 服务，让你在常用的 AI 编程客户端中，直接向其他已登录或配置好的编程助手委派任务，并统一查看进度和结果。

[![v0.2.2](https://img.shields.io/badge/version-v0.2.2-2563eb)](CHANGELOG.md)
[![Apache-2.0](https://img.shields.io/badge/license-Apache--2.0-blue)](LICENSE)
[![Node.js >=24.22.1](https://img.shields.io/badge/Node.js-%3E%3D24.22.1-43853d)](https://nodejs.org/)
[![CI](https://github.com/litluo/HarnessCue/actions/workflows/ci.yml/badge.svg)](https://github.com/litluo/HarnessCue/actions/workflows/ci.yml)

- **复用已有订阅与模型配置**，直接调用本机已登录或配置好的 CLI 与桌面内置入口，无需向 HarnessCue 额外提供 API 密钥。
- **异步多 Agent 协作**，并行派发任务，随时查询进度、获取结果或取消。
- **可选 Git Worktree 隔离**，让多个助手分别实现方案，再由你比较和合入。
- **内置 MCP Apps 实时看板**，查看活动流、模型、会话和工作树成果。
- **本地轻量运行**，客户端按需拉起 stdio 进程，无需独立部署服务或开放端口。

[快速安装](#快速安装与首次验证) · [客户端配置](docs/guide/clients.md) · [使用指南](docs/guide/user-guide.md) · [更新日志](CHANGELOG.md)

## 实机运行效果

![Codex Desktop 中并行委派 Claude Code 与 DeepSeek Harness，右侧 MCP Apps 看板实时显示运行状态与思考流](docs/assets/codex-monitor.jpg)

*在 Codex Desktop（只读服务模式）中并行委派 Claude Code 与 DeepSeek Harness 审阅代码，右侧实时看板同步展示两路运行进度与思考流。*

![Antigravity 对话中并行调度 Codex，右侧显示实时任务和活动流](docs/assets/antigravity-monitor.jpg)

*在 Antigravity 中用 HarnessCue 调度 Codex 并行开发本项目，右侧看板实时显示任务进度和活动流。*

## 使用示例

- 请让 Claude Code 独立审阅当前改动，按风险排序并附上文件行号，不要修改代码。
- 请让 Codex 和 DeepSeek Harness 分别排查这个并发问题，比较两份结论并指出还缺哪些证据。
- 请从当前 HEAD 创建两个独立工作树，让两个助手并行实现不同方案。保留结果供我检查，不要提交。
- 打开 HarnessCue 任务看板，帮我看看哪些任务还在运行。

## 快速安装与首次验证

准备 Git、Node.js 24.22.1+、pnpm 11，以及至少一个已登录或配置好的目标助手。

只需在当前对话所在的宿主客户端注册 HarnessCue；被委派的助手只需在本机安装并完成登录或模型配置，无需逐个安装 HarnessCue。

### 让 AI 自动安装（推荐）

复制给 Codex、Claude Code 或 Antigravity。只做只读审阅时，请在生成配置的命令末尾加 `--read-only`。

```text
请为当前客户端安装 HarnessCue。先检查 Git、Node.js 和 pnpm 版本。
在工具目录执行 git clone https://github.com/litluo/HarnessCue.git
已有检出则先核对来源、版本和 docs/guide/clients.md，保留本地修改。
进入 HarnessCue 目录，执行 pnpm install --frozen-lockfile --prod
再执行 node src/cli.ts --doctor
将 <宿主> 替换为 codex、claude 或 antigravity，执行 node src/cli.ts --print-config <宿主>
按 docs/guide/clients.md 备份并合并配置或安装插件。保留其他服务和权限，
不要扩大已有只读授权，不要输出凭据。
若使用 Claude Code 项目级 .mcp.json，请回到目标项目根目录合并配置，并在该目录
使用模板里的绝对路径执行以下命令（PowerShell 需在命令前加 &）
"<Node 绝对路径>" "<入口脚本绝对路径>" --doctor --client claude
其他情况在 HarnessCue 目录执行 node src/cli.ts --doctor --client <宿主>
重载 MCP 或新建会话，验证 harness_list，报告结果和需人工确认的事项。
```

### 手动安装

以 Codex 为例，以下命令适用于 Bash 或 PowerShell 7。

```sh
git clone https://github.com/litluo/HarnessCue.git && cd HarnessCue
pnpm install --frozen-lockfile --prod
node src/cli.ts --doctor && node src/cli.ts --print-config codex
```

`v0.2.2` 标签发布后，如需固定到该版本，可将第一行替换为 `git clone --branch v0.2.2 --depth 1 https://github.com/litluo/HarnessCue.git && cd HarnessCue`。

`--print-config` 仅输出模板，不会修改客户端配置。按下方指南合并配置，重载 MCP 或新建会话。仓库已包含预构建看板 HTML，无需安装开发依赖或手动构建。移动目录或更换 Node 路径后，请重新生成并更新配置。

[Antigravity](docs/guide/clients.md#antigravity) · [Codex](docs/guide/clients.md#codex) · [Claude Code](docs/guide/clients.md#claude-code) · [DeepSeek Harness](docs/guide/clients.md#deepseek-harness-dsh) · [GitHub Copilot CLI](docs/guide/clients.md#github-copilot-cli)

### 首次调用验证

先请客户端调用 `harness_list`，确认目标状态为 `ready`。再通过 `harness_ask` 用 `text` 模式向该目标发送「只回复 OK」。**这一步会消耗目标模型额度。**

## 支持的 Harness

| 委派目标 | 支持形态 | 只读方式 | 写入 | 续接 |
| --- | --- | --- | --- | --- |
| [OpenAI Codex](https://developers.openai.com/codex/) · `codex` | CLI、Windows Desktop | 目录或文本 | 支持 | 支持 |
| [Claude Code](https://code.claude.com/docs/en/overview) · `claude` | CLI | 目录或文本 | 支持 | 支持 |
| [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) · `dsh` | CLI、Desktop，含 Windows 新版 DSH Desktop 0.14.x | 目录或文本 | 支持 | 支持 |
| [Google Antigravity](https://antigravity.google/) · `antigravity` | 独立 agy CLI | 隔离文本 | 支持 | 支持 |
| [GitHub Copilot CLI](https://github.com/github/copilot-cli) · `copilot` | 独立 CLI | 隔离文本 | 暂不支持 | 暂不支持 |
| USTC 词元工坊 · `tokenworks` | Windows / macOS Desktop，可选 | 目录或文本 | 支持 | 支持 |
| [Qoder CN](https://qoder.cn/) · `qodercn` | 独立 `qoderclicn` CLI、Desktop 内置运行时，可选 | 目录或文本 | 支持 | 支持 |

USTC 词元工坊与 Qoder CN 未安装且未配置时默认隐藏，可在看板点「显示全部支持的 Harness」或向 `harness_list` 传入 `{"harness":"qodercn","refresh":true}` 单独排查。详见[入口扫描范围](docs/guide/user-guide.md#入口扫描范围)。

## MCP 工具与调用模式

| 工具 | 用途 |
| --- | --- |
| `harness_list` | 探测入口、模型和可用能力 |
| `harness_ask` / `harness_run` | 同步只读问答 / 同步写入 |
| `harness_start` | 异步启动，返回任务 ID、请求模式和实际模式 |
| `harness_status` / `harness_cancel` | 查询、等待、分段读取回复 / 取消任务 |
| `harness_threads` | 只读搜索和查看本机 Codex 原生会话，默认关闭，见[使用指南](docs/guide/user-guide.md#只读查询-codex-原生会话) |
| `harness_sessions` | 查看或重置会话绑定 |
| `harness_worktrees` | 查看、预检或清理托管工作树 |
| `harness_open_monitor` | 打开看板，未声明 MCP Apps 能力时返回文本摘要 |

| 模式 | 行为 |
| --- | --- |
| `text` | 始终在隔离的临时工作目录运行，不直接访问逻辑 `cwd`。请随提示词提供需要分析的源码片段。 |
| `read` | 只读访问工作目录。显式请求时默认拒绝降级，传 `allow_fallback: true` 才允许改用文本。 |
| `write` | 必须提供有效 `cwd`。使用 `harness_run`，或在 `harness_start` 显式传 `mode: "write"`。 |

`harness_ask` 和 `harness_start` 省略 `mode` 时，无 `cwd` 默认 `text`，有 `cwd` 默认 `read`。隐式只读允许降级，检查 `effective_mode` 和 `degraded`，或传 `allow_fallback: false` 禁止降级。

写入默认 `inplace`，直接修改调用目录。指定 `isolation: "worktree"` 时从 HEAD 创建独立工作树，不带入主仓未提交的改动。需要参考项目外资料时，可在 `read` 或 `write` 模式下传入 `read_only_dirs`（最多 16 个外部只读参考目录，兼容 `worktree`；Claude Code 与 Qoder CN 仅 `read` 模式支持，详见[外部只读参考目录](docs/guide/user-guide.md#外部只读参考目录)）。Codex 支持通过 `fast` 选择[快速模式](docs/guide/user-guide.md#codex-快速模式)。

`--read-only` 隐藏 `harness_run` 和 `harness_worktrees`，禁止异步写入和重置会话。看板刷新还需放行 App 私有工具 `harness_app_snapshot`。

后台单次任务默认不限时。省略 `timeout_sec` 或传 `0` 均不设总超时，主代理可按需指定秒数。宿主的 `tool_timeout_sec` 仅限制单次 MCP 工具调用的等待窗口，不限制已启动的后台任务总时长。长任务建议用 `harness_start` 派发，再用 `harness_status` 分次等待。

看板显示「网络重连中」及观测次数。连续中断默认 300 秒后终止，恢复有效进展即解除计时。重连日志不会延长空闲期限。即使任务成功，也请检查 `warning` 中的沙箱、工具失败或回复脱敏提示。

## 进阶配置

<details>
<summary>常用环境变量（在启动 MCP 服务的宿主中设置）</summary>

| 变量 | 用途 |
| --- | --- |
| `HARNESSCUE_READ_ONLY` | 设为 `1` 启用只读服务 |
| `HARNESSCUE_NATIVE_THREADS` | 默认 `off`。设置 `read` 后完整服务和只读服务均可读取 Codex 历史，包括其他项目的会话。仅对可信宿主开启 |
| `HARNESSCUE_PERSIST_SESSIONS` | 默认 `auto`，有 `session_key` 请求保存原生会话，无键请求无痕（实际无痕支持情况取决于目标 CLI）。另可选 `always` 或 `never` |
| `HARNESSCUE_ENTRY_<ID>` | 指定目标可执行文件绝对路径 |
| `HARNESSCUE_CODEX_TRANSPORT` | 默认 `exec`，实验性 `app-server` 强制使用无痕线程 |
| `HARNESSCUE_NETWORK_TIMEOUT_SEC` | 连续网络中断上限，默认 300 秒，0 关闭。请求中的 `network_timeout_sec` 优先。 |
| `HARNESSCUE_NETWORK_RETRY_MAX` | 明确网络失败后额外重试次数，0–5，默认 0。仅适用于 `text` 和 `read`，写任务不自动重试。 |
| `HARNESSCUE_IDLE_TIMEOUT_SEC` | 空闲超时秒数，默认关闭 |
| `HARNESSCUE_DATA_DIR` / `HARNESSCUE_DB_PATH` | 指定本机数据目录或 SQLite 文件 |
| `HARNESSCUE_WORKTREE_ROOT` | 指定仓库外的工作树根目录 |

详见[环境变量](docs/guide/user-guide.md#环境变量)。
</details>

## 安全边界

- **权限隔离**：仅在可信环境委派任务。沙箱能力依赖目标 CLI，源码和提示词可能发送到对应模型服务，请勿包含凭据。
- **数据存储**：原生会话无痕时，HarnessCue 仍会在本机 SQLite 保存脱敏任务记录和看板偏好。任务详情中的「派发提示词」默认折叠，保存上限为 16,384 个 Unicode 码点。
- **工作树保护**：优先预检清理风险。强制删除前先停止外部写入，备份改动并保留所需提交。

## 升级与卸载

**升级**前确认没有运行或排队任务。在安装目录更新代码，执行 `pnpm install --frozen-lockfile --prod`，然后重载 MCP 服务并重新打开看板。

**卸载**时先处理保留的工作树，从客户端移除服务注册或插件并停止进程，再删除安装目录。SQLite 数据默认独立保存，按[数据目录设置](docs/guide/user-guide.md#环境变量)核对后自行决定是否备份或清除。

## 后续支持目标

正在评估适配 Qoder 国际版、OpenCode、Kimi CLI、CodeBuddy CLI、Trae 和 Gemini CLI。`v0.3` 方向包括 `npx` 一键分发、历史任务清理、调用统计和真实 CLI 版本兼容矩阵。见[演进规划](docs/development/roadmap.md)。

## 文档导航与协议

[文档导航](docs/README.md) · [架构](docs/development/architecture.md) · [开发工作流](docs/development/workflow.md) · [更新日志](CHANGELOG.md) · [Apache License 2.0](LICENSE)
