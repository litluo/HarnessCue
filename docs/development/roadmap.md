# 演进定位与后续规划

> 类型：开发规划
> 状态：有效
> 维护人：litluo
> 创建：2026-12-29
> 更新：2026-12-31
> 关联：[产品概览与边界](../requirements/overview.md)、[技术栈与架构](architecture.md)
> 工作状态：已审阅

本页记录 HarnessCue 的分阶段演进路线，坚持「先做小做稳、日常高频可用，再按需克制扩展」的节奏。

## Phase 0 · 仓库与规范初始化（已完成）

- 初始化独立 Git 仓库（`main` / `dev` 双长期分支）与 Apache-2.0 协议。
- 建立仓库协作入口、开发工作流、文档维护规范及初版产品、架构与路线图文档。

## Phase 1 · `v0.1` 核心 MVP（已完成）

- 初始化 `package.json`、`tsconfig.json` 与测试脚手架（Node 24+，仅 `smol-toml`、`yaml` 两项运行时依赖）。
- 抽离并整理 5 家 Harness 适配器（Codex、Claude Code、DeepSeek Harness、Antigravity、Copilot CLI）、本机入口探测与模型/思考强度目录解析。
- 实现 `stdio` MCP 服务端、双层防递归隔离、流式凭据脱敏、轻量 SQLite（`tasks` / `sessions` 含跨宿主租约与补偿）以及 7 个核心工具（`harness_list`、`harness_ask`、`harness_run`、`harness_start`、`harness_status`、`harness_cancel`、`harness_sessions`）。
- 补齐 59 项契约/安全/恢复/并发测试与 `cli --doctor` 环境诊断（真机已探测就绪 Codex、Claude Code、DSH、Antigravity）。

## Phase 2 · `v0.2` 日常体验与可观测性（已完成，`v0.2.0` 正式发布）

### 阶段 `2A` · 内置实时状态看板（MCP Apps）+ 一键接入与使用指南（已完成）

- 扩展 MCP 协议层支持 `resources/list` 与 `resources/read`，提供符合 SEP-1865 规范的轻量单文件自包含 HTML 看板 `ui://harnesscue/monitor.html`（开发构建期使用 `esbuild` + `@modelcontextprotocol/ext-apps`，运行期零新增依赖、零独立端口）。
- 仅向模型新增 1 个入口工具 `harness_open_monitor`（支持 Antigravity `aux_pane` 与 `global` 入口），看板轮询和刷新扫描调用私有工具 `harness_app_snapshot`。取消任务、重置会话与清理工作树分别复用受控公开工具 `harness_cancel`、`harness_sessions` 和 `harness_worktrees`。看板不提供任务派发入口。
- 新增 `harnesscue --print-config <antigravity|codex|claude|dsh|copilot|all>` 一键配置生成与 `docs/guide/user-guide.md` 使用指南。
- 顺手收口 Phase 1 遗留轻量 P2：不受支持的显式 `effort` 参数明确拒绝（P2-04）、区分 MCP batch 协议非法与容量超限错误码（P2-02）。

### 阶段 `2B` · 可选非侵入式 Git Worktree 隔离（已完成）

- `harness_run` / `harness_start` 新增可选参数 `isolation: "inplace" | "worktree"`（默认 `"inplace"`），支持 `HARNESSCUE_WORKTREE_ROOT`。
- `worktree` 模式在外置临时目录基于当前 `HEAD` 创建 detached worktree，结束后仅回报 `worktree_path`、`changed_files`、`diff_stat` 摘要，绝不代为 `commit` / `merge` / `push`，并提供轻量清理入口及看板摘要展示。

### 阶段 `2C` · Codex `app-server` 常驻无痕复用与卡死检测（已完成）

- 评估并实现 Codex 可选常驻 `app-server` 传输模式（`HARNESSCUE_CODEX_TRANSPORT=exec | app-server`），支持内存级无痕多轮复用并保持同等防递归隔离。
- 新增空闲卡死检测（`idle_timeout_sec`），与总超时 `timeout_sec` 互补。

