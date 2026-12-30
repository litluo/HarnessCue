# HarnessCue

**v0.2.0-rc.5** · [Apache-2.0](LICENSE)

在你常用的 AI 编程客户端里，通过一个本地 MCP 服务，把审阅、问答或开发任务交给另一款已登录的编程助手。

- **复用本机登录**，无需向 HarnessCue 提供额外的 API 密钥。
- **异步审阅**，随时查看进度、取回长回复或取消任务。
- **隔离开发**，可把写任务放到独立 Git Worktree，保留成果供人工检查。

## 方式一：让 AI 自动安装（推荐）

把下面的提示词交给 Codex、Claude Code 或 Antigravity。需要 Node.js 24.22.1+ 和 pnpm 11。

```text
请为当前客户端安装 HarnessCue。先检查 Git、Node.js 和 pnpm 版本。
在合适的工具目录执行 git clone https://github.com/litluo/HarnessCue.git，
已有检出则先核对来源、版本与 docs/guide/clients.md 是否存在再复用，不覆盖本地修改。进入 HarnessCue 目录执行
pnpm install --frozen-lockfile --prod，再运行 node src/cli.ts --doctor。
将 <当前宿主> 替换为 codex、claude 或 antigravity，运行
node src/cli.ts --print-config <当前宿主>。
按 docs/guide/clients.md 先备份已有配置，再安全合并同名服务或安装插件。
保留其他服务和权限设置（已有 --read-only 注册时未经我确认不扩大权限），不输出凭据。运行
node src/cli.ts --doctor --client <当前宿主> 自检。
重载 MCP 或新建会话，验证 harness_list，报告结果和仍需人工确认的事项。
```

只做严格只读异步审阅时，请将提示词中的生成命令改为 `node src/cli.ts --print-config <当前宿主> --read-only`。

## 方式二：手动安装（极简 3 步）

准备 Git、Node.js 24.22.1+、pnpm 11 和至少一个已登录的目标入口。以下以 Codex 为例，适用于 Bash 或 PowerShell 7。

```sh
git clone https://github.com/litluo/HarnessCue.git && cd HarnessCue
pnpm install --frozen-lockfile --prod
node src/cli.ts --doctor && node src/cli.ts --print-config codex
```

按下表合并生成的配置，重载 MCP 或新建会话，再请客户端调用 `harness_list`。仓库已包含看板 HTML，运行时无需构建。

## 各客户端接入快捷入口

