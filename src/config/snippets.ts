import { fileURLToPath } from 'node:url'
import { stringify } from 'yaml'
import { appVersion } from '../contracts/tools.ts'
import type { HarnessId } from '../contracts/agents.ts'

type Snippet = { instructions: string; files: Record<string, string>; command?: string }
const json = (object: unknown) => JSON.stringify(object, null, 2)
const quote = (value: string) =>
  "'" +
  (process.platform === 'win32'
    ? value.replace(/['\u2018-\u201b]/g, (mark) => mark + mark)
    : value.replaceAll("'", "'\\''")) +
  "'"

export function snippets(
  cli = fileURLToPath(new URL('../cli.ts', import.meta.url)),
  node = process.execPath,
  readOnly = false
): Record<HarnessId, Snippet> {
  const server = { command: node, args: readOnly ? [cli, '--read-only'] : [cli] }
  const servers = json({ mcpServers: { harnesscue: server } })
  return {
    antigravity: {
      instructions: '将两个文件保存到同一 harnesscue 插件目录，检查后从上级目录安装。',
      files: {
        'plugin.json': json({
          name: 'harnesscue',
          version: appVersion,
          description: '本机多 Harness 委派与任务看板'
        }),
        'mcp_config.json': servers
      },
      command: 'agy plugin validate ./harnesscue\nagy plugin install ./harnesscue'
    },
    codex: {
      instructions: '合并到 CODEX_HOME 下的 config.toml（默认 ~/.codex/config.toml）。',
      files: {
        'config.toml':
          '[mcp_servers.harnesscue]\ncommand = ' +
          JSON.stringify(node) +
          '\nargs = ' +
          JSON.stringify(server.args)
      }
    },
    claude: {
      instructions:
        '可选项目根目录 .mcp.json，或执行用户级注册命令，二选一。命令适用于 ' +
        (process.platform === 'win32' ? 'PowerShell' : 'POSIX shell') +
        '。',
      files: { '.mcp.json': servers },
      command:
        'claude mcp add --transport stdio --scope user harnesscue -- ' +
        [node, ...server.args].map(quote).join(' ')
    },
    dsh: {
      instructions:
        '确认目标 profile 已提供 @deepseek-ai/dsh-mcp-client，再合并到该 profile 的 cordis.patch.yml。',
      files: {
        'cordis.patch.yml': stringify([
          {
            insert: [
              {
                id: 'mcp-harnesscue',
                name: '@deepseek-ai/dsh-mcp-client',
                config: { serverName: 'harnesscue', transport: 'stdio', ...server }
              }
            ]
          }
        ]).trimEnd()
      }
    },
    copilot: {
      instructions: '合并到 ~/.copilot/mcp-config.json 的 mcpServers 中。',
      files: {
        'mcp-config.json': json({
          mcpServers: { harnesscue: { type: 'local', ...server, tools: ['*'] } }
        })
      }
    }
  }
}

export function printConfig(args: string[]) {
  const config = snippets(undefined, undefined, args.includes('--read-only'))
  const positional = args.filter((arg) => arg !== '--json' && arg !== '--read-only')
  const target = positional[0] ?? 'all'
  if (
    positional.length > 1 ||
    new Set(args).size !== args.length ||
    (target !== 'all' && !Object.hasOwn(config, target))
  )
    throw new Error(
      '用法：--print-config [antigravity|codex|claude|dsh|copilot|all] [--read-only] [--json]'
    )
  const entries = Object.entries(config).filter(([id]) => target === 'all' || id === target)
  if (args.includes('--json')) return json(Object.fromEntries(entries))
  return entries
    .map(([id, s]) =>
      [
        '## ' + id,
        s.instructions,
        ...Object.entries(s.files).map(([file, text]) => file + '\n' + text),
        s.command
      ]
        .filter(Boolean)
        .join('\n\n')
    )
    .join('\n\n')
}
