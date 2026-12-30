# HarnessCue

> 当前版本：`v0.2.0-rc.4` · 开源协议：[Apache-2.0](LICENSE)

> [!TIP]
> **一次注册，多 Harness 协同**：在任意支持 MCP 的主力 AI 客户端中注册 HarnessCue，即可通过标准 `stdio` 协议将本机已安装的其他 AI 编程 CLI（Codex、Claude Code、DeepSeek Harness、Antigravity CLI、GitHub Copilot CLI）作为子代理唤起，支持**只读异步审阅（`--read-only`）**、**内置 MCP Apps 实时看板**与**可选非侵入式 Git Worktree 隔离**。详见[更新日志](CHANGELOG.md)。

**HarnessCue** 是一款**极简、本地优先（Local-First）的多 Harness MCP 调度桥**。

很多开发者同时订阅了多套 AI 编程工具，但它们各自为政：想在主力客户端里请另一个模型做独立代码审阅、深度调研或并行实现，往往需要手动切窗口、拷上下文。HarnessCue 抽离出轻量的多 Harness 调度层，**不引入项目管理状态机、不接管 Git 提交与分支、不监听额外网络端口**，只负责把本机已有 CLI 安全、可控、可观测地桥接为标准 MCP 工具。

---

## 环境要求

- **基础运行环境**：Node.js `>= 24.22.1`、pnpm `11`。
- **目标 Harness**：本机至少安装并登录一套受支持的 Harness CLI / Desktop 客户端。
- **可选依赖**：使用 `isolation: "worktree"` 隔离写任务时，需要本机可调用 Git CLI。

---

## 快速上手

HarnessCue 是由 MCP 客户端通过 `stdio` 拉起的本地服务（直接运行 `node src/cli.ts` 不会显示聊天提示符，而是等待逐行 JSON-RPC 请求）。按以下 4 步即可完成首次接入：

### 1. 获取源码与安装依赖

```sh
git clone https://github.com/litluo/HarnessCue.git
cd HarnessCue
pnpm install --frozen-lockfile
pnpm build:ui
```

### 2. 诊断本机已安装的 Harness

```sh
node src/cli.ts --doctor
# 需要完整模型列表、思考强度档位与未就绪原因时可加 --json：
node src/cli.ts --doctor --json
```

确认至少有一家目标 Harness 显示为 `ready` 即可继续（`ready` 表示本机入口可用，具体模型权限以账号订阅为准）。

### 3. 一键生成并注册到主力客户端

运行内置配置生成器（会自动填充当前 Node 与 `src/cli.ts` 的绝对路径，**仅输出模板，不改写本地配置**）：

```sh
# 完整读写模式（输出全部 5 家客户端模板，也可指定单一目标：antigravity / codex / claude / dsh / copilot）
node src/cli.ts --print-config all

# 推荐初次试用：生成严格只读异步审阅配置（禁用写工具，开放异步只读长任务）
node src/cli.ts --print-config codex --read-only
```

