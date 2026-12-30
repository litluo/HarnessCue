import { DomainError } from './utils.ts'
import { harnessNames, modelArguments } from '../contracts/agents.ts'
import { isEffortId, isModelId } from '../harnesses/models.ts'
import { cliPaths, emptyCatalog, parseReply, pathApi, versionParser } from './shared.ts'
import type { Catalog, HarnessAdapter } from './types.ts'
import { helpChoices, helpOption } from './help.ts'
import { textActivity } from './activity.ts'

const id = 'copilot'
const fallbackModels = ['fusion', 'claude-sonnet-5.5', 'gpt-6.1-sol', 'gpt-6.1-terra']
function args(model: string | null, effort: string | null, catalog?: Catalog) {
  const flag =
    isEffortId(effort) && catalog?.cliEfforts.includes(effort)
      ? catalog.copilotEffortFlag
      : undefined
  if (effort && !flag) throw new DomainError('Copilot 当前入口不支持显式 effort=' + effort + '。')
  return modelArguments({ harness: id, model, effort }, flag)
}
const flags = ['--silent', '--no-custom-instructions', '--no-auto-update', '--disable-builtin-mcps']
const buildTextCall: HarnessAdapter['buildTextCall'] = ({ model, effort, catalog }) => ({
  scratch: true,
  flags: [...flags, '--deny-tool=*', ...args(model, effort, catalog)]
})
const shimNote = 'VS Code 启动器仅用于交互引导，请安装独立 Copilot CLI 或手动指定真实二进制路径'
const isShim = (path: string) =>
  /(?:^|[\\/])(?:copilot-shim|github\.copilot-chat[\\/]copilotCli)(?:[\\/]|$)/i.test(path)

export const copilot: HarnessAdapter = {
  id,
  name: harnessNames[id],
  parseStreamLine: textActivity,
  parseVersion: versionParser([
    /^(?:GitHub\s+)?Copilot(?:\s+CLI)?\s+v?(\d+\.\d+(?:\.\d+)?(?:[-+][\w.-]+)?)$/i,
    /^v?(\d+\.\d+(?:\.\d+)?(?:[-+][\w.-]+)?)\s*\((?:GitHub\s+)?Copilot(?:\s+CLI)?\)$/i
  ]),
  capabilities: {
    supportsFast: false,
    supportsEffort: true,
    supportsEphemeral: false,
    supportsWrite: false,
    supportsWorkspaceRead: false,
    supportsSessionResume: false,
    sandboxLevel: 'tool-permission',
    sessionNote:
      'Copilot CLI 沿用原生会话行为。对话以纯文本只读模式在临时目录运行。无法确认自定义 MCP 已全部禁用，拒绝写入。'
  },
  discoverPaths(env) {
    const { LOCALAPPDATA } = env.env
    const api = pathApi(env.platform)
    return cliPaths(
      id,
      env,
      env.platform === 'win32' && LOCALAPPDATA ? [api.join(LOCALAPPDATA, 'GitHubCopilotCLI')] : []
    )
  },
  classifyPath(entry, realPath) {
    if (!isShim(entry.path) && !isShim(realPath)) return entry
    return {
      ...entry,
      source: entry.source === 'custom' ? 'custom' : 'desktop-bundled',
      sourceLabel: entry.source === 'custom' ? entry.sourceLabel : 'VS Code 启动器',
      skipVerifyReason: shimNote
    }
  },
  async probeCatalog(query, _workspace, base) {
    if (base) return base
    const help = await query(['--help']).catch(() => '')
    const listed = helpChoices(helpOption(help, '--model') ?? '', isModelId)
    const models = listed.length ? listed : [...fallbackModels]
    for (const flag of ['--reasoning-effort', '--effort'] as const) {
      const levels = helpChoices(helpOption(help, flag) ?? '', isEffortId)
      if (levels.length)
        return { ...emptyCatalog(), models, cliEfforts: levels, copilotEffortFlag: flag }
    }
    return { ...emptyCatalog(), models }
  },
  modelArguments: args,
  catalogForEffort: true,
  buildTextCall,
  buildWorkspaceReadCall: buildTextCall,
  buildWriteCall() {
    throw new DomainError('Copilot 无法保证禁用用户、项目和插件 MCP，拒绝写入。')
  },
  parseReply: parseReply((stdout) => stdout)
}
