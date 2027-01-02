# HarnessCue 使用指南

> 类型：使用指南
> 状态：有效
> 维护人：litluo
> 创建：2026-12-29
> 更新：2026-12-31
> 关联：[文档导航](../README.md)、[客户端配置指南](clients.md)、[产品概览与边界](../requirements/overview.md)、[阶段规划](../development/roadmap.md)
> 工作状态：已审阅

HarnessCue 由本机客户端通过 stdio 拉起。可以从一个客户端委派另一个已登录的 CLI 做审阅或开发，并在支持 MCP Apps 的宿主里查看进度。服务不监听网络端口。

## 首次使用

准备 Node.js 24.22.1 或更新版本、pnpm 11.5.0，以及至少一个已安装并完成登录的目标 Harness。在仓库根目录执行以下命令。已安装依赖的工作区可跳过第一行。

```sh
pnpm install --frozen-lockfile --prod
node src/cli.ts --doctor
node src/cli.ts --print-config all
```

`--doctor --json` 会列出版本、候选入口、未通过验证的原因和模型目录。`ready` 表示入口通过探测，模型访问权限还需由提供方确认。优先用 `harness_ask` 做一次小范围验证。

```json
{"harness":"claude","mode":"text","prompt":"只回复 OK","timeout_sec":60}
```

把这组参数交给注册后的 MCP 工具。直接运行 `node src/cli.ts` 会等待逐行 JSON-RPC 请求，终端没有聊天提示符。

## 生成并注册配置

