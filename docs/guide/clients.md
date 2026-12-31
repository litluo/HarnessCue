# HarnessCue 客户端配置指南

> 类型：使用指南
> 状态：有效
> 维护人：litluo
> 创建：2026-12-30
> 更新：2026-12-31
> 关联：[文档导航](../README.md)、[使用指南](user-guide.md)
> 工作状态：已审阅

完成[安装](../../README.md)后，在 HarnessCue 仓库根目录运行下方命令。选择当前对话所在的宿主。被委派的目标只需在本机安装并登录，无需逐个注册 MCP。

## 生成配置与授权

每节前两条命令分别生成完整读写和只读异步配置，**二选一**。最后一条用于写入后的自检。生成器只打印模板，自动填入当前 Node 与入口脚本的绝对路径。移动仓库或更换 Node 后请重新生成。可加 `--json` 供脚本读取 `files`、`instructions` 和可选的 `command`。

修改前备份原文件，保留其他服务、权限和环境变量。已有同名注册时更新原项。只读服务允许启动、等待和取消只读任务，禁止写入、工作树管理和重置会话。需要限制工具时，可用以下只读白名单。

```json
[
  "harness_list", "harness_ask", "harness_start", "harness_status",
  "harness_cancel", "harness_sessions", "harness_open_monitor", "harness_app_snapshot"
]
```

最后一项是 App 私有工具，仅供看板刷新和保存入口排序。启用看板时应同时放行它和 `harness_open_monitor`。完整模式若需写入与工作树操作，还要允许 `harness_run` 和 `harness_worktrees`。工具白名单不能替代服务端 `--read-only`。

## Antigravity

```sh
node src/cli.ts --print-config antigravity
node src/cli.ts --print-config antigravity --read-only
node src/cli.ts --doctor --client antigravity
```

1. 在插件工作目录下创建 `harnesscue/`，分别把模板的两个 JSON 文件保存为 `harnesscue/plugin.json` 与 `harnesscue/mcp_config.json`。后者的服务节点是 `mcpServers.harnesscue`。
2. 在插件目录的上一级运行以下命令，校验通过后再安装。

   ```sh
   agy plugin validate ./harnesscue
   agy plugin install ./harnesscue
   ```

3. 在客户端启用插件。全局插件配置常见位置为 `~/.gemini/config/plugins/harnesscue/mcp_config.json`。若已在 `~/.gemini/antigravity/mcp_config.json` 注册同名服务，请避免重复安装。

