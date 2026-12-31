import { spawn } from 'node:child_process'
import { homedir } from 'node:os'
import { join } from 'node:path'
import {
  appVersion,
  type ThreadPage,
  type ThreadQuery,
  type ThreadSummary,
  type ThreadTurn
} from '../contracts/tools.ts'
import { record } from '../harnesses/models.ts'
import { childEnvironment } from '../runner/environment.ts'
import { statusBudget } from '../storage/tasks.ts'
import {
  blocked,
  type ConfigFingerprints,
  checkMdm,
  collectEnabledMcp,
  configuredMcpServers,
  disable,
  mcpBase,
  mcpDisableFlags,
  projectRootMarkers,
  projectSources,
  readCloudPolicies,
  readLayer,
  requireDisabledManagedMcp,
  systemConfigSources,
  variants
} from './codex-config.ts'
import { codexPlatformPolicy } from './codex-platform-policy.ts'
import { sanitizeActivityText } from './redaction.ts'
import { executableCommand, stopTree } from './shared.ts'
import { DomainError, isNativeSessionId } from './utils.ts'

const invalid = () => new DomainError('Codex 会话查询返回无效数据。')
const stderrLimit = 1024 * 1024
const frameLimit = 8 * 1024 * 1024
type Row = Record<string, unknown>
type Request = (
  method:
    | 'initialize'
    | 'config/read'
    | 'thread/list'
    | 'thread/read'
    | 'thread/turns/list'
    | 'thread/items/list',
  params: object
) => Promise<Row>

async function* frames(stdout: NodeJS.ReadableStream) {
  let total = 0,
    length = 0
  let chunks: Buffer[] = []
  for await (const chunk of stdout as AsyncIterable<Buffer>) {
    total += chunk.length
    if (total > 32 * 1024 * 1024) throw new DomainError('Codex 会话查询 stdout 超过 32 MiB。')
    let start = 0
    while (start < chunk.length) {
      const end = chunk.indexOf(10, start)
      const part = chunk.subarray(start, end < 0 ? undefined : end)
      length += part.length
      if (length > frameLimit)
        throw new DomainError('Codex 会话查询单帧超过 8 MiB，请缩小查询范围。')
      chunks.push(part)
      if (end < 0) break
      const line = Buffer.concat(chunks, length).toString()
      chunks = []
      length = 0
      start = end + 1
      if (line.trim()) yield record(JSON.parse(line))
    }
  }
}

async function isolationFlags(cwd: string) {
  const home = process.env.CODEX_HOME || join(homedir(), '.codex')
  const policy = await codexPlatformPolicy.read()
  if (!policy.macPreferencesUnforced) await checkMdm()
  const files: ConfigFingerprints = new Map()
  const base = await Promise.all(
    systemConfigSources(home, policy).map((source) => readLayer(files, source))
  )
  const cached = await readCloudPolicies(files, home)
  const projects = await projectSources(cwd, projectRootMarkers([...base, ...cached]))
  const local = await Promise.all(projects.map((source) => readLayer(files, source)))
  const layers = [...base, ...cached, ...local]
  for (const layer of layers) if (layer.kind === 'managed') requireDisabledManagedMcp(layer.config)
  const user = base.find((layer) => layer.kind === 'user')!.config
  const servers = configuredMcpServers(layers.flatMap((layer) => variants(layer.config)))
  return [
    '-c',
    mcpBase,
    ...mcpDisableFlags(configuredMcpServers([user]), servers),
    ...disable(blocked),
    'app-server'
  ]
}

