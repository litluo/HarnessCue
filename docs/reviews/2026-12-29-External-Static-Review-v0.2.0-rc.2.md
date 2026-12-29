# HarnessCue `v0.2.0-rc.2` 外部静态综合审阅归档

> 类型：审阅归档
> 状态：有效
> 维护人：litluo
> 创建：2026-12-29
> 更新：2026-12-29
> 关联：[文档导航](../README.md)、[产品概览与边界](../requirements/overview.md)、[演进定位与后续规划](../development/roadmap.md)
> 工作状态：已审阅

本文件归档一份面向 [HarnessCue](https://github.com/litluo/HarnessCue) `v0.2.0-rc.2` 的第三方外部静态综合评估（已去除口语化与非公开上下文，完整保留技术发现、量化评估与路线建议）。

## 评估基线

| 项目 | 当前状态 |
| --- | --- |
| 评估版本 | `v0.2.0-rc.2` |
| 提交 | [`0874b71`](https://github.com/litluo/HarnessCue/commit/0874b71777773b01f0b00363eb117e0b8300e6e8) |
| 分支 | `main` 与 `dev` 一致 |
| 开源协议 | Apache-2.0 |
| 技术栈 | TypeScript、Node.js、SQLite、MCP Apps |
| 运行时第三方依赖 | 2 个 |
| TypeScript 源代码 | 约 7,406 行（不含生成的 HTML） |
| 测试代码 | 约 4,425 行 |
| 自动化测试 | README 声明 170 项 |

本次为纯静态代码与文档评估，未运行项目、安装依赖或执行测试，侧重产品设计、代码实现、工程架构与潜在问题。

---

## 一、总体评价

相比 [BranchCue](https://github.com/litluo/BranchCue)，HarnessCue 解决的问题更具体、接入成本更低，也更容易融入现有个人开发工作流，在个人开发者群体中具备更高的推广潜力。

| 评价维度 | 评分 | 评价 |
| --- | --- | --- |
| 产品定位 | 9.5/10 | 目标明确，业务边界清晰 |
| 实际需求价值 | 9/10 | 直接解决多套 AI 编程工具相互调用的问题 |
| 架构设计 | 8.5/10 | 分层合理，核心抽象比较成熟 |
| 功能完整性 | 9/10 | 已覆盖主要日常使用场景 |
| 异常处理与恢复 | 9/10 | 对轻量工具而言做得相当深入 |
| 安全与隔离设计 | 8/10 | 有较完整的防护意识，部分依赖外部 CLI 配合 |
| 测试设计 | 9/10 | 大量测试集中于异常路径和边界情况 |
| 代码可读性 | 6.5/10 | 排版紧凑，局部逻辑阅读成本较高 |
| 长期可维护性 | 7/10 | 外部 CLI 兼容性和双仓维护将成为主要负担 |
| 开箱即用程度 | 7/10 | 源码安装仍存在一定门槛 |
| 轻量化程度 | 8.5/10 | 运行架构轻量，内部实现已具一定复杂度 |

**综合静态评价：8.5/10。** 已具备日常试用价值、正进入稳定性验证阶段，但尚缺少足够多的真实连续使用数据以评估长期无人干预运行表现。

---

## 二、产品边界与与 BranchCue 的关系

| 能力 | BranchCue | HarnessCue |
| --- | --- | --- |
| 多 Harness 调用 | ✅ | ✅ |
| 复用已有 AI 订阅（BYOS） | ✅ | ✅ |
| MCP 接入 | ✅ | ✅ |
| Git Worktree 隔离 | ✅ | ✅ |
| 任务运行状态管理 | ✅ | ✅ |
| 独立审阅 | 内置流程 | 由主 Agent 决定 |
| 自动返工 | ✅ | 由主 Agent 决定 |
| Issue / Git 提交 / MR·PR / 项目级验收 | ✅ | — |
| 管理界面 | 完整 Web 界面 | 内嵌 MCP Apps |
| 主要定位 | 多 Agent 工程协作平台 | 多 Harness 调用基础设施 |

```mermaid
flowchart LR
  Dev["开发者"] --> Host["主力客户端 (Codex / Antigravity 等)"]
  Dev --> BC["BranchCue (任务规划与工程管理)"]
  Host --> HC["HarnessCue (Harness 执行层)"]
  BC -.->|"职责关系（当前独立实现）"| HC
  HC --> Codex["Codex"]
  HC --> Claude["Claude Code"]
  HC --> DSH["DeepSeek Harness"]
  HC --> Other["Antigravity / Copilot"]
```

[产品概览与边界](../requirements/overview.md) 中明确的四项 Non-Goals 非常清晰，值得长期坚守。

---

## 三、架构设计评价

### 3.1 整体分层

```mermaid
flowchart TD
  Host["MCP Host"] -->|"stdio JSON-RPC"| Proto["MCP 协议层 / 工具定义与校验"]
  Proto --> UI["MCP Apps 看板"]
  Proto --> Runner["Runner 任务调度器"]
  Runner --> Probe["Harness 探测与能力目录"]
  Runner --> Store["SQLite 状态存储"]
  Runner --> WT["Git Worktree 管理"]
  Runner --> Exec["执行引擎 (CLI 子进程 / Codex 常驻池)"]
  Exec --> Adapters["Harness Adapters"]
```

| 模块 | 代码规模 | 职责 |
| --- | --- | --- |
| `src/adapters` | 3,613 行 | 各家 CLI 适配、配置解析、事件处理 |
| `src/runner` | 约 1,470 行 | 调度、进程、隔离、工作树 |
| `src/storage` | 约 710 行 | SQLite、会话、任务、恢复 |
| `src/ui` | 约 320 行 TS | 内嵌看板逻辑 |
| 其他模块 | 约 1,290 行 | MCP、配置、类型契约、入口探测等 |

近 49% 的 TypeScript 源码集中在 `src/adapters`，说明长期最核心的技术挑战在于持续兼容多套演进迅速的外部 CLI。

### 3.2 `HarnessAdapter` 能力声明与抽象

`src/adapters/types.ts` 将各 CLI 差异抽象为 `discoverPaths`、`parseVersion`、`probeCatalog`、`buildTextCall`、`buildWorkspaceReadCall`、`buildWriteCall`、`prepareCall`、`parseStreamLine`、`extractSessionId`、`parseReply`，并显式声明能力矩阵：

| 能力 | Codex | Claude Code | DSH | Antigravity | Copilot |
| --- | :---: | :---: | :---: | :---: | :---: |
| 纯文本问答 | ✅ | ✅ | ✅ | ✅ | ✅ |
| 工作区只读 | ✅ | ✅ | ✅ | ❌ | ❌ |
| 工作区写入 | ✅ | ✅ | ✅ | ✅ | ❌ |
| 原生会话复用 | ✅ | ✅ | ✅ | ✅ | ❌ |
| 常驻进程复用 | ✅ | — | — | — | — |

---

## 四、技术亮点

1. **跨宿主 SQLite 并发协调**：同宿主重叠目录写入排队、跨宿主重叠写入直接拒绝、独立目录与 Worktree 并行、未确认终止的写任务持久化风险锁，保持零额外网络端口。
2. **深入的异常恢复测试**：如 `test/worktree-guards.test.ts` 中“Git 已删除工作树但 SQLite 更新失败、原路径随后被重建并写入新文件后重试只更新数据库而不误删目录”，以及后台补写、崩溃恢复、版本化会话租约、流式脱敏、背压取消与队列预算控制。
3. **异步 MCP 接口闭环**：`harness_start` + `harness_status` + `harness_cancel` 有效解耦了长耗时审阅与宿主单次工具调用超时限制（需注意子任务仍依赖所属 MCP 服务进程存活）。

---

## 五、审阅发现与优先修正项

### 1. P1 · 只读审阅可能在未读取工作区的情况下静默降级并成功结束

- **位置**：`src/runner/index.ts#L128-L129`、`src/mcp/tools.ts#L18-L24`
- **现象**：向不支持工作区只读的入口（如 `antigravity`、`copilot`）发送 `mode: "read"` + `cwd` 时，自动降级为 `effective_mode: "text"` 且 `harness_start` 仅返回 `task_id`，主控 Agent 极易误以为子代理实际读取了目标仓库。
- **建议**：
  - 增加显式参数控制是否允许降级（例如 `allow_fallback: false` 或显式能力要求）；
  - 让 `harness_start` 在返回时直接回传 `requested_mode`、`effective_mode`、降级标识及 `warning`。

### 2. P1 · Worktree 已提交成果展示与看板强制清理存在误判风险

- **位置**：`src/runner/worktree.ts#L150-L159`、`src/ui/views.ts#L43-L63`、`src/ui/monitor.ts#L53-L55`
- **现象**：变更摘要仅统计 `git status --porcelain` 与 `git diff --numstat HEAD`，若子代理在 Worktree 内自行创建了 Git 提交，工作区会显示「变更文件 0 项」，但看板清理按钮确认后直接传 `force: true` 清理，容易误导用户放弃已提交成果。
- **建议**：
  - 摘要区分 `base_commit`、当前 `head_commit`、新增提交数、相对基线变更文件数与未提交变更文件数，并标明清理风险（如「存在未合入提交」）；
  - 看板默认按钮先做安全清理或 `dry_run` 预览，仅在存在未保留成果且人工再次确认时提供强制清理。

### 3. P1 · 完整服务下 `harness_start` 默认 `mode: "write"` 存在参数遗漏风险

- **现象**：`harness_ask` 默认 `read`/`text`、只读服务下 `harness_start` 默认 `read`/`text`，但默认完整服务下 `harness_start` 省略 `mode` 时默认 `write`。MCP 工具主要调用方是大语言模型，发起异步审阅时一旦漏传 `mode` 便会意外以写入模式启动。
- **建议**：完整服务下要求 `harness_start` 显式传入 `mode`（或统一默认 `cwd ? "read" : "text"`，写入必须显式声明 `mode: "write"`）。

### 4. P2 · 超长回复截断后缺少分段读取完整结果的接口

- **位置**：`src/storage/tasks.ts#L23-L52`、`src/storage/index.ts#L105-L111`
- **现象**：超出预算的任务会生成 16,384 字符预览，`harness_status` 即使单查某个 `task_id` 也优先返回预览，已落盘在 SQLite 中的完整长回复无法通过 MCP 完整取回。
- **建议**：在 `harness_status` 扩展分段偏移参数（如 `reply_offset` / `reply_length`）或提供专用分段读取机制。

---

## 六、长期工程风险与改进建议

1. **与 BranchCue 的适配器重复维护**：静态对比显示两仓适配器代码重合度在 75%–100%（Codex 平台策略 100%、Antigravity 91%、DSH 88%、Copilot 85%、Codex 84%、Claude Code 75%）。短期不建议急于重构，可先明确单一主维护侧与同步约定，待接口稳定后再评估抽离 `@harnesscue/adapters` 公共包。
2. **代码可读性与统一格式化**：部分文件（如 `src/runner/index.ts`）排版偏紧凑且职责集中，建议引入自动格式化工具（如 Biome 或 Prettier）并适度拆分高内聚子模块。
3. **缺少跨平台 CI 与真实长周期使用数据**：仓库尚无 GitHub Actions 跨平台（Windows / Linux / macOS）流水线；相对继续堆叠模拟边界测试，更重要的是建立跨平台 CI 并通过 1–2 周连续真实多模型委派积累耗时、成功率与有效问题发现率数据。

---

## 七、审阅建议的阶段划分参考

### `v0.2.0` 正式版建议范围

| 优先级 | 工作项 |
| --- | --- |
| P0 | 明确工作区只读降级行为及调用反馈 |
| P0 | 完善 Worktree 已提交成果展示及清理保护 |
| P1 | 调整异步委派默认写入策略 |
| P1 | 提供完整长回复的分段获取方式 |
| P1 | 建立 Windows、Linux、macOS 基础 CI |
| P1 | 统一源码格式与排版 |
| P2 | 增加 `--doctor --deep` 调用前深度诊断 |

### `v0.3.0` 建议范围

- npm / `npx` 分发与开箱即用安装体验；
- 扩展支持更多常用 Harness（如 Qoder、OpenCode）并建立真实 CLI 版本兼容矩阵；
- 任务结果导出、历史任务保留期限与清理机制、实际调用耗时与成功率统计。

### 建议继续坚持的非目标

独立 Web 管理后台、自然语言自动规划、自动多轮返工、复杂角色与团队管理、GitHub/GitLab Issue 双向同步、多机分布式调度、自动 Git 合并以及独立长期记忆系统。
