# 技术栈与架构

> 类型：开发规范
> 状态：有效
> 维护人：litluo
> 创建：2026-12-29
> 更新：2026-12-31
> 关联：[产品概览与边界](../requirements/overview.md)、[演进定位与后续规划](roadmap.md)
> 工作状态：待审阅

本页描述 HarnessCue 的预期技术栈、模块划分与关键设计约束。

## 技术栈选型

- **运行时**：Node.js `>= 24.22.1`，直接运行 TypeScript（零打包构建启动）并使用内置 `node:sqlite` 与 `node:test`。
- **外部依赖**：尽量保持极简，仅保留解析各 Harness 本机配置文件所需的轻量依赖（如 `smol-toml` 与 `yaml`），MCP 协议层保持零外部框架依赖。
- **传输协议**：使用标准 `stdio` 传输（兼容 MCP `2025-03-26` 与 `2024-11-05`，支持 `notifications/cancelled` 请求取消），由宿主客户端直接拉起并管理生命周期。支持 MCP Apps 的宿主可加载内嵌看板。

GitHub Actions 在面向 `main`、`dev` 的推送及所有拉取请求上执行冻结安装、`pnpm check` 和 `pnpm test`，覆盖 Ubuntu、macOS 和 Windows。

## 源码布局

```text
src/
├── cli.ts                  # CLI 入口（stdio MCP 服务、--doctor 诊断、配置片段生成）
├── config/                 # 客户端配置生成与只读注册诊断
├── contracts/              # Harness 能力、工具入参/出参、任务与会话类型契约
├── adapters/               # Harness 适配器（含可选的 tokenworks）
│   ├── registry.ts         # 适配器注册表
│   ├── types.ts            # 统一 HarnessAdapter 接口与能力声明
│   ├── shared.ts           # 共用环境与输出解析辅助
│   ├── activity.ts         # 流式思考链/活动解析与敏感信息脱敏
│   └── usage.ts            # 各家 Token 用量归一化提取
├── harnesses/              # 本机入口探测（PATH / Desktop 内置 / Appx）、模型与思考强度缓存
├── runner/                 # 子进程调度、并发任务池、进程树终止、递归深度熔断、可选临时 Worktree
├── storage/                # SQLite 存储（tasks、sessions、worktrees）
├── ui/                     # MCP Apps 内嵌看板与打包产物
└── mcp/                    # JSON-RPC、参数校验、9 个默认模型工具、1 个可选历史查询工具与 1 个 App 私有工具
test/                       # 单元测试与统一 Adapter 契约测试集（Conformance Harness）
```

## 关键机制设计

### 1. 统一 Adapter 契约与可测试性

各家 Harness 的探测路径、版本解析、模型目录、思考强度参数、流式 JSON 解析、原生会话 ID 提取与防递归启动参数全部收口在 `src/adapters/` 内，对外暴露统一 `HarnessAdapter` 接口。通过共享的契约测试套件校验各适配器在正常输出、超时、取消、缺失会话与异常退出时的行为一致性。

MCP Schema 将异步写入限定为显式 `mode: "write"` 和 `cwd`。Runner 统一解析 `harness_ask` 和 `harness_start` 的默认模式，保留参数是否省略的信息。显式 `read` 需要授权才可降级，隐式 `read` 默认兼容降级。任务记录和启动回执共享实际模式与告警。

`--doctor --client` 仅读取本机配置、检查文件和看板资源，不启动注册命令。看板快照携带 `serverVersion`。宿主未声明 Apps 能力时仅返回文本诊断，已连接但快照工具未获授权时由看板提示白名单设置。

适配器通过 `optional` 声明按需可见。全量探测与 Runner 汇总共用可见性判断，保留单入口缓存和显式查询结果。MCP 工具目标枚举来自 `harnessNames`，客户端模板单独使用 `ClientId`。

USTC 词元工坊复用 DSH 的入口验证、工作区环境检查、隔离补丁、事件解析和会话协议。离线目录探针使用临时 `DSH_HOME` 与 `tw` profile。执行时只复制指定认证和配置缓存，禁用桌面外联插件，保留配置引导所需的桌面服务。`stdinReady` 在匹配 stdout 完整行或达到兜底时间后仅发送一次输入，取消或提前退出时清除定时器。

