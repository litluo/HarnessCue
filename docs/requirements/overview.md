# 产品概览与边界

> 类型：需求文档
> 状态：有效
> 维护人：litluo
> 创建：2026-12-29
> 更新：2026-12-30
> 关联：[文档导航](../README.md)、[技术栈与架构](../development/architecture.md)、[演进定位与后续规划](../development/roadmap.md)
> 工作状态：已审阅

本页定义 HarnessCue 的产品定位、核心工具面与明确边界。

## 定位与使用场景

开发者在日常编码时往往固定使用某一个顺手的主力客户端（例如 Antigravity、Codex Desktop、Claude Code 或 DeepSeek Harness），同时又希望在特定子任务上借助其他本机已订阅的 Harness——例如让擅长深度推理的代理做独立代码审阅、让低成本模型做批量排查、或并行派发两个子任务做不同模块的原型实现。

HarnessCue 将多 Harness 的本机入口探测、模型与思考强度解析、防递归隔离、流式进度追踪与会话复用抽离为一个轻量 MCP 服务。用户只需在主力 Harness 中注册 HarnessCue，即可按需把其他 Harness 作为子代理调用，而无需切换到新的项目管理平台。

## 核心 MCP 工具面

模型可见 9 个工具。支持 MCP Apps 的宿主另有 1 个仅供 App 调用的快照工具。

| 工具名 | 性质 | 职责 |
| --- | --- | --- |
| `harness_list` | 只读 | 探测并返回本机可见的 Harness、版本、可用模型列表与支持的思考强度档位。 |
| `harness_ask` | 只读同步 | 在受控只读模式（`workspace-read` 或隔离 `text`）下发起代码审阅、架构分析或问答，禁止修改工作区文件。 |
| `harness_run` | 写入同步 | 在指定目录（或可选临时 Worktree）同步执行有副作用的开发任务，返回结果、耗时与 Token 统计。仅 Worktree 模式附带差异摘要，原地模式不计算差异。 |
| `harness_start` | 异步 | 在后台异步启动长耗时任务并立即返回 `task_id`、`requested_mode`、`effective_mode`，支持一次并行派发多个不同 Harness。 |
| `harness_status` | 只读 | 查询单个或多个后台任务的状态、阶段进展摘要、耗时、用量与最终结果，支持轻量等待（`wait_ms`）和单任务长回复分段读取。 |
| `harness_cancel` | 控制 | 取消排队任务或请求终止运行中的进程树。取消不直接删除工作树，已开始开发的目录保留供检查。 |
| `harness_sessions` | 管理 | 查看、复用或重置按 `session_key` 绑定的原生会话句柄，支持多轮上下文续接并避免孤立会话堆积。 |
| `harness_open_monitor` | 只读 | 显示实时状态看板，未声明 UI 能力的宿主获得文本摘要。 |
| `harness_worktrees` | 管理 | 列出、预览或清理托管工作树，分别展示未提交变更与相对基线的提交成果。看板先预检，强制清理需二次确认。 |
| `harness_app_snapshot` | App 私有 | 向看板提供任务、入口、工作树和会话快照，保存入口展示顺序。 |

## 委派与接入验收

- 完整和只读服务均按目录是否提供为 `harness_ask` 和 `harness_start` 选择 `read` 或 `text`。异步写入必须显式指定 `write` 和有效目录。
- 目标不支持工作区只读时，显式 `read` 只有传入 `allow_fallback: true` 才可降级。省略模式并提供目录时，除显式禁止外保留降级。所有降级均在任务与回执中标注 `degraded` 和 `warning`。
- `harness_status` 仅单查支持 `reply_offset` 或 `reply_length`，返回脱敏后分段、总字符数和是否还有后续内容。总响应预算为 512 KiB。
- `harness_ask`、`harness_run` 和 `harness_start` 接受可选布尔值 `fast`。Codex 支持开启、关闭或省略以沿用本机配置。其他入口的 `supportsFast` 为 `false`，拒绝显式设置。任务快照保留显式选择，看板显示对应模式与入口能力。不同选择不复用会话、线程或常驻进程。
- 全量探测隐藏自动模式下缺失且无配置错误的可选入口。显式单查始终返回结果。看板与文本摘要只统计可见入口。
- USTC 词元工坊（`tokenworks`）作为可选委派目标，使用独立数据与临时配置，支持纯文本、目录只读、写入、Worktree、会话续接和用量回报。
- 五种客户端均可生成配置和只读诊断。看板显示服务版本、权限模式与刷新状态。能力声明缺失和私有工具未授权应分别提供排查步骤。

## 运行与安全边界

- **本地受信任环境**：HarnessCue 面向单机本机开发环境，复用本机已登录的 Harness 凭据与本地文件权限，不托管云端账号，不提供公网服务。
- **防套娃递归调用**：通过 HarnessCue 拉起的子代理默认禁用外呼 MCP（按各 Harness 能力分别落实），并注入递归深度环境变量熔断（达到深度上限即拒绝再次委派）。
- **只读与写入隔离**：`harness_ask` 必须使用只读或隔离纯文本调用配置；不支持本机目录只读沙箱的 Harness 须明确声明降级策略或由参数控制。
- **不越权接管 Git**：HarnessCue 绝不代替用户执行 `git commit`、`git push` 或修改主仓分支。即使显式启用了可选临时 Worktree 隔离，也只负责独立检出、差异汇总与受控清理，由宿主或开发者自行决定如何合入。

## 明确不做什么（Non-Goals）

为防止产品重新演变为重型工程管理软件，以下内容**明确不属于** HarnessCue 核心职责：

1. 不维护 Issue、Milestone、Goal、项目管理看板、审批流或 L1–L3 / E0–E5 验收状态机。
2. 不接管目标仓库的 Git 分支策略、提交信息规范、MR/PR 发布或远端平台同步。
3. 不建设独立的 Web 聊天应用或桌面客户端。状态观测使用 MCP Apps 内嵌视图。
4. 不充当多厂商 API Key 计费代理，聚焦本机已安装的 CLI / Desktop 内置 Harness。
