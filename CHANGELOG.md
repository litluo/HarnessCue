# 更新日志（Changelog）

本文件记录 HarnessCue 的对外发布版本与重要变更。

## 0.2.5（2027-01-02）

- 修复 DeepSeek Harness 多 Profile（`web → desktop → headless`）合并同名提供方时整对象覆盖导致自定义 `models` 丢失的问题：改为字段级合并，保留 `desktop` 自定义模型并在模型探测与执行下发 `--patch` 中同步生效；同时加固 fail-closed 边界，确保非法 `baseURL` 与无效 `reasoningEfforts` 仅在显式完整修复后才解除阻断。
- 私有快照工具 `harness_app_snapshot` 新增单入口精准刷新参数 `refresh_harness`，仅强制重扫指定入口，其余入口严格复用缓存且隔离并发探测失败与独立偏好变更；看板「Harness 与模型」顶部按钮明确为「全部重新扫描」，并在每个已发现入口卡片内新增独立的「重新扫描模型」按钮与独立扫描结果提示。

## 0.2.4（2026-12-31）

- 新增按需可见（`optional`）国产 Harness **Qoder CN**（`qodercn`）：支持自动探测独立 `qoderclicn` CLI 以及 Qoder CN Desktop 内嵌运行时（含 Windows `install.ini` 自定义安装目录解析、Node.js 解释器启动与 `runtime-info.json` 严格 CN 产品身份校验），未登录时提供可直接执行的 `login` 授权引导命令。
- Qoder CN 完整支持 `text`、`read`（含 `read_only_dirs`）、`write`（含 `worktree` 隔离）、无痕会话、原生会话续接（含退出码 0 仅初始化失效会话自动单次重建及网络重试失效隔离）、动态模型目录（`--list-models`）与 8 档思考强度（`--reasoning-effort`），并通过 `--strict-mcp-config` 与 `--setting-sources user` 保证防递归与只读隔离。
- 新增 `--print-config qodercn` 与 `--doctor --client qodercn` 宿主配置与自检支持，并统一强化跨适配器错误状态码否决会话重放的边界检查。

## 0.2.3（2026-12-31）

- 委派工具（`harness_ask`、`harness_run`、`harness_start`）新增可选参数 `read_only_dirs`（最多 16 个外部只读参考目录），支持 `read` 与 `write` 模式（含 `worktree` 隔离）：Codex、DeepSeek Harness 与 USTC 词元工坊保持 OS 沙箱只读边界（绝不放开 `--add-dir` 写入权限，并校验已有 `writable_roots`、可写临时目录与 Git 公共目录不重叠）；Claude Code 支持 `read` 模式（`--add-dir` 配合 `--safe-mode` 只读工具与前置预检），并在 `write` 模式下显式拒绝以守住只读承诺。目录集合纳入会话复用一致性校验，任务详情脱敏展示。
- 看板交互与视觉体验整体升级：确认弹窗绑定宿主上下文并区分写操作与快照刷新失败；统一轻量状态管理，支持排队切换任务、跨刷新与跨 Tab 保留展开/滚动/焦点状态；「近期活动与思考」改为显式自动跟随、暂停锚点定位与一键回到底部；「Harness 与模型」默认仅显示本机已扫描入口并提供展开全部已支持 Harness 按钮（含私有快照参数 `include_all_harnesses`）；收紧顶部两级状态条、紧凑任务列表与 720px 响应式断点，优化浅深色对比度与键盘无障碍。

## 0.2.2（2026-12-31）