export async function queryThreads(
  path: string,
  query: ThreadQuery,
  signal: AbortSignal,
  budget = statusBudget - 1024,
  timeoutMs = 30000
): Promise<ThreadPage> {
  signal.throwIfAborted()
  const env = childEnvironment()
  const cwd = process.cwd()
  const flags = await isolationFlags(cwd)
  signal.throwIfAborted()
  const { command, args, script } = executableCommand(path, flags, process.platform, env)
  const child = spawn(command, args, {
    cwd,
    env,
    windowsHide: true,
    windowsVerbatimArguments: script,
    detached: process.platform !== 'win32'
  })
  const disconnect = () => child.stdout.destroy()
  child.once('exit', disconnect)
  child.on('error', disconnect)
  child.stdin.on('error', disconnect)
  child.stderr.on('error', disconnect)
  let stderrBytes = 0
  child.stderr.on('data', (chunk: Buffer) => {
    stderrBytes += chunk.length
    if (stderrBytes > stderrLimit) {
      child.stderr.pause()
      disconnect()
    }
  })
  child.stdout.on('error', () => {})
  let timedOut = false,
    seq = 0
  const timer = setTimeout(() => {
    timedOut = true
    disconnect()
  }, timeoutMs)
  signal.addEventListener('abort', disconnect, { once: true })
  const stream = frames(child.stdout)
  const send = (message: object) => child.stdin.write(JSON.stringify(message) + '\n')
  const request: Request = async (method, params) => {
    signal.throwIfAborted()
    const id = ++seq
    send({ id, method, params })
    while (true) {
      const { value: msg, done } = await stream.next()
      if (done || stderrBytes > stderrLimit) throw invalid()
      if (typeof msg.method === 'string') {
        if (msg.id !== undefined)
          send({ id: msg.id, error: { code: -32601, message: 'Method not found' } })
        if (msg.method === 'mcpServer/startupStatus/updated')
          throw new DomainError('检测到子级 MCP 启动，已中止查询。')
        continue
      }
      if (msg.id !== id || msg.error)
        throw new DomainError('Codex 原生会话查询失败，请检查版本、会话 ID 和游标。')
      return record(msg.result)
    }
  }
  try {
    await request('initialize', {
      clientInfo: { name: 'harnesscue', version: appVersion },
      capabilities: {}
    })
    send({ method: 'initialized', params: {} })
    const { config } = await request('config/read', { cwd, includeLayers: false })
    const enabled: ReturnType<typeof configuredMcpServers> = new Map()
    collectEnabledMcp(config, enabled)
    const features = record(config.features)
    if (enabled.size || features.plugins !== false || features.apps !== false)
      throw new DomainError('无法确认 Codex MCP、plugins 和 apps 已全部禁用，拒绝查询。')
    const result = await readPage(query, request, budget)
    signal.throwIfAborted()
    return result
  } catch (error) {
    signal.throwIfAborted()
    if (stderrBytes > stderrLimit) throw new DomainError('Codex 会话查询 stderr 超过 1 MiB。')
    if (timedOut) throw new DomainError('Codex 原生会话查询超时。')
    if (error instanceof DomainError) throw error
    throw new DomainError('Codex 会话查询连接中断或协议错误。')
  } finally {
    clearTimeout(timer)
    signal.removeEventListener('abort', disconnect)
    await stopTree(child)
    child.stdin.destroy()
    child.stdout.destroy()
    child.stderr.destroy()
  }
}

const number = (value: unknown) =>
  typeof value === 'number' && Number.isFinite(value) ? value : undefined
const tag = (value: unknown) => (typeof value === 'string' ? value : record(value).type)
function rows(data: unknown): unknown[] {
  if (!Array.isArray(data)) throw invalid()
  return data
}

