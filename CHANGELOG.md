# 更新日志（Changelog）

本文件记录 HarnessCue 的对外发布版本与重要变更。

## Unreleased

- 完成 Phase 1（`v0.1` 核心 MVP）：
  - 抽离并独立实现 5 家 Harness 适配器（Codex、Claude Code、DeepSeek Harness、Antigravity、GitHub Copilot CLI）、跨平台入口探测与模型/思考强度目录解析。
  - 实现零外部框架依赖的 `stdio` MCP 服务（兼容 `2025-03-26` 与 `2024-11-05` 生命周期、帧长/在途并发/输出字节预算、取消抑制与背压安全停机）及 7 个核心工具（`harness_list`、`harness_ask`、`harness_run`、`harness_start`、`harness_status`、`harness_cancel`、`harness_sessions`）。
  - 实现双层防递归隔离、跨事件流式凭据脱敏、跨宿主 SQLite 原子会话租约与版本控制、终态与租约释放后台退避补偿、原子临时目录回收及 Windows 进程树终止/写冲突阻断护栏。
  - 补齐 59 项自动化测试与 `cli --doctor` 诊断命令。
- 初始化 HarnessCue 独立仓库、开发规范、文档维护规范与初版产品/架构/路线图文档。