### 2. 双层防递归隔离

1. **子代理侧禁外呼 MCP**：沿用各 Harness 的原生禁用手段（如 Codex 离线 `config/read` 逐项禁用已配置 MCP、Claude Code `--strict-mcp-config`、DSH 隔离临时 `DSH_HOME`、Antigravity `--disable-slash-commands --settings`、Copilot `--deny-tool=*`）。
2. **进程环境变量熔断**：拉起子进程时注入并递增 `HARNESSCUE_DEPTH`；MCP 服务端在接收到委派调用时检测当前深度，超过允许阈值（默认 `1`）直接返回明确错误，杜绝隐式套娃。

### 3. 轻量持久化与无守护进程运行

- 异步任务（`harness_start` / `harness_status` / `harness_cancel`）与跨轮会话映射（`session_key → nativeSessionId`）落盘至本机轻量 SQLite（默认位于用户数据目录或 `HARNESSCUE_DATA_DIR`）。
- 进程优雅退出或收到取消信号时，统一终止活动子进程树并将未完成任务标记为已中断，避免 Windows 下残留孤儿进程。

普通状态查询优先读取 SQLite 的 `preview`。仅单查提供 `reply_offset` 或 `reply_length` 时读取完整 `snapshot`，先脱敏，再按 Unicode 码点切片。分页计算包含 JSON 文本转义开销，按 512 KiB 预算缩短回复，按实际返回量判断是否还有后续内容。

默认 `inplace` 写任务以规范化的 `effective_cwd` 判定目录重叠。相同目录或父子目录在同一 Runner 内排队串行，调度器可跳过等待项运行其他目录的任务。准入和转为 `running` 时都在 SQLite `BEGIN IMMEDIATE` 事务内检查其他宿主的运行中写任务，冲突即拒绝。只读任务不占写目录，同仓独立 Worktree 可并行。

`--risks` 和未确认的 `--unlock`、`--unlock-all` 只读打开任务库，不触发启动恢复。带 `--confirm` 时在同一短事务核对关联任务和工作树的终态及宿主存活情况，仅对已结束且宿主已退出的记录清除风险标记。这些操作只在本地 CLI 提供。

Runner 保留原始输入用于执行，在任务 JSON 中只放入脱敏预览。Storage 写入时再次校验，预览与回复共用 16,384 码点上限，旧快照无需迁移。`boundedTasks` 和看板列表均删除 `prompt`。选中详情单独读取快照，按结构化内容和转义文本合计 132 KiB 裁剪，优先保留近期活动。

### 4. 可选非侵入式 Worktree

默认 `inplace` 路径不调用 Git。仅 `harness_run` 和写模式的 `harness_start` 可以指定 `isolation: "worktree"`，且不能传 `session_key`。

