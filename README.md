# HarnessCue

> 当前状态：`v0.2.0-rc.2` 发布前稳定性验证 · 开源协议：Apache-2.0

**HarnessCue** 是一款**极简、本地优先（Local-First）的多 Harness MCP 调度桥**。

只需在任意主力 AI 编程客户端（如 Antigravity、Codex、Claude Code、DeepSeek Harness 或 GitHub Copilot CLI）中注册一次 HarnessCue，就能通过统一的 MCP 工具将本机已安装的其他 Harness 作为子代理唤起，完成只读代码审阅、深度调研、异步后台开发与跨轮会话复用。

## 设计原则

- **复用本机已有订阅（BYOS）**：直接探测并调用本机已登录的 CLI / Desktop 内置 Harness，不代理 API 计费。
- **零项目管理负担**：不引入 Issue / Milestone / 审批状态机，不接管项目的 Git 提交、分支或推送规范。
- **防递归**：被调子代理默认禁用外呼 MCP 并受 `HARNESSCUE_DEPTH` 递归深度熔断保护，避免 A 调 B、B 再调 A 的循环调用。
- **安全与资源边界**：内置跨事件流式敏感凭据脱敏、只读目录隔离预检、跨宿主 SQLite 会话租约、可选非侵入式 Git Worktree 隔离（只隔离目录并回报差异，绝不代为提交）、可选 Codex `app-server` 常驻无痕复用与空闲卡死检测（`idle_timeout_sec`）、Windows 进程树终止及写冲突保护，以及 stdio 帧长/并发/输出字节预算。

## 只读异步审阅

要在宿主中只开放审阅能力，可运行 `node src/cli.ts --print-config codex --read-only` 生成注册配置，或用 `harnesscue --read-only` 启动服务。环境变量 `HARNESSCUE_READ_ONLY=1` 或 `true` 效果相同。

用 `harness_start` 派发长审阅，提供 `cwd` 时默认只读，不提供时默认隔离纯文本。用 `harness_status` 搭配 `wait_ms: 150000` 分段等待，必要时用 `harness_cancel` 停止。只读服务隐藏写入和工作树管理工具，禁止重置会话。任务和会话记录仍保存在本机。

状态查询一次可指定 1 至 100 个 ID。共享任务库的宿主能在等待期间识别异常退出。遇到 SQLite 补写告警，请检查磁盘和权限。停机仍有未落盘记录时，服务以退出码 1 结束，并尝试在数据库旁追加应急摘要。详见[使用指南](docs/guide/user-guide.md)。

## 使用边界

- 只在本地受信任环境中运行。防递归和只读模式依赖宿主、CLI 与配置配合，属于协作式约束，不能隔离恶意代码。
- 正则脱敏是 `best-effort` 防线，可能遗漏凭据。不要把密钥写进提示词、会话键或日志。
- 实验性 Codex `app-server` 的无痕仅指原生线程历史。HarnessCue 仍在本机 SQLite 保存任务结果、活动摘要和会话映射。
- 同一服务的重叠目录写入自动串行。清理工作树前建议使用 `dry_run: true` 预览。遇到残余进程告警，请按[使用指南](docs/guide/user-guide.md)核实后再解除风险锁。

## 支持的 Harness

| Harness | 入口探测 | 只读 / 纯文本 | 写入执行 | 原生会话复用 |
| --- | --- | --- | --- | --- |
| OpenAI **Codex** | PATH / WindowsApps Desktop 内置 | 支持 | 支持 | 支持 |
| Anthropic **Claude Code** | PATH / 本机安装 | 支持（含配置路径隔离预检） | 支持 | 支持 |
| **DeepSeek Harness**（`dsh`） | PATH / Desktop 内置 | 支持（含 `.env` 预检与隔离 `DSH_HOME`） | 支持 | 支持 |
| **Antigravity CLI**（`agy`） | PATH / `%LOCALAPPDATA%` | 隔离纯文本 | 支持 | 支持 |
| **GitHub Copilot CLI** | PATH（自动识别并排除 VS Code 引导器） | 隔离纯文本 | 暂不支持（无法完整隔离外部 MCP） | 暂不支持 |

## 环境要求与快速命令

- **运行环境**：Node.js `>= 24.22.1`、pnpm `11`。

```sh
pnpm install         # 安装依赖（运行期仅 smol-toml、yaml；构建期含 esbuild 与 ext-apps）
pnpm build:ui        # 重新构建单文件 MCP Apps 看板 HTML
pnpm doctor          # 诊断本机环境与 5 家 Harness 就绪状态（可加 --json）
pnpm mcp             # 启动标准 stdio MCP 服务
node src/cli.ts --print-config all  # 输出 5 家客户端一键接入配置片段
node scripts/build-ui.ts --check   # 只检查生成的 HTML 是否与源码一致
pnpm check           # 服务端与 UI 类型检查、看板产物一致性校验
pnpm test            # 运行全部自动化与契约测试
```

## 在客户端注册 MCP（stdio 示例）

```json
{
  "mcpServers": {
    "harnesscue": {
      "command": "node",
      "args": ["/path/to/HarnessCue/src/cli.ts"]
    }
  }
}
```

## 文档索引

项目需求、架构设计与开发规范见[文档导航](docs/README.md)，接入与操作细节见[使用指南](docs/guide/user-guide.md)，变更记录见[更新日志](CHANGELOG.md)。