async function readPage(query: ThreadQuery, request: Request, budget: number) {
  let truncated = false
  let privateValues: string[] = []
  function text(value: unknown, max = 256) {
    if (typeof value !== 'string') return
    let filtered = value
    for (const secret of privateValues) filtered = filtered.replaceAll(secret, '[REDACTED]')
    let safe = sanitizeActivityText(filtered)
    for (const secret of privateValues) safe = safe.replaceAll(secret, '[REDACTED]')
    safe = safe.toWellFormed()
    if (safe.length <= max) return safe
    truncated = true
    return safe.slice(0, max).replace(/[\uD800-\uDBFF]$/, '')
  }
  function summary(value: unknown): ThreadSummary {
    const row = record(value)
    if (!isNativeSessionId(row.id)) throw invalid()
    const path = typeof row.path === 'string' ? row.path : ''
    privateValues = [
      ...new Set([
        path,
        path.replaceAll('\\', '/'),
        JSON.stringify(path).slice(1, -1),
        record(row.gitInfo).originUrl
      ])
    ]
      .filter((v): v is string => typeof v === 'string' && v.length > 0)
      .sort((a, b) => b.length - a.length)
    return {
      thread_id: text(row.id)!,
      name: text(row.name),
      preview: text(row.preview, 4096),
      cwd: text(row.cwd, 4096),
      model: text(row.model),
      effort: text(row.reasoningEffort),
      status: text(tag(row.status)),
      source: text(tag(row.source)),
      ephemeral: typeof row.ephemeral === 'boolean' ? row.ephemeral : undefined,
      created_at: number(row.createdAt),
      updated_at: number(row.updatedAt),
      git_branch: text(record(row.gitInfo).branch)
    }
  }
  function cursor(page: Row) {
    const next = page.nextCursor
    if (next == null) return
    if (typeof next === 'string' && next.trim() && next.length <= 512 && text(next, 512) === next)
      return next
    truncated = true
    return
  }
  // The items cursor is independent of the turns cursor. Only attach items from selected turns.
  async function appendOutputs(threadId: string, byId: Map<string, ThreadTurn>) {
    const seen = new Set<string>()
    let next: string | undefined,
      count = 0
    for (let i = 0; i < 8; i++) {
      const items = await request('thread/items/list', { threadId, limit: 100, cursor: next })
      for (const entry of rows(items.data)) {
        const { turnId, item: raw } = record(entry)
        const turn = typeof turnId === 'string' ? byId.get(turnId) : undefined
        if (!turn) continue
        const item = record(raw)
        if (
          typeof item.type !== 'string' ||
          !['commandExecution', 'mcpToolCall', 'dynamicToolCall', 'webSearch'].includes(item.type)
        )
          continue
        if (++count > 100) {
          truncated = true
          return
        }
        const outputs = (turn.outputs ??= [])
        outputs.push({
          type: text(item.type)!,
          command: text(item.command, 1024),
          name: text(item.tool ?? item.name ?? item.query),
          status: text(tag(item.status)),
          exit_code: number(item.exitCode),
          output: text(item.aggregatedOutput ?? item.output, 4096)
        })
      }
      next = cursor(items)
      if (!next) return
      if (seen.has(next)) {
        truncated = true
        return
      }
      seen.add(next)
    }

    truncated = true
  }

  let result: ThreadPage
  if (query.action === 'list') {
    const limit = query.limit ?? 20
    const page = await request('thread/list', {
      limit,
      searchTerm: query.query,
      cwd: query.cwd,
      cursor: query.cursor
    })
    const data = rows(page.data)
    if (data.length > limit) throw pageTooLarge()
    result = { threads: data.slice(0, limit).map(summary), next_cursor: cursor(page), truncated }
  } else {
    const threadId = query.thread_id
    if (!isNativeSessionId(threadId)) throw invalid()
    const meta = await request('thread/read', { threadId, includeTurns: false })
    if (record(meta.thread).id !== threadId) throw invalid()
    const thread = summary(meta.thread)
    const limit = query.turn_limit ?? 5
    const page = await request('thread/turns/list', {
      threadId,
      limit,
      sortDirection: query.order ?? 'desc',
      cursor: query.cursor
    })
    const turns: ThreadTurn[] = []
    const byId = new Map<string, ThreadTurn>()
    for (const value of rows(page.data)) {
      if (turns.length >= limit) throw pageTooLarge()
      const row = record(value)
      if (!isNativeSessionId(row.id)) throw invalid()
      const turn: ThreadTurn = {
        turn_id: text(row.id)!,
        status: text(tag(row.status)),
        started_at: number(row.startedAt),
        completed_at: number(row.completedAt),
        duration_ms: number(row.durationMs),
        messages: []
      }
      for (const entry of rows(row.items)) {
        const item = record(entry)
        if (turn.messages.length >= 64) {
          truncated = true
          break
        }
        if (item.type === 'userMessage' && Array.isArray(item.content)) {
          const parts: string[] = []
          for (const part of item.content) {
            const block = record(part)
            if (block.type === 'text' && typeof block.text === 'string') parts.push(block.text)
          }
          if (parts.length) turn.messages.push({ role: 'user', text: text(parts.join(''), 16384)! })
        } else if (item.type === 'agentMessage' && typeof item.text === 'string') {
          turn.messages.push({
            role: 'assistant',
            text: text(item.text, 16384)!,
            phase: text(item.phase)
          })
        }
      }
      turns.push(turn)
      byId.set(row.id, turn)
    }
    if (query.include_outputs && turns.length) await appendOutputs(threadId, byId)
    result = { thread, turns, next_cursor: cursor(page), truncated }
  }
  return fitPage(result, budget)
}

const pageTooLarge = () =>
  new DomainError('会话分页超出响应预算，请缩小 limit 或 turn_limit，或缩短请求 ID 后重试。')
// Measure the escaped MCP text block. Keep the page's IDs and cursor as long as possible.
function fitPage(page: ThreadPage, budget: number) {
  const fits = () => Buffer.byteLength(JSON.stringify(JSON.stringify(page))) <= budget
  if (fits()) return page
  page.truncated = true
  for (let max = 8192; max >= 64; max /= 2) {
    const clip = (s: string) => s.slice(0, max).replace(/[\uD800-\uDBFF]$/, '')
    for (const row of 'threads' in page ? page.threads : [page.thread]) {
      if (row.preview) row.preview = clip(row.preview)
      if (row.cwd) row.cwd = clip(row.cwd)
    }
    if ('turns' in page)
      for (const turn of page.turns) {
        for (const msg of turn.messages) msg.text = clip(msg.text)
        for (const item of turn.outputs ?? []) {
          if (item.output) item.output = clip(item.output)
          if (item.command) item.command = clip(item.command)
        }
      }
    if (fits()) return page
  }
  // Dropping any row would make the upstream cursor skip it.
  throw pageTooLarge()
}