1. **入队前**由 `runner/worktree.ts` 解析调用目录、仓库根和当前 `HEAD`，保存子路径和不可变基线。外置根默认是系统临时目录下的 `harnesscue-worktrees`，可用 `HARNESSCUE_WORKTREE_ROOT` 指定。拒绝文件系统根、与仓库双向包含的目录及链接重定向。
2. **取得并发槽位后**先向 SQLite 的 `worktrees` 登记任务、实例、目录和基线，再通过 `git worktree add --detach` 创建独立检出。目录不包含主仓未提交的变化。目录探测、适配器预检和模型执行使用映射后的子路径。排队取消不创建目录，模型进程未启动的准备失败会尝试回收。
3. **任务结束时**在独立检出内读取 `git status --porcelain=v1 -z` 和 `git diff --numstat -z HEAD`，对完整路径脱敏后再格式化并裁剪统计。另取完整 HEAD，按固定的基线与 HEAD 哈希用 `rev-list --count` 和 `diff --name-only -z` 统计新增提交与净变更文件数。任务和工作树终态在同一短事务提交，共用失败重试和退避补写。Git 进程采用非交互环境，禁用可选锁和仓库钩子。默认使用内存管道。Windows 拒绝建立管道时，仅允许在已核实位于仓库外的私有目录中重定向输出。异步命令支持取消、超时和整树终止。
4. **跨宿主互斥**使用 `tasks.effective_cwd` 登记实际写入目录。写入准入与清理占位各自使用 `BEGIN IMMEDIATE`，检查目录双向包含后再写入。清理期间持有 `removing` 登记，不跨 Git 命令持有数据库事务。整树退出未确认时，持久化风险会阻断所有共享宿主的重叠写入及清理。
5. **管理与恢复**通过 `harness_worktrees` 执行 `list`、`remove`、`prune`。逐条核对外置根、原目录身份、Git 工作树列表、锁和管理目录反向指针，只移除指定登记。`prune` 必须指定 `repo_root` 或 `all_repos: true`。`dry_run` 只预览。看板单删先预检，对有风险的现存目录刷新摘要，二次确认后才传 `force: true`。实际移除前重新读取 Git 状态和 HEAD。存在未提交改动、未跟踪文件或 HEAD 偏移时，默认拒绝单删、批量跳过，只有明确的 `force: true` 才允许丢弃成果。批量操作按游标分批并在每次占位前检查请求取消。失效宿主遗留的非终态工作树保留已有摘要，标记为需人工核实，不自动删除。详见[使用指南](../guide/user-guide.md)。

管理器只负责独立检出、状态读取和显式清理。**不执行 `git commit`、`git merge`、`git rebase` 或 `git push`，不切换主仓分支，不写主仓索引和工作区文件。** Git 的工作树登记元数据由 Git 自身维护。独立检出共享 Git 对象库和引用，不提供操作系统级安全边界。

### 5. 空闲检测与停止原因

`runner/environment.ts` 在准入时解析 `idle_timeout_sec`，未提供时取 `HARNESSCUE_IDLE_TIMEOUT_SEC`，默认 0。单次显式 0 可关闭默认值。三个超时参数都以秒为单位，上限为 2147483。

Runner 分别维护总时长、空闲与连续网络中断计时器。仅当 `timeout_sec` 为正数时设置总计时器，从出队开始计时，空闲计时只覆盖模型调用。普通 CLI 在启动、收到有效进展或未换行的普通文本块时续时。重连信号不续空闲计时，心跳和无进展的重试通知也不解除网络降级。常驻传输在调用启动时计时，按当前线程和 turn 的通知续时，不使用其他 turn 的事件或后台日志续时。取消、服务关闭、总超时、网络超时和空闲超时竞争同一停止原因，首个触发者清除计时器并中止调用。超时记录为 `failed` 并给出不同的诊断。

首次网络异常设置 `network_issue.degraded` 和 `since`，按 `network_timeout_sec` 或 `HARNESSCUE_NETWORK_TIMEOUT_SEC` 启动计时（默认 300 秒，0 关闭）。重复信号只更新观测次数和脱敏摘要。Codex 的 `willRetry` 错误也接入此路径。有效进展解除降级，任务仍沿用六种状态。只有明确的网络失败才允许只读重试，次数由 `HARNESSCUE_NETWORK_RETRY_MAX` 控制（默认 0，上限 5）。退避等待响应取消与总超时。

最终回复在完整拼接后统计脱敏替换，已有遮盖标记不计数。Runner 独立于近期活动窗口累计工具失败次数，成功时合并沙箱、工具与脱敏告警。

### 6. Codex 快速模式与常驻传输

Runner 在准入及执行时检查 `supportsFast`。Codex 的 `exec`、`exec resume`、离线探针和常驻服务共用 `fastFlags`。开启时传入 `-c features.fast_mode=true -c service_tier=fast`，关闭时传入 `-c features.fast_mode=false -c service_tier=default`，省略时不覆盖这两项。显式关闭时，若离线配置或线程启动响应仍报告 `fast` 或 `priority`，则在提交提示词前拒绝调用。请求值进入任务和会话快照、配置指纹、进程池签名与线程复用条件。旧记录中缺失的字段按省略处理。