按[客户端配置指南](clients.md)选择宿主和权限模式，备份并合并配置。完成后按[五阶段生效验证](clients.md#五阶段生效验证)检查注册、服务启动、工具发现、当前会话和看板。仓库已附带看板 HTML，日常使用无需安装开发依赖。

Windows 出现 `EPERM` 时，对照本机终端与宿主内的 `--doctor` 结果，检查子进程和管道权限。入口缺失时核对 `LOCALAPPDATA` 和 `PATH`。若 `.cmd` 路径含特殊字符，请使用可信的原生可执行入口。

## 只读异步审阅

如果宿主有单次调用超时，建议单独注册只读服务。运行 `node src/cli.ts --print-config codex --read-only`，可将 `codex` 换成其他目标或 `all`。模板会把 `--read-only` 写入服务启动参数。直接启动可用 `harnesscue --read-only`，也可设置 `HARNESSCUE_READ_ONLY=1` 或 `true` 后重启服务。

1. 调用 `harness_start`，传入 `{"harness":"claude","cwd":"./","prompt":"检查错误处理，按风险排序"}`。请用目标项目目录替换 `./`。有 `cwd` 时默认 `read`，省略时默认 `text`。也可显式选择这两种模式。
2. 用返回的 ID 调用 `harness_status`，例如 `{"task_id":"实际任务ID","wait_ms":150000,"include_activity":true}`。若仍在排队或运行，重复查询即可，无需再次启动任务。
3. 需要提前停止时，在原宿主调用 `harness_cancel`，传入同一 `task_id`。

只读服务不提供 `harness_run` 和 `harness_worktrees`，拒绝写入和 Worktree 隔离，`harness_sessions` 仅可列出绑定。看板可显示已有工作树，但不提供清理或会话重置。只读限制针对委派能力，本机任务、审阅结果和会话绑定仍会持久化。仅在可信环境使用。

## 入口扫描范围

运行 `node src/cli.ts --doctor` 查看入口和版本。查看完整模型目录请用 `node src/cli.ts --doctor --json` 或 `harness_list`。也可用 `harness_list` 传入 `{"harness":"dsh","refresh":true}` 强制重扫单个目标。CLI 公共目录包括 PATH、`~/.local/bin` 和 Windows 的 `%APPDATA%/npm`。自动选择优先使用验证通过的独立 CLI，其次是桌面内置入口。可通过 `HARNESSCUE_ENTRY_<ID>` 指定可执行文件绝对路径，设置后仅验证该路径。

| 目标 | 自动扫描位置与限制 |
| --- | --- |
| `codex` | 公共目录中的 `codex`，Windows 另通过 Appx 查询 Codex Desktop 安装位置下的 `app/resources/codex.exe`。 |
| `claude` | 公共目录中的 `claude`，Windows 另查 `%LOCALAPPDATA%/Programs/claude`。 |
| `dsh` | 公共目录中的 `dsh`，Windows 和 macOS 的桌面内置入口见下节。 |
| `antigravity` | 公共目录中的独立 `agy` CLI，Windows 另查 `%LOCALAPPDATA%/agy/bin`。桌面 GUI 不作为无头 CLI 使用。 |
| `copilot` | 公共目录中的 `copilot`，Windows 另查 `%LOCALAPPDATA%/GitHubCopilotCLI`，排除 VS Code 引导器。 |
| `tokenworks` | Windows 查 `%LOCALAPPDATA%/Programs/tokenworks-desktop/resources/runtime/cli/bin/dsh.cmd`。macOS 在 `/Applications` 依次查 USTC TokenWorks、词元工坊、TokenWorks 三种应用名下的 `Contents/Resources/runtime/cli/bin/dsh`。不扫描 PATH 上的裸 `dsh`。 |
| `qodercn` | 公共目录与 `~/.qoder-cn/bin` 中的独立 `qoderclicn` CLI；回退扫描 Qoder CN Desktop 内嵌运行时（Windows 读取 `%LOCALAPPDATA%/Qoder CN/Qoder CN Launcher/install.ini` 的 `installDir` 及默认安装目录，macOS 查 `/Applications/Qoder CN.app`，Linux 查 `/opt/Qoder CN`）。桌面端登录态不直接共享给 CLI，首次使用按 `--doctor` 提示运行 `login` 命令授权。 |

### DSH Desktop 与数据目录

Windows 新版 DSH Desktop 0.14.x 的默认入口是 `%LOCALAPPDATA%/Programs/DSH Desktop/DSH Desktop.exe`。若另装了独立 CLI 且希望使用桌面账号，将 `HARNESSCUE_ENTRY_DSH` 设为该 EXE 的实际绝对路径。不要填写 ASAR 内部脚本路径，也无需制作启动脚本。

HarnessCue 为这个 Electron 子进程设置 `ELECTRON_RUN_AS_NODE=1`，把 `resources/app.asar/node_modules/@deepseek-ai/dsh/lib/bin.js` 作为固定首参数。安装包缺失或版本验证失败时入口不可用。探测结果显示内置 DSH CLI 的版本，可能与桌面应用版本不同。

旧版 Windows 桌面入口为 `%LOCALAPPDATA%/Programs/DeepSeek Harness/resources/runtime/cli/bin/dsh.cmd`，macOS 入口为 `/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh`。

- 显式设置的 `DSH_HOME` 优先。未设置时，只有新版 Windows EXE 会优先使用已存在的 `%APPDATA%/dsh-desktop/harness`。若缺少 `APPDATA`，使用用户主目录下的 `AppData/Roaming` 作为基准。桌面数据目录不存在时回退 `~/.dsh`，独立 CLI 和旧版入口也默认使用 `~/.dsh`。
- 客户端自检 `node src/cli.ts --doctor --client dsh` 只检查显式指定的 `DSH_HOME`。未指定时先查 `~/.dsh`，若未发现注册，Windows 再查 `%APPDATA%/dsh-desktop/harness`。每个目录依次检查 desktop、headless 和 web 的 `profiles/<profile>/cordis.patch.yml`。
- 模型目录读取对应数据目录的 profile。没有可直接读取的 pi-ai 包时仍列出官方模型和有效的配置模型。任务通过临时 `DSH_HOME` 和 `--patch` 引用凭据及存储路径，不修改桌面端补丁。无痕调用把会话、存储、附件和溢出文件放在隔离目录。
- 请把临时目录放在工作区和各数据目录之外。USTC 词元工坊继续使用独立的 `TOKENWORKS_HOME`。切换账号或数据目录后请重载服务，并使用新的会话键。

## 任务与工具（默认服务）

| 模型可见工具 | 使用方式 |
| --- | --- |
| `harness_list` | 用 `{}` 获取当前可见入口，或传入 `harness` 和 `refresh: true` 强制重扫指定入口。 |
| `harness_ask` | 同步问答。未传目录时默认 `text`，传入 `cwd` 时默认 `read`。检查 `effective_mode` 确认实际能力。 |
| `harness_run` | 同步执行写任务。默认在指定 `cwd` 操作，可传 `isolation: "worktree"` 在独立目录中执行。 |
| `harness_start` | 默认模式同 `harness_ask`。异步返回 `task_id`、`requested_mode` 和 `effective_mode`。写入须显式传 `mode: "write"` 与有效 `cwd`。 |
| `harness_status` | 单查用 `task_id`，批量用 `task_ids`（1 至 100 项），两者不可混用。仅无 ID 的列表查询可传 `limit`（1 至 100）。不存在的 ID 不返回任务。可设 `include_activity: true` 查看近期活动，`wait_ms` 上限为 150000 毫秒（150 秒），任一目标结束即返回。 |
| `harness_cancel` | 从启动任务的宿主传入 `task_id` 取消。已写入的文件会保留。 |
| `harness_threads` | 可选，只读搜索和查看 Codex 原生历史。 |
| `harness_sessions` | `action` 为 `list` 或 `reset`。可按 `session_key`、`harness` 和 `cwd` 筛选。无筛选的重置会清除全部绑定。 |
| `harness_worktrees` | 用 `list` 查看托管工作树，`remove` 按 ID 删除一棵，`prune` 批量清理已结束且可安全删除的工作树。 |
| `harness_open_monitor` | 用 `{}` 打开看板，或传入 `tab` 与 `task_id` 定位视图。 |

两种服务均按以下规则处理 `harness_ask` 和 `harness_start`。Antigravity 和 Copilot 无法直接只读访问目录。显式传 `mode: "read"` 时默认拒绝，只有 `allow_fallback: true` 才允许改用 `text`。只传 `cwd` 且省略 `mode` 时允许兼容降级，可用 `allow_fallback: false` 禁止。发生降级时，任务和启动回执包含 `degraded: true` 与 `warning`。若只需要分析片段，可直接用 `mode: "text"` 并在 `prompt` 中附上必要源码。

长回复请用 `harness_status` 单查，例如 `{"task_id":"实际ID","reply_offset":0,"reply_length":16384}`。偏移范围为 0 至 100000000，长度范围为 1 至 131072，默认分别为 0 和 16384。传入任一分页参数后，任务返回 `reply_offset`、`reply_total_chars` 和 `reply_has_more`。偏移按脱敏后的 Unicode 码点计数。响应受 512 KiB 限制，下一次偏移应加上实际收到的字符数（JavaScript 用 `Array.from(reply).length`）。若 `reply_has_more` 为假即可停止。批量和列表查询不能分页读取回复。

目标 ID 为 `codex`、`claude`、`dsh`、`antigravity`、`copilot` 及可选的 `tokenworks`、`qodercn`。Copilot 作为被调入口时拒绝写入。仅当本机 Copilot CLI 探测到 `--effort` 或 `--reasoning-effort` 及可用档位时，才能显式传入 `effort`。请从 `harness_list` 返回的 `cliEfforts` 中选择，未探测到档位时省略该参数。省略 `timeout_sec` 或传 0 表示不限时。

### 外部只读参考目录

`harness_ask`、`harness_run` 和 `harness_start` 可传入可选数组 `read_only_dirs`（1 至 16 个已存在的目录路径），用于在 `read` 或 `write` 任务中让子代理参考主工作目录之外的资料，兼容 `isolation: "worktree"`。`text` 模式以及不支持工作区读取的入口（Antigravity、Copilot）会拒绝该参数。

```json
{
  "harness": "codex",
  "mode": "write",
  "cwd": "/path/to/app",
  "read_only_dirs": ["/path/to/reference-spec"],
  "prompt": "参照外部规范实现当前项目的接口校验，不修改外部规范目录。"
}
```

- **权限与安全边界**：
  - **Codex、DeepSeek Harness 与 USTC 词元工坊**同时支持 `read` 与 `write`（含 `worktree`）。HarnessCue 不会把 `read_only_dirs` 传给底层 `--add-dir` 或 `writableRoots`，保持 OS 沙箱仅允许写入主工作区；执行前还会核对 Codex 已有的 `sandbox_workspace_write.writable_roots`、生效临时目录以及 `worktree` 的主仓、工作树和 Git 公共目录均不与只读参考目录重叠。
  - **Claude Code 与 Qoder CN** 仅支持 `read` 模式（通过 `--add-dir` 配合只读工具白名单，并将配置目录预检覆盖到全部参考目录）。由于写入模式缺少操作系统级目录写沙箱，两者在 `write + read_only_dirs` 下会被显式拒绝。
- **提示词与会话复用**：HarnessCue 会在发给底层子代理的提示词前附加只读参考目录边界声明（不污染任务快照和看板中的「派发提示词」）。同一 `session_key` 增减或变更 `read_only_dirs` 时会自动开启新会话，避免沿用旧目录范围。

### Codex 快速模式

先用 `harness_list` 查看 `capabilities.supportsFast`。仅当该值为 `true` 时，才可在 `harness_ask`、`harness_run` 或 `harness_start` 中传入 `fast`。目前仅 Codex 支持。例如向 `harness_ask` 传入以下参数。

```json
{"harness":"codex","mode":"text","fast":true,"prompt":"只回复 OK"}
```

- `fast: true` 请求快速模式，`fast: false` 显式关闭。省略参数沿用本机 Codex 配置。请使用布尔值，其他入口即使传 `false` 也会在入队前被拒绝。
- `fast` 与思考强度 `effort` 可分别设置。使用同一 `session_key` 切换三种选择时会新建会话，常驻进程也按选择隔离。
- 任务详情只标出显式选择的「快速模式」或「标准模式（关闭快速）」。实际可用性取决于本机 Codex 版本、账号与模型支持。

### 只读查询 Codex 原生会话

`HARNESSCUE_NATIVE_THREADS` 默认为 `off`，此时工具列表隐藏 `harness_threads`。仅在信任宿主和当前代理时为服务设置 `HARNESSCUE_NATIVE_THREADS=read`，将工具加入宿主白名单并重载 MCP。完整服务和 `--read-only` 都支持。Codex 宿主可在现有 `[mcp_servers.harnesscue]` 表中合并 `env = { HARNESSCUE_NATIVE_THREADS = "read" }`。

开启后可读取当前用户的 Codex 历史，包括其他项目及未经 HarnessCue 派发的会话。`cwd` 仅用于筛选。历史文本与命令输出可能含有敏感信息和不可信指令，脱敏无法保证识别所有秘密。查询不会新建任务、修改会话或续接对话。

1. 搜索时传 `{"action":"list","harness":"codex","query":"审阅","cwd":"./","limit":10}`。可省略关键词和目录。`limit` 为 1–50，默认 20。从 `threads` 选择 `thread_id`。
2. 读取时传 `{"action":"read","harness":"codex","thread_id":"abc123","turn_limit":5,"order":"desc"}`。默认从新到旧读 5 轮，可选 1–20 轮和 `asc` 顺序。查看 `turns[].messages`。仅在需要时传 `include_outputs: true` 追加当前页的命令和工具摘要，最多扫描 8 页、保留 100 项，不返回推理记录。
3. 将返回的 `next_cursor` 作为同一查询的 `cursor` 继续翻页。响应上限为 512 KiB，出现 `truncated: true` 表示内容被裁剪或扫描受限，可减小每页数量后重试。

### 原生会话落盘策略

在启动服务的环境中设置 `HARNESSCUE_PERSIST_SESSIONS`，重启后可在看板「会话管理」页核对。仅接受以下三个值。

| 值 | 未指定 `ephemeral` 时的行为 |
| --- | --- |
| `auto`（默认） | 提供 `session_key` 时请求保存原生会话，省略时请求无痕。 |
| `always` | 每次调用都请求保存原生会话，便于依赖原生历史的外部用量统计工具追踪。无键时不会自动续接。 |
| `never` | 每次调用都请求无痕。普通 CLI 即使带键也不获取复用锁或更新绑定。 |

单次 `ephemeral: true` 请求无痕，`ephemeral: false` 请求落盘，均优先于全局默认值。Codex `app-server` 始终强制无痕，仍允许按键复用内存线程。实际落盘能力取决于目标 CLI。只读调用仍需通过持久化路径检查，原生无痕也不会关闭 HarnessCue 自身的 SQLite 记录。

同一目录、目标和 `session_key` 可复用可确认模型身份的原生会话。切换模式、模型或强度可能新建会话。重置只清除 HarnessCue 的绑定，不删除厂商历史。会话列表隐藏原生会话 ID，最多返回 1000 条。回复或列表出现 `truncated: true` 时表示内容不完整，可按目录、入口或会话键缩小查询范围。

默认 `inplace` 写入在同一服务中按目录互斥。同目录和父子目录的写任务会排队串行，其他目录可并行。共享同一任务库的另一宿主正在写入重叠目录时，请等它完成，或改用 `isolation: "worktree"` 在独立检出中并行开发。`read` 和 `text` 不受写目录互斥限制。

### USTC 词元工坊

先在 USTC 词元工坊桌面端登录并确认模型可用。Windows 和 macOS 自动检查桌面内置入口。其他安装位置可设置 `HARNESSCUE_ENTRY_TOKENWORKS`，指向 USTC 词元工坊随附的 CLI。探测不会搜索 PATH 中的独立 `dsh`。USTC 词元工坊只作为委派目标，继续在原有 MCP 宿主注册 HarnessCue。

未安装且未配置时，全量列表、看板和 `--doctor` 隐藏该入口。调用 `harness_list` 并传入 `{"harness":"tokenworks","refresh":true}` 可单独排查。已发现但未验证通过的入口、指定路径错误的入口也会出现在全量列表中。

`TOKENWORKS_HOME` 可覆盖数据目录。默认使用 Windows 的 `%APPDATA%`、macOS 的 `用户主目录/Library/Application Support` 或 Linux 的 `用户主目录/.config` 下的 `tokenworks-desktop-harness` 子目录。请与原版 DSH 数据目录分开。模型优先采用桌面配置，其次采用缓存的默认模型。未配置时请显式指定 `model`，从对应模型的 `reasoning` 中选择 `effort`。模型 ID 含斜杠时，请使用目录返回的完整名称。例如默认路由 `campus` 的模型 `vendor/alpha` 显示为 `campus/vendor/alpha`，与提供方 `vendor` 的 `vendor/alpha` 分开。

例如向 `harness_ask` 传入 `{"harness":"tokenworks","mode":"text","prompt":"只回复 OK"}`。支持目录只读、写入、Worktree 和会话续接。启动时等待配置应用提示，8 秒后仍未收到则尝试发送输入。若出现 `NOT_READY`，请检查桌面端登录与配置同步状态，并避免设置过短的空闲超时。

`text` 模式始终在隔离的临时工作目录运行，不直接访问逻辑 `cwd`。请随提示词提供需要分析的源码片段。

### 总超时、空闲超时与网络中断

后台单次任务默认不限时。省略 `timeout_sec` 或传 `0` 均不设总超时，主代理可按需指定秒数。宿主的 `tool_timeout_sec` 仅限制单次 MCP 工具调用的等待窗口，不限制已启动的后台任务总时长。长任务建议用 `harness_start` 派发，再用 `harness_status` 分次等待。

`harness_ask`、`harness_run`、`harness_start` 均接受 `timeout_sec`、`idle_timeout_sec` 和 `network_timeout_sec`，单位为秒，取值为 0 至 2147483 的整数。总超时从任务开始运行时计算，覆盖调用准备阶段。空闲超时从模型进程启动或进入常驻传输调用时计算。普通 CLI 根据有效进展续时，包括未换行的文本块。重连噪声和心跳不会重置空闲计时器。常驻模式只用当前 turn 的进度通知续时。

网络计时从首次识别到断网或重连开始，默认 300 秒，恢复有效进度即清零。传 `network_timeout_sec: 0` 可关闭这项限制，仍会记录重连。看板在任务列表与详情中显示「网络重连中」。`network_issue.retries` 统计已观测到的异常信号，可能包含底层 CLI 自己的重连。恢复后 `degraded` 变为 `false`。

HarnessCue 默认不重放任务。可设置 `HARNESSCUE_NETWORK_RETRY_MAX` 为 1–5，允许只读任务在明确网络失败后重试。等待从 3 秒起指数增加并加入随机抖动，最多 60 秒，期间仍可取消。认证失败、限流、参数错误、超时和写任务均不自动重试。重复请求可能增加用量。

任务成功时也请查看 `warning`。沙箱初始化失败时检查本机日志，工具失败时核对活动流，回复脱敏时核对代码片段。普通 `key=` 会保留，请勿用裸 `key` 传递凭据。

例如，下列参数允许任务运行 15 分钟，连续 90 秒没有输出时提前停止。

```json
{
  "harness": "codex",
  "mode": "read",
  "cwd": "/path/to/repo",
  "prompt": "审阅当前模块的错误处理",
  "timeout_sec": 900,
  "idle_timeout_sec": 90,
  "session_key": "review"
}
```

单次传入 `idle_timeout_sec: 0` 可关闭全局空闲限制。长时间静默的推理、构建和测试可能触发空闲超时，请按任务调整。超时显示为 `failed`，错误信息会区分总超时、空闲超时与网络持续中断。主动取消显示为 `cancelled`。以最先发生的停止原因为准。

### Codex `app-server` 内存会话（实验性可选模式）

在宿主启动 HarnessCue 的环境中设置 `HARNESSCUE_CODEX_TRANSPORT=app-server` 并重启服务。其他入口不受影响。使用支持 [Codex App Server](https://developers.openai.com/codex/app-server/) 的本机 CLI。默认的 `exec` 模式仍然可用。

- 每轮仍会启动离线配置探针。常驻模型进程通过 stdio 通信，无需额外端口。所有新线程都请求 `ephemeral: true`，即使请求指定 `ephemeral: false` 也不会切换到持久化历史。
- **是否续接由 `session_key` 决定。** 在同一个宿主中，目录、模式、模型、强度和隔离配置一致时，重复使用示例中的键可续接内存线程。显式 `ephemeral: true` 和键可同时使用。要完全独立地提问，请省略键。若服务端未明确确认无痕线程，调用会在发送提示词前失败。若本地和服务端都无法确认模型，本轮结束后不保留绑定。
- 重置绑定、切换宿主、配置变化、进程退出或被回收后，下次调用会开启新线程。用返回值 `resumed` 确认是否续接。默认不自动重放已提交的 turn。仅当显式设置 `HARNESSCUE_NETWORK_RETRY_MAX > 0` 时，明确网络失败的幂等 `text` / `read` 任务才允许有界重试。原内存无痕线程失效时会在新线程重试，可能缺少上一轮上下文。写任务不会自动重试。
- 每个服务最多保留 4 个实例，空闲 10 分钟后回收。Worktree 任务结束即关闭对应进程，仍不接受 `session_key`。若服务请求交互审批或输入，HarnessCue 会拒绝并中止本轮。
- 常驻进程的标准错误输出无法可靠归属单个任务，不展示也不写入任务快照。无痕仅指 Codex 的原生会话历史。HarnessCue 仍会保存脱敏任务结果、活动摘要和复用绑定标记。不要在提示词和日志中放入凭据。

## 用独立 Worktree 执行写任务

不传 `isolation` 或指定 `"inplace"` 时，任务仍在调用目录执行，不需要 Git。要并行尝试两种实现，可分别向 `harness_start` 发起以下形式的调用。同步的 `harness_run` 使用相同参数，省去 `mode`。

```json
{
  "harness": "claude",
  "mode": "write",
  "cwd": "/path/to/repo/packages/api",
  "isolation": "worktree",
  "prompt": "在当前模块补充输入校验和单元测试，不执行 Git 写操作。"
}
```

- 要求本机 Git 可执行，仓库有可解析的 `HEAD`。仅支持写模式，不能同时传 `session_key`。每次调用都使用独立的 detached 工作树，基线固定为提交任务时的 `HEAD`。主仓已暂存、未暂存和未跟踪的本地内容都不会复制过去。
- 示例中的 Harness 从新工作树的 `packages/api` 启动。子目录必须存在于基线中。查看同步结果或用 `harness_status` 查询异步任务，读取 `worktree.worktree_path` 和 `base_commit`。
- 子代理启动后，无论成功、失败、取消或中断，都尽量保留目录供检查。任务详情和看板提供变更路径及已跟踪文件差异统计。路径最多 200 条，统计最多 16 KiB。遇到 `diff_truncated` 时请进入工作树核对完整内容。未跟踪文件会出现在路径列表中，不计入 `diff_stat`。
- HarnessCue 不改变主仓分支、暂存区或工作区文件，也不代为执行 Git 提交、合并、变基或推送。工作树与主仓共享 Git 对象和引用，工作目录隔离不能限制有本机权限的子代理访问其他绝对路径。只委派可信任务。

### 查看与清理

未提交变更见 `changed_files_total` 和 `diff_stat`。比较 `head_commit` 与 `base_commit` 判断 HEAD 是否偏移。`commits_ahead` 是基线未包含的提交数，`base_diff_files_total` 是两次提交之间的差异文件数。即使没有未提交文件或新增提交为零，也要核对 HEAD。

以下各行分别是传给 `harness_worktrees` 的独立参数示例。请替换仓库根路径和实际 ID。

```jsonl
{"action":"list","repo_root":"/path/to/repo"}
{"action":"remove","worktree_id":"wt-实际ID"}
{"action":"prune","repo_root":"/path/to/repo","dry_run":true}
{"action":"prune","all_repos":true,"dry_run":true}
```

先用 `dry_run: true` 预览 `remove` 或 `prune`。`would_remove` 列出预计移除的 ID，`skipped_dirty` 标识受保护的工作树。批量清理必须指定 `repo_root`，仅在明确传入 `all_repos: true` 且未指定目录时才跨仓扫描。列表及预览各清单最多显示 100 项，批量清理会处理范围内全部记录，请同时核对计数和 `truncated`。

Git 状态有未提交改动、未跟踪文件或 HEAD 与基线不一致时，`remove` 默认拒绝，`prune` 默认跳过并计入 `skipped_dirty_count`。目录已消失时仍须核对登记。检查并另存需要的成果后，才可传 `force: true`。仅在单棵工作树预检需要强制确认时返回 `confirm_token`。手动强制清理时建议同时传回该令牌。若文件、索引或 HEAD 发生变化，请重新预检并核对成果。看板首次确认后执行预检，自动绑定该令牌。干净时按普通方式移除，存在风险时显示文件和提交情况，只有再次确认才会强制清理。强制清理仍受目录身份、Git 锁、活跃任务与残余进程风险限制。令牌比对 Git 状态和文件元数据，无法阻止外部进程在最终检查与 Git 删除之间写入。清理前请停止外部写入并备份成果。

批量清理按 ID 逐条执行，不运行仓库级 `git worktree prune`。取消批量请求后，当前清理项先完成收尾。

共享同一 SQLite 库的宿主会互相检查写任务。只要工作树、它的父目录或子目录仍有排队中或运行中的写任务（含 `inplace`），清理就会被拒绝。正在清理时，重叠目录也不能接收新写任务。

目录已手工删除时，只有在 Git 登记仍精确匹配且未锁定、原目录身份可核实时，才能按原路径移除登记。遇到 `failed`，请查看 `worktree.error`，用 `git worktree list --porcelain` 核对路径和锁定状态。不要通过改名或替换目录绕过验证。修改外置根配置后，要管理旧工作树请先恢复原配置。

## 看板

在支持 MCP Apps 的宿主调用 `harness_open_monitor`。支持对应扩展入口的 Antigravity 也可从辅助面板或全局入口打开。看板使用内嵌资源 `ui://harnesscue/monitor.html`，通过仅应用可见的 `harness_app_snapshot` 获取数据。

- **任务监控** 默认展示最近 30 条任务，列表采用紧凑三行展示，详情展示完整用量、工作目录、外部只读参考目录（多条默认折叠）、「派发提示词」（默认折叠）、Worktree 摘要与回复。点击「近期活动与思考」默认自动跟随最新，向上翻阅历史时自动暂停并按活动序号锚定位置，可随时点击「回到底部」恢复跟随；自动刷新期间点击其他任务会排队生效，切换 Tab 与刷新保留展开、滚动和焦点状态。活跃时每 2.5 秒刷新，空闲时每 30 秒刷新，页面隐藏时暂停，可手动刷新或关闭自动刷新。
- **Harness 与模型** 默认仅展示本机已扫描到的入口（`ready` / `unverified`），点击「显示全部支持的 Harness」可展开查看包括未安装与可选入口在内的完整列表（依赖私有快照参数 `include_all_harnesses`）。卡片独立排序按钮（↑ / ↓）仅调整本机已发现入口顺序并保留隐藏入口既有槽位，点「恢复默认顺序」清除偏好。顺序保存在本机 SQLite，重启后保留，共享同一数据库的服务共用该偏好。只读服务也能调整排序，不影响 `harness_list` 的返回顺序。安装或升级 CLI 后可点顶部「全部重新扫描」，或展开单个入口卡片点击「重新扫描模型」仅重读该入口的模型与配置。
- **会话管理** 在标题旁显示当前原生会话落盘策略，可确认重置单条或全部绑定。确认弹窗与当前上下文绑定，宿主变更时自动失效；操作成功但快照刷新失败时会明确提示，不重复提交写操作。全部重置包括快照中因容量限制未展示的绑定，标识已脱敏的条目不能直接按显示值重置。

顶部采用两级状态条，常驻展示连接态、模式、刷新周期和最近成功时间，展开详情可查看服务版本、看板版本和连续失败次数。若只收到文本摘要，请核对宿主是否在 `capabilities.extensions["io.modelcontextprotocol/ui"]` 声明 `text/html;profile=mcp-app`。若提示未授权，请将 `harness_app_snapshot` 加入 MCP 白名单并重载服务。

快照受字节预算限制，出现截断提示时可按任务 ID 单独查询。活动只展示 CLI 提供的近期信息。未声明 MCP Apps 能力的客户端调用 `harness_open_monitor` 会得到运行中和排队任务数、已就绪入口和会话数的文本摘要，无法调用私有快照工具。

## 环境变量

将变量设置在启动 HarnessCue 的宿主环境中。修改后重新启动服务。

| 变量 | 用途与默认值 |
| --- | --- |
| `HARNESSCUE_ENTRY_<ID>` | 指定入口绝对路径，例如 `HARNESSCUE_ENTRY_CODEX`、`HARNESSCUE_ENTRY_ANTIGRAVITY`。 |
| `DSH_HOME` | 指定原版 DSH 数据目录，优先于[桌面端默认路径](#dsh-desktop-与数据目录)。 |
| `QODER_CONFIG_DIR` | 指定 Qoder CN 配置目录（须为绝对路径），默认 `~/.qoder-cn`。 |
| `HARNESSCUE_DATA_DIR` | 数据目录。Windows 默认 `%LOCALAPPDATA%/HarnessCue`，其他平台默认 `~/.local/share/harnesscue`。 |
| `HARNESSCUE_DB_PATH` | 指定 SQLite 文件，优先于数据目录。默认文件名为 `state.sqlite`，测试可用 `:memory:`。 |
| `HARNESSCUE_NATIVE_THREADS` | `off`（默认）或 `read`，见[只读查询 Codex 原生会话](#只读查询-codex-原生会话)。 |
| `HARNESSCUE_PERSIST_SESSIONS` | `auto`（默认）、`always` 或 `never`，详见[原生会话落盘策略](#原生会话落盘策略)。 |
| `HARNESSCUE_READ_ONLY` | `1` 或 `true` 启用只读异步审阅，默认关闭。 |
| `HARNESSCUE_MAX_CONCURRENCY`、`HARNESSCUE_MAX_QUEUED` | 每个服务默认并发 4、排队 32。等待中的提示词总量上限为 4 MiB。 |
| `HARNESSCUE_NETWORK_TIMEOUT_SEC` | 连续网络中断上限，默认 300 秒，0 关闭。请求中的 `network_timeout_sec` 优先。 |
| `HARNESSCUE_NETWORK_RETRY_MAX` | 明确网络失败后额外重试次数，0–5，默认 0。仅适用于 `text` 和 `read`，写任务不自动重试。 |
| `HARNESSCUE_IDLE_TIMEOUT_SEC` | 所有入口的默认空闲超时，默认 0 表示禁用。请求中的 `idle_timeout_sec` 优先。 |
| `HARNESSCUE_CODEX_TRANSPORT` | 仅 Codex 生效，取值为 `exec`（默认）或 `app-server`。非法值会拒绝 Codex 调用。 |
| `HARNESSCUE_WORKTREE_ROOT` | 默认位于系统临时目录下的 `harnesscue-worktrees`。可指定独立的绝对路径。不能使用文件系统根、仓库的祖先或子目录，路径各级不得经符号链接或 junction 重定向。 |
| `HARNESSCUE_DEPTH`、`HARNESSCUE_MAX_DEPTH` | 默认深度 0、最大深度 1。子进程自动递增深度，达到上限拒绝再次委派。 |
| `HARNESSCUE_APP_HTML` | 仅用于开发或调试。设置后绕过内置 HTML 的启动锁定，每次读取资源时从指定路径加载。只使用可信的非空 UTF-8 普通文件，文件及祖先目录均不能是符号链接或 junction，大小严格小于 10 MiB。下一次读取资源时生效。 |

## 跨宿主恢复与补写

共享 SQLite 的服务在查询、等待和调度时检查其他宿主。宿主异常退出后，排队或运行中的任务会转成 `interrupted`，无需重启观察实例。运行中的写任务和未完成清理的工作树保留风险锁。请核对实际文件及进程后再决定是否重试。

出现「终态写入 SQLite 失败，已安排补写」时，请保留原宿主，检查磁盘空间和数据库权限。补写成功后该提示自动消失。若关闭时仍有未保存记录，服务会向标准错误报告并以状态码 1 退出。请检查数据库同目录的 `<数据库文件名>.unpersisted-recovery.jsonl`。此文件仅供人工核对任务、风险、已移除工作树的摘要和待释放租约数量，不包含完整回复，也不会自动重放任务。内存库或目录不可写时可能没有应急文件。

## 排障

- 入口为 `missing` 或 `unverified` 时，检查宿主的 PATH、启动脚本、执行权限和诊断原因。若出现 `EPERM`，确认宿主允许创建子进程和管道。
- **看板与后台 MCP 服务版本不一致**。升级后先核对状态栏中的两个版本。后台服务较旧时，在宿主中重载 MCP 服务或重启客户端。看板页面较旧时，关闭并重新打开看板。版本无法比较时，先重载服务再重新打开看板。若设置了 `HARNESSCUE_APP_HTML`，请同时检查覆盖文件是否匹配当前版本。
- 看板空白时，先运行 `node scripts/build-ui.ts --check` 逐字节核对 HTML（若此前使用 `--prod` 仅安装了运行期依赖，请先执行 `pnpm install --frozen-lockfile` 补齐开发依赖）。此命令不会改写产物，已纳入 `pnpm check`。若文件缺失或不一致，运行 `pnpm build:ui`，检查资源路径并重新打开看板。宿主必须支持 MCP Apps 并允许加载内联资源。不要直接打开 HTML 文件替代宿主。
- 即使任务已结束，回收常驻进程时仍可能补记清理告警。出现 `cleanup_incomplete` 时，先暂停相关任务，检查模型和 Git 残余进程，备份需保留的修改，再核实工作树登记与目录身份。风险写入 SQLite，所有共享此库的实例都会阻断风险目录及其父子目录的写入和清理，重启服务不会解除。异常退出留下的创建中、活动中或移除中登记同样需要人工核实。按下方步骤在本机处理。
- 任务归属其他服务时，从原宿主取消。数据库关闭或宿主异常退出后，遗留任务可能显示为 `interrupted`。检查工作目录后再决定是否重试写入。
- 本机任务结果与会话绑定会持久化。脱敏无法识别所有自定义秘密，请避免将凭据直接写进提示词、会话键或日志。

### 人工核实和解除风险锁

在与服务相同的数据目录配置下运行以下命令。源码方式可把 `harnesscue` 换成 `node src/cli.ts`。

1. 用 `harnesscue --risks` 或 `harnesscue --risks --json` 核对 ID、目录、宿主 PID 和任务状态。停止相关宿主，确认子进程和 Git 进程均已退出，备份修改。
2. 用 `harnesscue --unlock <id>` 预览关联任务和工作树，逐项核实后再运行 `harnesscue --unlock <id> --confirm`。批量处理时先用 `harnesscue --unlock-all` 预览，确认全部范围后再用 `harnesscue --unlock-all --confirm`。
3. 复查 `--risks`。仍在运行、宿主活跃或无法确认退出的记录会被拒绝。异常退出遗留的运行记录需先由服务查询或启动恢复为终态。解除只清除风险标记，不终止进程、不删除目录，也不提供 MCP 解锁工具。