支持 MCP Apps 的版本可从对话打开看板。若工具带插件前缀，请在宿主授权页核对实际名称。参见 [Antigravity 插件文档](https://antigravity.google/docs/build-plugins/)。

## Codex

```sh
node src/cli.ts --print-config codex
node src/cli.ts --print-config codex --read-only
node src/cli.ts --doctor --client codex
```

将生成的 `[mcp_servers.harnesscue]` 表合入 `$CODEX_HOME/config.toml`，默认是 `~/.codex/config.toml`。只读模板已包含 `tool_timeout_sec = 180`、启动参数 `--read-only` 和上方八项 `enabled_tools`。耗时审阅请用 `harness_start`，通过 `harness_status` 分次等待。

需要看板时，单独合并以下全局设置。已有 `[features]` 表时只更新键值，避免重复声明表或覆盖其他功能。

```toml
[features]
enable_mcp_apps = true
```

检查服务的 `disabled_tools` 是否又禁用了 `harness_app_snapshot`。重载 MCP 后，在新会话中验证打开和刷新。参见 [Codex MCP 配置](https://developers.openai.com/codex/mcp/)。

## Claude Code

```sh
node src/cli.ts --print-config claude
node src/cli.ts --print-config claude --read-only
node src/cli.ts --doctor --client claude
```

- **用户级**：执行模板输出的完整 `claude mcp add --transport stdio --scope user …` 命令，保留生成的引号。用户配置通常位于 `~/.claude.json`，自定义目录由 `CLAUDE_CONFIG_DIR` 指定。
- **项目级**：将模板中的 `mcpServers.harnesscue` 合入目标项目根目录的 `.mcp.json`，按客户端提示信任该项目服务。不要把含本机绝对路径的模板直接提交到共享仓库。

选择一个作用域后运行 `claude mcp list`。项目级自检须从目标项目根目录运行，可使用已安装的 `harnesscue --doctor --client claude` 或将命令中的 `src/cli.ts` 换成生成模板里的入口路径。若存在冲突，核对项目文件、用户配置的 `projects` 对应项及根级服务。参见 [Claude Code MCP 文档](https://code.claude.com/docs/en/mcp)。

## DeepSeek Harness (`dsh`)

```sh
node src/cli.ts --print-config dsh
node src/cli.ts --print-config dsh --read-only
node src/cli.ts --doctor --client dsh
```

确认当前 profile 已可加载 [DSH MCP 客户端](https://github.com/deepseek-ai/deepseek-harness/blob/master/packages/mcp/mcp-client/README.md)。将生成的 YAML 列表项合入 `$DSH_HOME/profiles/<profile>/cordis.patch.yml`，桌面端通常为 `~/.dsh/profiles/desktop/cordis.patch.yml`。

保留已有补丁和缩进。若已存在 `id: mcp-harnesscue`，更新其 `config` 中的 `command` 和 `args`，核对 `serverName: harnesscue`、`transport: stdio`，并检查后续同 ID 补丁是否再次禁用服务。已通过客户端设置注册时避免重复插入。自检依次查找 desktop、headless、web，其他 profile 请核对实际加载路径。

## GitHub Copilot CLI

```sh
node src/cli.ts --print-config copilot
node src/cli.ts --print-config copilot --read-only
node src/cli.ts --doctor --client copilot
```

将 `mcpServers.harnesscue` 合入 `~/.copilot/mcp-config.json`，设置了 `COPILOT_HOME` 时使用该目录下的 `mcp-config.json`。保留 `type: "local"` 和模板中的启动参数。模板的 `tools: ["*"]` 放行服务提供的全部工具，可按需改为上文的只读白名单。

Copilot CLI 作为宿主时可以调用其他入口。Copilot 作为被委派目标时目前只支持隔离文本。参见 [Copilot CLI 配置目录](https://docs.github.com/en/copilot/reference/copilot-cli-reference/cli-config-dir-reference)。

## Qoder CN

```sh
node src/cli.ts --print-config qodercn
node src/cli.ts --print-config qodercn --read-only
node src/cli.ts --doctor --client qodercn
```

将生成的 `mcpServers.harnesscue` 合入 `$QODER_CONFIG_DIR/settings.json`（默认 `~/.qoder-cn/settings.json`，`QODER_CONFIG_DIR` 须为绝对路径），或合入项目根目录 `.mcp.json`。被委派使用时，若桌面端与 CLI 登录态分离，按 `node src/cli.ts --doctor` 输出的提示在终端运行一次 `login` 授权即可。

## 五阶段生效验证

| 阶段 | 如何确认 |
| --- | --- |
| 1. 配置写入 | 运行 `node src/cli.ts --doctor --client <目标>`，确认注册、可执行文件、脚本、参数、工具权限和本地 HTML。可加 `--json`。 |
| 2. 服务可启动 | 在宿主 MCP 管理页确认 stdio 进程启动并完成握手。单独运行 `node src/cli.ts` 等待输入属于正常行为。 |
| 3. 工具已发现 | 在宿主工具列表查找 `harness_list` 和 `harness_start`。私有快照工具不会出现在模型工具列表里。 |
| 4. 当前会话可用 | 重载 MCP 或新建会话，请客户端调用 `harness_list`，再选一个就绪目标做纯文本问答。 |
| 5. 看板可用 | 调用 `harness_open_monitor`，手动刷新并确认成功时间更新。仅返回文本摘要时检查宿主的 MCP Apps 支持。 |

`--doctor` 探测本机目标入口，`--doctor --client` 只读检查宿主配置，不执行注册命令。`[FAIL]` 表示检查失败，`[WARN]` 提醒核对设置。完整服务未传 `--read-only` 时会提示确认权限。即使检查通过，仍需在实际客户端验证当前会话和看板。更多说明见[使用指南](user-guide.md#看板)。