`HARNESSCUE_CODEX_TRANSPORT` 默认使用 `exec`，仅 Codex 可选实验性 `app-server`。协议见 [Codex App Server](https://developers.openai.com/codex/app-server/)。每个 Runner 管理自己的进程池，生命周期随宿主结束。

1. **准入与复核**。每轮由 `codex.ts` 读取本机、项目、平台及缓存云策略，在离线探针中调用 `config/read`，逐项禁用 MCP 并核对配置指纹和实际模型档位。常驻传输只接受完成探针后生成的启动参数。启动或复用前以及提交提示词前再次复核配置。两种传输共享禁用特性、沙箱、审批和深度限制。
2. **进程隔离**。`runner/codex-pool.ts` 比较二进制文件身份、工作目录、模式、配置与覆盖参数指纹和子进程环境指纹。单个实例独占执行一轮。容量为 4，优先回收最久未用的空闲实例，全部忙时等待可用槽位。空闲 10 分钟或累计创建 64 个线程后回收实例。Worktree 任务在差异汇总前释放进程和临时目录。
3. **无痕续接**。stdio JSON-RPC 完成 `initialize` 和 `initialized` 后，用 `thread/start` 显式请求 `ephemeral: true`。仅在响应明确包含布尔值 `thread.ephemeral === true` 时提交提示词。若本地未解析出模型和强度，则使用 `thread/start` 返回的有效 `model` 和 `reasoningEffort` 补充身份。未知模型不建立复用绑定。实际线程 ID 只保存在实例内存中。SQLite 的 `sessions` 表记录随机绑定标记、传输类型、选择参数及租约版本。仅前一轮绑定和当前世代均匹配时复用本实例的线程。提交 `turn/start` 前复核租约，重置后失效的调用不能恢复旧绑定。无键时每轮新建线程。常驻模式不走 exec 的缺失会话重试。
4. **输出与停止**。`adapters/codex-appserver.ts` 负责分帧、请求关联和终态判定，`codex-events.ts` 处理增量脱敏与用量。单帧上限 1 MiB，每轮 stdout 8 MiB。常驻进程的 stderr 只执行进程级 1 MiB 累计限制，无论进程是否空闲都不发送给任务或写入活动快照。进度通知按线程、turn 和有效载荷判断，计划和差异等未展示的进度也可续时。回答按消息 ID 去重，拼接部分回答和最终回答后统一脱敏，排除过程说明。只接受匹配的 `turn/completed` 且状态为 `completed`。审批请求直接返回拒绝，其他线程或旧 turn 的请求不影响当前执行。协议错误或异常断连销毁实例与线程映射。运行中取消先发送 `turn/interrupt`，仅收到请求应答不足以判定中断完成。超过 2 秒仍无中断终态则执行 `stopTree`。所有回收路径均保留最近写入范围。即使任务已结束或临时目录清理失败，无法确认整树退出的告警也会写回原任务及关联工作树，并阻止重叠写入与删除。

### 7. Codex 原生会话只读查询

`HARNESSCUE_NATIVE_THREADS` 仅接受 `off`（默认）和 `read`。关闭时不注册工具，强制调用返回 `-32602`。开启时复用入口发现，通过 `childEnvironment()` 启动独立的短生命周期 app-server。启动前枚举配置中的 MCP 服务，除 `-c mcp_servers={}` 外还逐名设置 `enabled=false`，并禁用 plugins 和 apps。初始化后先用 `config/read` 核验生效配置，无法确认全部禁用时终止查询。复核通过后只发出 `thread/list`、`thread/read`、`thread/turns/list` 和可选的 `thread/items/list` 请求，交互请求统一拒绝。单帧 8 MiB、累计标准输出 32 MiB、标准错误 1 MiB，查询限时 30 秒，完成或取消后调用 `stopTree`。

结果仅映射允许的字段，过滤非本页轮次与推理项，并遮盖文本中的线程文件路径和仓库远端地址。按 JSON-RPC 转义开销控制在 512 KiB 内，缩短文本后仍超限时拒绝整页，避免游标跳过记录。查询结果不写入任务和绑定表。