按目标客户端合并对应配置（详见[使用指南 · 生成并注册配置](docs/guide/user-guide.md#生成并注册配置)）：

| 客户端 | 配置位置 / 注册方式 |
| --- | --- |
| **Antigravity** | 将生成的 `plugin.json` 与 `mcp_config.json` 放入独立 `harnesscue/` 目录，运行 `agy plugin validate ./harnesscue` 与 `agy plugin install ./harnesscue` |
| **Codex** | 将 `[mcp_servers.harnesscue]` 合入 `~/.codex/config.toml`（或 `$CODEX_HOME/config.toml`） |
| **Claude Code** | 执行输出中的 `claude mcp add --transport stdio --scope user harnesscue -- ...` 或合入项目 `.mcp.json` |
| **DeepSeek Harness (`dsh`)** | 将 YAML 插入项合入目标 profile 的 `$DSH_HOME/profiles/<profile>/cordis.patch.yml` |
| **GitHub Copilot CLI** | 将 `mcpServers.harnesscue` 合入 `~/.copilot/mcp-config.json` |

通用 `stdio` 客户端也可手动配置如下（如需只读模式，在 `args` 末尾追加 `"--read-only"`）：

```json
{
  "mcpServers": {
    "harnesscue": {
      "command": "node",
      "args": ["/path/to/HarnessCue/src/cli.ts"]
    }
  }
}
```

### 4. 重载客户端并发起首次委派

接入检查顺序为「配置写入 → 服务可启动 → 工具已发现 → 当前会话可用（需重载或新建会话） → 看板可用」。

Codex 只读模板包含 180 秒超时和完整工具白名单。将 `enable_mcp_apps = true` 合入已有 `[features]` 表，避免重复建表。使用工具白名单的宿主还需放行 `harness_app_snapshot`。配置后请重载 MCP 或新建会话，运行 `node src/cli.ts --doctor --client codex` 检查注册，并在客户端实测看板刷新。

词元工坊是可选的委派目标。未安装且未配置时，`--doctor`、工具列表查询和看板默认隐藏该入口。用 `harness_list({"harness":"tokenworks"})` 单独排查，或设置 `HARNESSCUE_ENTRY_TOKENWORKS` 指定入口。客户端注册模板仍覆盖上表五种宿主。

请先调用 `harness_list` 确认就绪入口与可用模型，再按场景调用对应工具：

- **最小连通验证（同步只读问答）** — 调用 `harness_ask`：

```json
{
  "harness": "claude",
  "mode": "text",
  "prompt": "只回复 OK",
  "timeout_sec": 60
}
```

- **复杂仓库深度评审（只读异步长任务，不受宿主 180s 同步超时限制）** — 先调用 `harness_start` 再用 `harness_status` 分段等待：

```json
// 1) 启动异步只读任务（两种服务均可省略 mode，传 cwd 默认 read）
{"harness": "claude", "mode": "read", "cwd": "/path/to/repo", "prompt": "审阅核心错误处理并按风险排序"}

// 2) 分段等待（wait_ms 最高 150000 ms，可重复轮询直到终态；需要中止时调 harness_cancel）
{"task_id": "<返回的 task_id>", "wait_ms": 150000, "include_activity": true}
```

- **独立 Worktree 并行开发（完整模式）** — 调用 `harness_start`（同步 `harness_run` 请省略 `mode`）：

```json
{
  "harness": "codex",
  "mode": "write",
  "cwd": "/path/to/repo",
  "isolation": "worktree",
  "prompt": "为参数校验模块补充边界单测，不执行 Git 提交。"
}
```

---

## 核心特性

- **复用本机已有订阅（BYOS）**：直接探测并调用本机已登录的 CLI / Desktop 内置 Harness，不代理 API 计费，运行期仅依赖 `smol-toml` 与 `yaml` 两个轻量包。
- **服务端只读异步模式（`--read-only`）**：针对只有只读需求或单次调用有超时限制的宿主，支持通过 `--read-only` / `HARNESSCUE_READ_ONLY=1` 在协议层与运行时双层禁用写入和工作树清理，同时开放 `harness_start` + `harness_status(wait_ms: 150000)` + `harness_cancel`，稳稳完成长时多模型审阅。
- **内置 MCP Apps 实时监控看板**：内嵌单文件自包含 HTML（`ui://harnesscue/monitor.html`），在支持 MCP Apps 的宿主（如 Antigravity）内直接呈现任务监控、Harness/模型目录与会话管理三视图，无需额外 Web 端口；非 Apps 宿主自动降级为文本状态摘要。
- **可选非侵入式 Git Worktree 隔离**：写任务默认在调用目录串行执行（同宿主重叠目录自动排队、跨宿主拒绝并发写冲突），也支持传入 `isolation: "worktree"` 在外置临时目录基于当前 `HEAD` 隔离并行开发；分别报告未提交变更、当前 HEAD、新增提交数和相对基线的文件数，**绝不代为执行 `commit` / `merge` / `rebase` / `push`**，看板先用 `dry_run` 预检，强制清理须再次确认。
- **跨宿主 SQLite 稳健恢复与会话复用**：任务状态、活动摘要与会话租约持久化于本机 SQLite WAL；支持存活宿主动态识别并恢复已崩溃宿主的遗留任务、终态补写失败告警与停机应急摘要，以及可选的实验性 Codex `app-server` 内存无痕多轮复用与空闲卡死检测（`idle_timeout_sec`）。
- **防递归与凭据脱敏护栏**：被调子代理默认禁用外呼 MCP 并受 `HARNESSCUE_DEPTH` 深度熔断保护，配合跨事件流式正则脱敏、Windows 进程树终止与写风险锁（`--risks` / `--unlock`）以及 stdio 帧长/并发/输出字节预算。

---

## 支持的 Harness

| Harness | 入口探测 | 只读 / 纯文本 | 写入执行 | 原生会话复用 |
| --- | --- | --- | --- | --- |
| OpenAI **Codex** | PATH / WindowsApps Desktop 内置 | 支持 | 支持 | 支持（可选实验性 `app-server` 内存无痕复用） |
| Anthropic **Claude Code** | PATH / 本机安装 | 支持（含配置路径隔离预检） | 支持 | 支持 |
| **词元工坊**（`tokenworks`，可选） | Windows / macOS Desktop 内置或手动指定 | 支持 | 支持 | 支持 |
| **DeepSeek Harness**（`dsh`） | PATH / Desktop 内置 | 支持（含 `.env` 预检与隔离 `DSH_HOME`） | 支持 | 支持 |
| **Antigravity CLI**（`agy`） | PATH / `%LOCALAPPDATA%` | 隔离纯文本 | 支持 | 支持 |
| **GitHub Copilot CLI** | PATH（自动排除 VS Code 引导器） | 隔离纯文本 | 暂不支持（无法完整隔离外部 MCP） | 暂不支持 |

---

## MCP 工具一览

默认服务暴露 **9 个模型可见工具**（支持 MCP Apps 的宿主额外加载 1 个私有快照工具 `harness_app_snapshot`）；启用 `--read-only` 后收敛为 **7 个只读模型可见工具**。

**升级提示** 完整服务的 `harness_start` 已取消隐式写入。`harness_ask` 和 `harness_start` 显式请求 `read` 时，Antigravity 和 Copilot 需要 `allow_fallback: true` 才能降级。只传目录时默认允许降级，传 `allow_fallback: false` 可禁止。看到 `degraded: true` 和 `warning` 时，目标无法读取目录，请在提示词中附上源码片段。

长回复可用 `harness_status` 单查，例如 `{"task_id":"实际ID","reply_offset":0,"reply_length":16384}`。按实际收到的字符数推进偏移，直到 `reply_has_more` 为 `false`。

| 工具名 | 默认模式 | `--read-only` | 职责说明 |
| --- | :---: | :---: | --- |
| `harness_list` | ✅ | ✅ | 探测并列出可见 Harness 的就绪状态、版本、模型目录与思考强度档位 |
| `harness_ask` | ✅ | ✅ | 同步只读问答（有 `cwd` 默认 `read`，否则 `text`） |
| `harness_start` | ✅ | ✅（仅 `read`/`text`） | 默认同 `harness_ask`，返回 `task_id`、`requested_mode` 和 `effective_mode`。写入须显式传 `mode: "write"` 和 `cwd` |
| `harness_status` | ✅ | ✅ | 单查 `task_id`、批量查 `task_ids`（1–100 项）或按 `limit` 列出近期任务；`wait_ms` 最长 150 秒 |
| `harness_cancel` | ✅ | ✅ | 从发起宿主取消排队中或运行中的任务及子进程树 |
| `harness_open_monitor` | ✅ | ✅ | 打开内置 MCP Apps 实时监控看板（非 Apps 宿主返回文本摘要） |
| `harness_sessions` | ✅ | ✅（仅 `list`） | 列出或重置 `session_key` 会话绑定（只读模式禁止 `reset`） |
| `harness_run` | ✅ | 🔒 隐藏 | 同步执行写任务（支持 `isolation: "inplace" \| "worktree"`） |
| `harness_worktrees` | ✅ | 🔒 隐藏 | 列出、预览（`dry_run`）、按 ID 移除或批量清理托管工作树 |

---

## 常用命令与环境变量

### CLI 与开发脚本

```sh
node src/cli.ts --doctor [--json]                             # 诊断本机环境与可见 Harness 状态
node src/cli.ts --doctor --client <目标> [--json]                # 只读检查客户端接入
node src/cli.ts --print-config [目标|all] [--read-only] [--json] # 生成客户端注册模板
node src/cli.ts [--read-only]                                 # 启动 stdio MCP 服务（由客户端拉起）
node src/cli.ts --risks [--json]                              # 查看未确认进程树清理的写风险锁
node src/cli.ts --unlock <id> [--confirm]                     # 预览或确认解除关联写风险锁
node src/cli.ts --unlock-all [--confirm]                      # 预览或确认解除全部可解除风险锁
node src/cli.ts --version                                     # 查看当前版本号

pnpm build:ui                                                 # 重新构建单文件 MCP Apps 看板 HTML
pnpm check                                                    # 服务端与 UI 类型检查 + 看板产物一致性校验
pnpm test                                                     # 运行全量自动化测试
```

### 高频环境变量

| 变量 | 说明与默认值 |
| --- | --- |
| `HARNESSCUE_READ_ONLY` | 设为 `1` 或 `true` 启用服务端只读模式（等价于 `--read-only`），默认关闭 |
| `HARNESSCUE_ENTRY_<ID>` | 手动指定某家 Harness 的可执行文件绝对路径（如 `HARNESSCUE_ENTRY_CODEX`） |
| `HARNESSCUE_IDLE_TIMEOUT_SEC` | 默认空闲无输出超时秒数，默认 `0`（禁用）；单次请求的 `idle_timeout_sec` 优先 |
| `HARNESSCUE_CODEX_TRANSPORT` | Codex 传输模式：`exec`（默认）或实验性 `app-server` 内存无痕常驻池 |
| `HARNESSCUE_WORKTREE_ROOT` | 外置 Worktree 根目录，默认位于系统临时目录下的 `harnesscue-worktrees` |
| `HARNESSCUE_DATA_DIR` / `HARNESSCUE_DB_PATH` | 自定义本地 SQLite 数据目录或数据库路径 |

完整环境变量、看板行为与排障手册见[使用指南](docs/guide/user-guide.md)。

---

## 安全边界与适用范围

- **仅适用于本地受信任环境**：防递归与只读模式依赖宿主、CLI 与本机配置配合，属于协作式约束，不能作为恶意代码隔离沙箱。
- **脱敏属于 `best-effort` 防线**：跨事件流式正则脱敏可能遗漏自定义密钥，请勿将真实凭据直接写入提示词、会话键或日志。
- **本地状态持久化**：即便是 `--read-only` 模式或实验性 Codex `app-server` 无痕线程，HarnessCue 仍会在本机 SQLite 保存脱敏后的任务结果、活动摘要与会话映射（无痕仅指 Codex 原生线程历史不落盘）。
- **写目录与 Worktree 保护**：同宿主重叠目录原地写入自动串行、跨宿主并发写入被拒绝；清理工作树前建议先用 `dry_run: true` 预览，仅在人工确认放弃未保存改动后传 `force: true`；遇到残余进程写风险锁时，请先人工核查进程与文件再通过 `--unlock ... --confirm` 解除。

---

## 文档导航、开发说明与开源协议

- **详细使用指南与故障排查**：[docs/guide/user-guide.md](docs/guide/user-guide.md)
- **更新日志**：[CHANGELOG.md](CHANGELOG.md)
- **产品概览与架构文档**：[产品概览与边界](docs/requirements/overview.md) · [技术栈与架构](docs/development/architecture.md) · [演进规划](docs/development/roadmap.md)
- **完整文档索引**：[docs/README.md](docs/README.md)
- **开源协议**：本项目基于 **[Apache License 2.0](LICENSE)** 开源。