### `v0.2.0-rc.1` 发布前验证（已完成）

聚焦工作树成果保护、重叠写目录互斥、风险锁人工核实与解除。同步校验全局 Claude 模型目录、状态等待上限和版本来源。

### `v0.2.0-rc.2` 稳定性与只读审阅（已完成）

- `--read-only` 保留异步审阅、状态等待与取消。`--print-config <目标> --read-only` 生成相应配置，协议与执行器共同限制写入。
- 覆盖跨进程异常退出恢复、终态补写告警及停机应急记录。明确状态查询的 100 项边界。
- 将 `node scripts/build-ui.ts --check` 纳入发布前检查，防止看板源码与 HTML 产物漂移。

### `v0.2.0-rc.3` 契约安全、接入诊断与跨平台 CI（已完成）

- 接入 Biome 统一源码排版与格式门禁（独立前置提交，运行期零新增依赖）。
- 契约与安全收口：只读降级显式控制（`allow_fallback`，默认拒绝静默降级）与 `harness_start` 透明回执；`harness_start` 完整模式下取消隐式默认 `write`（统一默认 `read`/`text`，写入须显式声明）；Worktree 摘要区分未提交改动与相对基线新增提交，看板清理改为先安全预检、有未保存成果时再二次强制确认；`harness_status` 单任务查询支持 `reply_offset` / `reply_length` 分段取回完整长回复。
- 首次接入与看板诊断：细化 MCP Apps 能力协商降级说明、`harness_app_snapshot` 白名单拒绝对话提示、看板连接/版本/刷新状态条、完整 `--print-config` 模板与生效步骤、新增 `--doctor --client <目标>` 客户端注册诊断及 Windows 沙箱归因提示。
- 新增 Windows / Ubuntu / macOS 三端 GitHub Actions CI（`pnpm check` + `pnpm test`），三平台已验证全绿。

### `v0.2.0-rc.4` 按需可见 Harness、USTC 词元工坊与接入体验（已完成）

- 增加 `HARNESSCUE_PERSIST_SESSIONS` 全局原生会话落盘策略，支持单次覆盖并保持常驻线程无痕。
- 看板展示会话策略，允许调整本机入口顺序、持久化偏好和恢复默认顺序。
- 精简[项目首页](../../README.md)的安装流程，按宿主拆分[客户端配置指南](../guide/clients.md)。

- 引入通用的按需可见（`optional`）Harness 机制：默认隐藏未安装的可选衍生 Harness，仅在探测到本机安装或显式配置入口时出现在 `harness_list`、看板与 `--doctor` 中。
- 复用 DSH 适配器底层能力，新增可选的 USTC 词元工坊（`tokenworks`）适配器：隔离数据目录与配置覆盖、异步就绪等待防 `NOT_READY` 竞态、离线目录解析模型与思考强度，完整支持 `text` / `read` / `write` / `worktree` / 会话复用。

### `v0.2.0-rc.5` 快速模式与文档完善（已完成）

- 为委派工具增加 `fast`，首期适配 Codex，在进程与会话复用时区分开启、关闭和省略。
- 补充入口扫描范围和官方链接，统一 USTC 词元工坊展示名。

### `v0.2.0-rc.6` 兼容性与看板修复（已完成）

- 修复 macOS 的 USTC 词元工坊入口探测、源码行号误脱敏和长回复预览截断，完善多步用量统计及看板升级提示。

### `v0.2.0-rc.7` 桌面端兼容与发布准备（已完成）

- 支持 Windows DSH Desktop 0.14.x 的 ASAR 内置 CLI，按入口选择独立数据目录，保留旧版桌面端和 CLI 支持。
- 调整 Windows CI 的 PowerShell 冷启动超时，完善首页实机示例、首次验证和升级卸载流程。

### `v0.2.0` 正式版发布（已完成）

- 替换 Codex Desktop 并行跨助手审阅实机主图，补齐首页本地 MCP 技术定位、宿主注册范围说明与无痕支持边界，完成 `0.2.0` 版本与预构建看板统一收口。

### `v0.2.1` 任务详情与原生历史查询

