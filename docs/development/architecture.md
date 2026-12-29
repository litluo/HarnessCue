# 技术栈与架构

> 类型：开发规范
> 状态：有效
> 维护人：litluo
> 创建：2026-12-29
> 更新：2026-12-29
> 关联：[产品概览与边界](../requirements/overview.md)、[演进定位与后续规划](roadmap.md)
> 工作状态：已审阅

本页描述 HarnessCue 的预期技术栈、模块划分与关键设计约束。

## 技术栈选型

- **运行时**：Node.js `>= 24.22.1`，直接运行 TypeScript（零打包构建启动）并使用内置 `node:sqlite` 与 `node:test`。
- **外部依赖**：尽量保持极简，仅保留解析各 Harness 本机配置文件所需的轻量依赖（如 `smol-toml` 与 `yaml`），MCP 协议层保持零外部框架依赖。
- **传输协议**：MVP 优先提供标准 `stdio` 传输（兼容 MCP `2025-03-26` 与 `2024-11-05`，支持 `notifications/cancelled` 请求取消），由宿主客户端直接拉起并管理生命周期；后续按需扩展 Streamable HTTP 或 MCP Apps 视图。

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
├── storage/                # 极简 SQLite 存储（仅 tasks 与 sessions 两张表）
└── mcp/                    # JSON-RPC 协议分发、JSON Schema 参数校验与 7 个工具处理器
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

- 默认直接在调用方传入的 `cwd` 执行，零 Git 介入。
- 当调用方显式请求 `isolation: "worktree"` 时，在主仓外置临时目录创建 detached worktree 供子代理修改；任务结束后汇总 `git status --short` 与 `git diff --stat` 及工作树路径返回，**不执行 `git commit`、`git merge` 或 `git push`**。
