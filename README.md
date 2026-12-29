# HarnessCue

> 当前状态：初始规划与文档建设中 · 开源协议：Apache-2.0

**HarnessCue** 是一款**极简、本地优先（Local-First）的多 Harness MCP 调度桥**。

只需在任意主力 AI 编程客户端（如 Antigravity、Codex、Claude Code、DeepSeek Harness 或 GitHub Copilot CLI）中注册一次 HarnessCue，就能通过统一的 MCP 工具将本机已安装的其他 Harness 作为子代理唤起，完成只读代码审阅、深度调研、异步后台开发与跨轮会话复用。

## 设计原则

- **复用本机已有订阅（BYOS）**：直接探测并调用本机已登录的 CLI / Desktop 内置 Harness，不代理 API 计费。
- **零项目管理负担**：不引入 Issue / Milestone / 审批状态机，不接管项目的 Git 提交、分支或推送规范。
- **严格防递归套娃**：被调子代理默认禁用外呼 MCP 并受递归深度熔断保护，避免 A 调 B、B 再调 A 的循环调用。
- **可选轻量隔离**：默认在指定工作目录就地执行；仅在需要并行防冲突时可选启用临时 Git Worktree（只隔离目录并汇报差异，绝不代为提交）。

## 计划支持的 Harness

- OpenAI **Codex**
- Anthropic **Claude Code**
- **DeepSeek Harness**（`dsh`）
- **Antigravity CLI**（`agy`）
- **GitHub Copilot CLI**

## 文档索引

项目需求、架构设计与开发规范见[文档导航](docs/README.md)，变更记录见[更新日志](CHANGELOG.md)。
