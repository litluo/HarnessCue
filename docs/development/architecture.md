# 技术栈与架构

> 类型：开发规范
> 状态：有效
> 维护人：litluo
> 创建：2026-12-29
> 更新：2026-12-29
> 关联：[产品概览与边界](../requirements/overview.md)、[演进定位与后续规划](roadmap.md)
> 工作状态：待审阅

本页描述 HarnessCue 的预期技术栈、模块划分与关键设计约束。

## 技术栈选型

- **运行时**：Node.js `>= 24.22.1`，直接运行 TypeScript（零打包构建启动）并使用内置 `node:sqlite` 与 `node:test`。
- **外部依赖**：尽量保持极简，仅保留解析各 Harness 本机配置文件所需的轻量依赖（如 `smol-toml` 与 `yaml`），MCP 协议层保持零外部框架依赖。
- **传输协议**：使用标准 `stdio` 传输（兼容 MCP `2025-03-26` 与 `2024-11-05`，支持 `notifications/cancelled` 请求取消），由宿主客户端直接拉起并管理生命周期。支持 MCP Apps 的宿主可加载内嵌看板。

## 规划源码布局

```text
src/
├── cli.ts                  # CLI 入口（stdio MCP 服务、--doctor 诊断、配置片段生成）
├── contracts/              # Harness 能力、工具入参/出参、任务与会话类型契约
├── adapters/               # 5 家 Harness 适配器（codex / claude / dsh / antigravity / copilot）
│   ├── registry.ts         # 适配器注册表
│   ├── types.ts            # 统一 HarnessAdapter 接口与能力声明
│   ├── shared.ts           # 共用环境与输出解析辅助
│   ├── activity.ts         # 流式思考链/活动解析与敏感信息脱敏
│   └── usage.ts            # 各家 Token 用量归一化提取
├── harnesses/              # 本机入口探测（PATH / Desktop 内置 / Appx）、模型与思考强度缓存
├── runner/                 # 子进程调度、并发任务池、进程树终止、递归深度熔断、可选临时 Worktree
├── storage/                # SQLite 存储（tasks、sessions、worktrees）
├── ui/                     # MCP Apps 内嵌看板与打包产物
└── mcp/                    # JSON-RPC、参数校验、9 个模型工具与 1 个 App 私有工具
test/                       # 单元测试与统一 Adapter 契约测试集（Conformance Harness）
```

## 关键机制设计

### 1. 统一 Adapter 契约与可测试性

各家 Harness 的探测路径、版本解析、模型目录、思考强度参数、流式 JSON 解析、原生会话 ID 提取与防递归启动参数全部收口在 `src/adapters/` 内，对外暴露统一 `HarnessAdapter` 接口。通过共享的契约测试套件校验各适配器在正常输出、超时、取消、缺失会话与异常退出时的行为一致性。

### 2. 双层防递归隔离

1. **子代理侧禁外呼 MCP**：沿用各 Harness 的原生禁用手段（如 Codex 离线 `config/read` 逐项禁用已配置 MCP、Claude Code `--strict-mcp-config`、DSH 隔离临时 `DSH_HOME`、Antigravity `--disable-slash-commands --settings`、Copilot `--deny-tool=*`）。
2. **进程环境变量熔断**：拉起子进程时注入并递增 `HARNESSCUE_DEPTH`；MCP 服务端在接收到委派调用时检测当前深度，超过允许阈值（默认 `1`）直接返回明确错误，杜绝隐式套娃。

### 3. 轻量持久化与无守护进程运行

- 异步任务（`harness_start` / `harness_status` / `harness_cancel`）与跨轮会话映射（`session_key → nativeSessionId`）落盘至本机轻量 SQLite（默认位于用户数据目录或 `HARNESSCUE_DATA_DIR`）。
- 进程优雅退出或收到取消信号时，统一终止活动子进程树并将未完成任务标记为已中断，避免 Windows 下残留孤儿进程。

### 4. 可选非侵入式 Worktree

默认 `inplace` 路径不调用 Git。仅 `harness_run` 和写模式的 `harness_start` 可以指定 `isolation: "worktree"`，且不能传 `session_key`。

1. **入队前**由 `runner/worktree.ts` 解析调用目录、仓库根和当前 `HEAD`，保存子路径和不可变基线。外置根默认是系统临时目录下的 `harnesscue-worktrees`，可用 `HARNESSCUE_WORKTREE_ROOT` 指定。拒绝文件系统根、与仓库双向包含的目录及链接重定向。
2. **取得并发槽位后**先向 SQLite 的 `worktrees` 登记任务、实例、目录和基线，再通过 `git worktree add --detach` 创建独立检出。目录不包含主仓未提交的变化。目录探测、适配器预检和模型执行使用映射后的子路径。排队取消不创建目录，模型进程未启动的准备失败会尝试回收。
3. **任务结束时**在独立检出内读取 `git status --porcelain=v1 -z` 和 `git diff --numstat -z HEAD`，对完整路径脱敏后再格式化并裁剪统计。任务和工作树终态在同一短事务提交，共用失败重试和退避补写。Git 进程采用非交互环境，禁用可选锁和仓库钩子。默认使用内存管道。Windows 拒绝建立管道时，仅允许在已核实位于仓库外的私有目录中重定向输出。异步命令支持取消、超时和整树终止。
4. **跨宿主互斥**使用 `tasks.effective_cwd` 登记实际写入目录。写入准入与清理占位各自使用 `BEGIN IMMEDIATE`，检查目录双向包含后再写入。清理期间持有 `removing` 登记，不跨 Git 命令持有数据库事务。整树退出未确认时，持久化风险会阻断所有共享宿主的重叠写入及清理。
5. **管理与恢复**通过 `harness_worktrees` 执行 `list`、`remove`、`prune`。逐条核对外置根、原目录身份、Git 工作树列表、锁和管理目录反向指针，只移除指定登记。批量操作按游标分批并在每次占位前检查请求取消。失效宿主遗留的非终态工作树保留已有摘要，标记为需人工核实，不自动删除。详见[使用指南](../guide/user-guide.md)。

管理器只负责独立检出、状态读取和显式清理。**不执行 `git commit`、`git merge`、`git rebase` 或 `git push`，不切换主仓分支，不写主仓索引和工作区文件。** Git 的工作树登记元数据由 Git 自身维护。独立检出共享 Git 对象库和引用，不提供操作系统级安全边界。