| 客户端 | 配置位置 |
| --- | --- |
| [Antigravity](docs/guide/clients.md#antigravity) | 独立插件目录 |
| [Codex](docs/guide/clients.md#codex) | `~/.codex/config.toml` |
| [Claude Code](docs/guide/clients.md#claude-code) | 用户注册命令或项目 `.mcp.json` |
| [DeepSeek Harness](docs/guide/clients.md#deepseek-harness-dsh) | 当前 profile 的 `cordis.patch.yml` |
| [GitHub Copilot CLI](docs/guide/clients.md#github-copilot-cli) | `~/.copilot/mcp-config.json` |

## 支持的 Harness

| 委派目标 | 扫描范围 / 支持形态 | 只读方式 | 写入 | 会话续接 |
| --- | --- | --- | --- | --- |
| [OpenAI Codex](https://developers.openai.com/codex/) · `codex` | PATH 上的 CLI、Windows Codex Desktop 内置入口，支持快速模式 `fast` | 目录或文本 | 支持 | 支持 |
| [Claude Code](https://code.claude.com/docs/en/overview) · `claude` | PATH、用户安装目录中的 CLI | 目录或文本 | 支持 | 支持 |
| [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) · `dsh` | PATH 上的 CLI、Desktop 内置入口 | 目录或文本 | 支持 | 支持 |
| [Google Antigravity](https://antigravity.google/) · `antigravity` | 独立 `agy` CLI，检查 PATH 和 `%LOCALAPPDATA%` | 隔离文本 | 支持 | 支持 |
| [GitHub Copilot CLI](https://github.com/github/copilot-cli) · `copilot` | PATH 上的独立 CLI，自动排除 VS Code 引导器 | 隔离文本 | 暂不支持 | 暂不支持 |
| USTC 词元工坊 · `tokenworks`（可选） | Windows 和 macOS 自动发现 Desktop 内置入口，未安装默认隐藏 | 目录或文本 | 支持 | 支持 |

公共 CLI 扫描还会检查 `~/.local/bin` 和 Windows 的 `%APPDATA%/npm`。Copilot CLI 在 Windows 上还会检查 `%LOCALAPPDATA%/GitHubCopilotCLI`。

USTC 词元工坊未安装且未配置时默认隐藏。用 `harness_list` 单查 `{"harness":"tokenworks"}` 可排查入口。它可作为委派目标，客户端注册仍使用上表五种宿主之一。

## MCP 工具一览

| 工具 | 用途 |
| --- | --- |
| `harness_list` | 查看入口、模型、思考强度和快速模式支持情况 |
| `harness_ask` | 同步只读问答 |
| `harness_start` | 异步启动，返回任务 ID、请求模式和实际模式 |
| `harness_status` | 查询、等待或按字符分段读取长回复 |
| `harness_cancel` | 在原宿主取消任务 |
| `harness_sessions` | 列出或重置会话绑定 |
| `harness_open_monitor` | 打开看板，不支持 MCP Apps 时返回文本摘要 |
| `harness_run` | 同步执行写任务 |
| `harness_worktrees` | 查看、预检和清理托管工作树 |

`harness_ask` 和 `harness_start` 有 `cwd` 默认只读目录，否则使用纯文本。显式请求 `read` 时，只有 `allow_fallback: true` 才允许降级。若返回 `degraded: true`，请在提示词中附上必要源码。异步写入须显式指定 `mode: "write"` 和有效目录。

`harness_ask`、`harness_run` 和 `harness_start` 可传布尔参数 `fast`。目前仅 Codex 支持，`true` 请求快速模式，`false` 显式关闭，省略则沿用本机配置。切换这三种选择会新建会话。其他入口请省略该参数。

`--read-only` 隐藏最后两项，禁止异步写入和重置会话。看板私有工具 `harness_app_snapshot` 负责刷新与保存入口顺序，仅供 App 调用。

## 常用命令与关键环境变量

```sh
node src/cli.ts --doctor --json
node src/cli.ts --print-config codex --read-only
node src/cli.ts --doctor --client codex
node src/cli.ts --risks
```

| 环境变量 | 用途 |
| --- | --- |
| `HARNESSCUE_READ_ONLY` | 设为 `1` 启用只读服务 |
| `HARNESSCUE_PERSIST_SESSIONS` | 原生会话默认策略。`auto` 按会话键决定，`always` 请求落盘，`never` 请求无痕 |
| `HARNESSCUE_ENTRY_<ID>` | 手动指定目标入口，例如 `HARNESSCUE_ENTRY_CODEX` |
| `HARNESSCUE_CODEX_TRANSPORT` | 默认 `exec`，实验性 `app-server` 强制使用内存无痕线程 |
| `HARNESSCUE_IDLE_TIMEOUT_SEC` | 空闲超时秒数，默认 `0` 关闭 |
| `HARNESSCUE_DATA_DIR` / `HARNESSCUE_DB_PATH` | 指定本机数据目录或 SQLite 文件 |
| `HARNESSCUE_WORKTREE_ROOT` | 指定仓库外的工作树根目录 |

## 安全边界

仅在受信任的本机环境使用。子代理受递归限制，目录权限依赖目标 CLI。提示词和源码可能发给对应模型服务，请勿传入凭据。无痕策略只控制原生会话，HarnessCue 仍在本机 SQLite 保存脱敏任务记录和看板偏好。强制清理工作树前请先备份文件并保留所需提交。

## 后续支持目标

计划逐步适配 Qoder、OpenCode、Kimi CLI、Trae 和 Gemini CLI 等编程助手。`v0.3` 将重点评估 `npx` 一键分发、历史任务清理与调用统计，以及真实 CLI 版本兼容矩阵。进度见[演进规划](docs/development/roadmap.md)。

## 文档导航与协议

[客户端配置](docs/guide/clients.md) · [使用与排障](docs/guide/user-guide.md) · [架构](docs/development/architecture.md) · [开发工作流](docs/development/workflow.md) · [文档导航](docs/README.md) · [更新日志](CHANGELOG.md)

本项目采用 [Apache License 2.0](LICENSE)。