- 看板按需展开脱敏派发提示词，常规工具响应保持精简。
- 通过默认关闭的 `harness_threads` 只读查询 Codex 原生会话，支持搜索、分页和按需查看命令摘要。
- 明确后台单次任务默认不限时及宿主等待窗口的作用范围。

### `v0.2.2` 网络重连与执行告警

- 识别重连噪声，独立限制连续断网时长，在看板展示降级与恢复状态。只读任务可选有界重试。
- 保留代码中的普通键名和括号，报告回复脱敏次数及成功任务中的沙箱与工具异常。

### `v0.2.3` 外部只读参考目录与看板体验整体优化（已完成）

- 委派工具新增可选 `read_only_dirs` 参数，支持在 `read` 与 `write` 模式（含 `worktree` 隔离）下传入额外只读参考目录：Codex、DSH 与 USTC 词元工坊保持 OS 沙箱只读边界（绝不放开 `--add-dir` 写权限），写入前均检查隐式可写临时目录冲突，Codex 还核验各配置层及生效配置中的 `writable_roots`。Claude Code 仅在 `read` 模式下通过 `--add-dir` 配合只读工具白名单开放参考目录，因缺少操作系统级目录写沙箱，拒绝 `write + read_only_dirs`。参考目录纳入只读预检与会话复用一致性校验。
- 基于一体性独立审阅重构内嵌看板交互与视觉层次：绑定确认弹窗上下文与失败区分、建立轻量视图状态管理、重构「近期活动与思考」显式自动跟随与阅读锚点、支持「本机入口」默认仅展示已扫描入口与一键展开全部已支持 Harness、展示任务外部只读参考目录，并优化窄侧栏/宽屏响应式、双主题对比度与无障碍细节。

### `v0.2.4` 新增国产 Harness：Qoder CN（已完成）

- 新增按需可见（`optional`）的 **Qoder CN**（`qodercn`）适配器，支持独立 `qoderclicn` CLI 与 Qoder CN Desktop 内嵌运行时（含 Windows `install.ini` 自定义安装目录解析、Node.js 解释器启动、`runtime-info.json` 严格 CN 产品身份校验与未登录 `login` 命令引导）。
- 完整支持 `text`、`read`（含 `read_only_dirs`）、`write`（含 `worktree` 隔离）、无痕会话、原生会话续接（含退出码 0 失效会话重建与网络重试隔离）、动态模型探测与 8 档思考强度，并通过 `--strict-mcp-config` 与 `--setting-sources user` 保持隔离。
- 新增 `--print-config qodercn` 与 `--doctor --client qodercn` 宿主配置与自检支持。

### `v0.2.5` DSH 多 Profile 模型合并修复与单入口模型重扫（已完成）

- 修复 DSH `providerRoutes()` 按 `web → desktop → headless` 合并同名 provider 时整对象覆盖导致自定义 `models` 丢失的问题，改为字段级合并并封堵无效 `baseURL` / `reasoningEfforts` 被后层局部配置洗白的安全边界，扫描与执行下发 `--patch` 同步生效。
- 私有快照工具 `harness_app_snapshot` 新增单入口刷新参数 `refresh_harness`，看板「Harness 与模型」顶部文案明确为「全部重新扫描」，并在每个已发现入口卡片内提供独立的「重新扫描模型」按钮。

## Phase 3 · `v0.3.0` 多 Harness 对话接续与扩展（规划中）

- 规划让多个 Harness 接续已有原生对话，并为 Codex 引入 `thread/fork` 分支能力。写入授权与只读历史查询分开控制。

- 后续 `0.2.x` 小版本按需逐个扩展国产与社区 AI 编程工具（如 Qoder 国际版、Kimi CLI、CodeBuddy CLI、Trae 等，统一采用按需可见策略）。
- 评估历史任务清理、调用统计与真实 CLI 版本兼容矩阵。
- 按实际使用反馈决定是否增加可选 `Streamable HTTP` 传输。
- 完善跨平台（Windows / macOS / Linux）验证与 `npx` / npm 包发布流程。