- [#2](https://github.com/litluo/HarnessCue/issues/2) 识别网络重连，独立限制连续中断时间。看板展示重连状态，支持为只读任务配置有界重试。
- [#3](https://github.com/litluo/HarnessCue/issues/3) 保留源码中的普通 `key=` 和右括号，提示回复脱敏次数。任务成功时也报告 Windows 沙箱初始化异常和失败的工具调用。

## 0.2.1（2026-12-31）

- 看板任务详情新增默认折叠的「派发提示词」。SQLite 保存脱敏后的有限预览，旧任务无需迁移。
- 新增可选只读工具 `harness_threads`，支持搜索本机 Codex 原生会话、分页查看消息和按需读取命令与工具摘要。默认关闭，可信宿主可设置 `HARNESSCUE_NATIVE_THREADS=read`。
- 明确单次任务省略 `timeout_sec` 或传 0 时默认不限时，后台任务总时长独立于宿主调用等待窗口。

## 0.2.0（2026-12-30）

`v0.2.0` 正式版汇总 `rc.1` 至 `rc.7` 的全部演进，完成多 Harness 异步协作、内置 MCP Apps 看板、可选 Git Worktree 隔离、只读异步审阅模式与三平台 CI 收口：

- **内置 MCP Apps 实时监控看板**：新增 `harness_open_monitor` 与 App 私有工具 `harness_app_snapshot`，无独立端口即可在支持 MCP Apps 的宿主中查看活动流、思考过程、Token 用量、本机入口自定义排序与 Worktree 成果，并具备启动 HTML 锁定与前后端版本错配定向提示。
- **可选非侵入式 Git Worktree 隔离与只读异步模式**：支持 `isolation: "worktree"`、`harness_worktrees` 预检/二次确认清理与跨宿主重叠写目录保护；新增 `--read-only` / `HARNESSCUE_READ_ONLY=1` 服务端只读异步模式。
- **多 Harness 适配与用量增强**：支持 Codex 快速模式（`fast`）与可选常驻 `app-server` 无痕池化、Windows 新版 DSH Desktop 0.14.x（Electron ASAR）原生直启与数据目录路由、可选按需可见的 USTC 词元工坊（`tokenworks`，含 Windows / macOS 自动发现）、`HARNESSCUE_PERSIST_SESSIONS` 会话落盘策略，以及 DSH / USTC 词元工坊多步用量安全汇总与源码行号防误脱敏。
- **接入诊断与跨平台 CI**：提供五种客户端的 `--print-config` 模板、`--doctor --client <宿主>` 自检与 Linux / macOS / Windows 三平台自动化 CI；完善首页实机截图、自然语言示例、首次验证及升级卸载指引。
- **自 `0.2.0-rc.2` 及更早版本升级的迁移提醒**：
  - 完整服务的 `harness_start` 不再默认执行写入，异步写任务必须显式传入 `mode: "write"` 和 `cwd`。
  - 显式传入 `mode: "read"` 时不再默认静默降级为纯文本，缺少目录只读能力的入口需显式设置 `allow_fallback: true`。

## 0.2.0-rc.7（2026-12-30）

- Windows 支持自动发现和直接启动 DSH Desktop 0.14.x 内嵌的 ASAR CLI，按入口选择桌面数据目录，兼容独立 CLI、旧版桌面端和显式 `DSH_HOME`。
- Windows 配置测试使用 `-NoLogo`，将 PowerShell 冷启动超时放宽到 30 秒。
- 首页加入两张实机截图和自然语言示例，完善安装、首次验证、升级与卸载说明。详细扫描路径移至[使用指南](docs/guide/user-guide.md#入口扫描范围)。

## 0.2.0-rc.6（2026-12-30）

- 修复 [GitHub Issue #1](https://github.com/litluo/HarnessCue/issues/1)，macOS 优先发现 USTC TokenWorks.app，并兼容原有应用名。
- 保留含敏感关键词的源码文件行号引用，继续遮蔽凭据。长回复预览按 Unicode 码点截断。
- 看板根据版本差异提示重载服务或重新打开页面，避免重复播报相同提示。开启自动刷新时，关闭确认框后立即刷新空闲看板。
- DeepSeek Harness 与 USTC 词元工坊在终态没有汇总时，可按同一轮的独立步骤统计完整用量，重复快照只计一次。

## 0.2.0-rc.5（2026-12-30）

- MCP 服务启动时锁定内置看板。看板与服务版本不一致时显示双方版本，并提示重载 MCP 服务或重新打开看板。

- `harness_ask`、`harness_run` 和 `harness_start` 新增可选布尔参数 `fast`。首期支持 Codex，区分快速、显式关闭和沿用本机配置，切换选择会新建会话。
- 看板展示入口的快速模式能力与任务显式选择。统一使用「USTC 词元工坊」作为展示名，保留 `tokenworks` ID。
- 首页补充入口扫描范围、官方链接和后续支持目标。

## 0.2.0-rc.4（2026-12-30）

- 新增 `HARNESSCUE_PERSIST_SESSIONS`，可设置原生会话默认落盘策略。看板显示当前策略，Codex 常驻线程保持无痕。
- 看板支持移动本机入口并恢复默认顺序，排序偏好保存到 SQLite。只读服务同样可调整。
- 精简[项目首页](README.md)，提供 AI 自动安装提示词和手动安装步骤，新增[客户端配置指南](docs/guide/clients.md)。

- 引入按需可见的 Harness。未安装且未配置的可选入口在全量探测和看板中隐藏，仍可按 ID 查询。
- 新增 USTC 词元工坊（`tokenworks`）适配器，支持离线模型目录、独立数据目录、就绪等待、会话续接和 Worktree 写入。
- 修复 macOS FSEvents 目录创建回声导致的测试误判，补充 Antigravity 全局插件路径自检。

## 0.2.0-rc.3（2026-12-29）

- **迁移提醒** 完整服务的 `harness_start` 不再默认写入。异步写任务请传 `mode: "write"` 和 `cwd`。启动回执增加请求模式和实际模式，取消或查询时只取 `task_id`。
- `harness_ask` 和 `harness_start` 显式请求 `read` 时，缺少目录只读能力的入口须经 `allow_fallback: true` 才能降级。省略模式时保留兼容降级，并返回告警。
- `harness_status` 单查支持按字符分段取回长回复。Worktree 摘要区分未提交文件和相对基线的提交成果，看板清理先预检，强制删除需再次确认。
- 补充 MCP Apps 能力与工具授权提示、看板状态条、Codex 只读模板、五种客户端的 `--doctor --client` 诊断和 Windows 沙箱排查建议。
- 加入 Linux、macOS 和 Windows 的 GitHub Actions 检查与测试矩阵。

## 0.2.0-rc.2（2026-12-29）

- 新增服务端只读异步模式。用 `--read-only` 或 `HARNESSCUE_READ_ONLY=1` 启动，五种客户端模板均支持 `--print-config <目标> --read-only`。保留异步审阅、等待和取消，隐藏写入、工作树管理和会话重置入口。
- 存活宿主可在查询与等待期间恢复崩溃宿主的遗留任务和工作树。未确认终止的运行中写任务继续阻断重叠写入。
- 终态补写期间保留查询告警。关闭时重试仍失败会尝试追加本地应急摘要，向标准错误报告并以状态码 1 退出。
- `harness_status` 单查、批量查和列表查询互斥，批量最多 100 项。`pnpm check` 加入 `node scripts/build-ui.ts --check`，只核对看板产物，不覆盖文件。

## 0.2.0-rc.1（2026-12-29）

- 工作树清理支持 `dry_run` 预览。默认保护未保存改动和 HEAD 偏移，确认放弃后才可传 `force: true`。批量清理需指定仓库或显式选择 `all_repos: true`。
- 默认原地写入在同一宿主按重叠目录串行，跨宿主拒绝并发写冲突。新增本地 `--risks`、`--unlock`、`--unlock-all` 维护命令，解除风险锁需人工核实并传 `--confirm`。
- 全局 Claude 目录读取用户级模型配置。`harness_status.wait_ms` 上限提高到 150 秒。版本统一取自 `package.json`。
- 安全边界适用于本地受信任环境。防递归与只读是协作式约束，正则脱敏为 `best-effort` 防线。实验性 Codex `app-server` 的原生无痕线程不影响 HarnessCue 本地任务库持久化。

- 完成 Phase 2C（空闲卡死检测与 Codex 可选常驻 `app-server` 无痕复用）：
  - `harness_ask`、`harness_run`、`harness_start` 新增可选参数 `idle_timeout_sec`（支持环境变量 `HARNESSCUE_IDLE_TIMEOUT_SEC` 默认值及显式 `0` 覆盖），输出/有效进度通知自动续时，并与主动取消、总超时严格锁定首个终止原因。
  - 新增 Codex 可选常驻 `app-server` 传输模式（`HARNESSCUE_CODEX_TRANSPORT=app-server`，默认保持 `exec`）：每轮完整执行离线配置探针、MCP 禁用与配置指纹复核，按严格隔离签名池化复用（最多 4 实例、LRU 与 10 分钟空闲回收、64 线程回收、Worktree 结束即释句柄），强制 `thread/start(ephemeral: true)` 内存无痕多轮续接且不写入 `~/.codex/sessions/`，并实现跨消息延迟 phase 确认脱敏、进度续时解耦、审批请求隔离拒绝、全路径进程树清理风险持久化与中断兜底。
- 完成 Phase 2B（可选非侵入式 Git Worktree 隔离）：
  - `harness_run` 与 `harness_start` 新增可选参数 `isolation: "inplace" | "worktree"`（默认 `"inplace"`），在外置临时根目录（支持 `HARNESSCUE_WORKTREE_ROOT`）基于当前 `HEAD` 创建 detached worktree，支持子目录映射、并行隔离且绝不代为执行 `commit` / `merge` / `rebase` / `push` 或修改主仓分支与索引。
  - 新增 `harness_worktrees` 工具（`list` / `remove` / `prune`），配合 SQLite `worktrees` 表（兼容旧库无损升级）实现跨宿主写入与清理双向互斥、持久化风险保护、精确目标清理（不触碰仓库级未托管工作树）、取消信号传播、终态原子事务及后台补写；使用 `git diff --numstat -z` 先脱敏完整路径再格式化裁剪差异摘要。
  - 看板详情同步展示 Worktree 路径、基线提交、变更文件与差异统计并提供二次确认清理按钮。
- 完成 Phase 2A（内置实时状态看板、一键接入配置与轻量收口）：
  - 扩展 MCP 协议层支持 SEP-1865 能力协商、`resources/list` 与 `resources/read`，提供单文件自包含 HTML 监控看板 `ui://harnesscue/monitor.html`（支持 Antigravity `aux_pane` / `global` 入口、亮/暗宿主主题跟随、任务监控/模型目录/会话管理三视图，无独立 Web 端口）。
  - 新增模型入口工具 `harness_open_monitor` 与仅对支持 MCP Apps 宿主可见的私有快照工具 `harness_app_snapshot`；统一对外展示脱敏与响应字节预算，原有 7 个工具保持纯文本兼容响应。
  - 新增 `harnesscue --print-config [antigravity|codex|claude|dsh|copilot|all] [--json]` 配置生成与[详细使用指南](docs/guide/user-guide.md)。
  - 收口显式不支持 `effort` 拒绝校验（含 Copilot 动态探测校验）与 MCP batch 超限 `-32003` 区分错误码。

## 0.1.0

- 完成 Phase 1（`v0.1` 核心 MVP）：
  - 抽离并独立实现 5 家 Harness 适配器（Codex、Claude Code、DeepSeek Harness、Antigravity、GitHub Copilot CLI）、跨平台入口探测与模型/思考强度目录解析。
  - 实现零外部框架依赖的 `stdio` MCP 服务（兼容 `2025-03-26` 与 `2024-11-05` 生命周期、帧长/在途并发/输出字节预算、取消抑制与背压安全停机）及 7 个核心工具（`harness_list`、`harness_ask`、`harness_run`、`harness_start`、`harness_status`、`harness_cancel`、`harness_sessions`）。
  - 实现双层防递归隔离、跨事件流式凭据脱敏、跨宿主 SQLite 原子会话租约与版本控制、终态与租约释放后台退避补偿、原子临时目录回收及 Windows 进程树终止/写冲突阻断护栏。
  - 补齐 59 项自动化测试与 `cli --doctor` 诊断命令。
- 初始化 HarnessCue 独立仓库、开发规范、文档维护规范与初版产品/架构/路线图文档。
