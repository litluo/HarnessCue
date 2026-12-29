# 演进定位与后续规划

> 类型：开发规划
> 状态：有效
> 维护人：litluo
> 创建：2026-12-29
> 更新：2026-12-29
> 关联：[产品概览与边界](../requirements/overview.md)、[技术栈与架构](architecture.md)
> 工作状态：已审阅

本页记录 HarnessCue 的分阶段演进路线，坚持「先做小做稳、日常高频可用，再按需克制扩展」的节奏。

## Phase 0 · 仓库与规范初始化（已完成）

- 初始化独立 Git 仓库（`main` / `dev` 双长期分支）与 Apache-2.0 协议。
- 建立与 BranchCue 一致的协作入口、开发工作流、文档维护规范及初版产品、架构与路线图文档。

## Phase 1 · `v0.1` 核心 MVP（已完成，待实机跨模型联调与发版）

- 初始化 `package.json`、`tsconfig.json` 与测试脚手架（Node 24+，仅 `smol-toml`、`yaml` 两项运行时依赖）。
- 抽离并整理 5 家 Harness 适配器（Codex、Claude Code、DeepSeek Harness、Antigravity、Copilot CLI）、本机入口探测与模型/思考强度目录解析。
- 实现 `stdio` MCP 服务端、双层防递归隔离、流式凭据脱敏、轻量 SQLite（`tasks` / `sessions` 含跨宿主租约与补偿）以及 7 个核心工具（`harness_list`、`harness_ask`、`harness_run`、`harness_start`、`harness_status`、`harness_cancel`、`harness_sessions`）。
- 补齐 59 项契约/安全/恢复/并发测试与 `cli --doctor` 环境诊断（真机已探测就绪 Codex、Claude Code、DSH、Antigravity）。

## Phase 2 · `v0.2` 日常体验打磨

- 实现可选非侵入式 `worktree` 隔离模式（含冲突提示、差异摘要返回与过期工作树清理）。
- 补齐各主力 Harness（Antigravity、Codex、Claude Code、DSH、Copilot CLI）的一键 MCP 注册配置生成与使用指南（`docs/guide/`）。
- 评估为 Codex 引入可选 `app-server` 持久连接模式，降低连续委派的冷启动开销。
- 细化超时、卡死检测（stall detection）与 Token / 耗时汇总展示。

## Phase 3 · `v0.3+` 按需扩展（审慎评估）

- 按实际使用反馈决定是否增加可选 `Streamable HTTP` 传输。
- 评估接入 SEP-1865 MCP Apps 轻量状态视图（在宿主客户端内查看并行后台任务与可用模型目录，不另建重型独立 Web 前端）。
- 完善跨平台（Windows / macOS / Linux）验证与 `npx` / npm 包发布流程。
