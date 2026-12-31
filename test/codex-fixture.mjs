import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createInterface } from 'node:readline'

const flags = process.argv.slice(2)
const offline = flags.some((f) => f.startsWith('chatgpt_base_url='))
const root = process.env.FIXTURE_ROOT
const log = (event, extra = {}) =>
  appendFileSync(
    join(root, 'rpc.log'),
    JSON.stringify({ event, pid: process.pid, offline, ...extra }) + '\n'
  )
const tierOverride = flags.find((arg) => arg.startsWith('service_tier='))?.split('=')[1]
function serviceTier() {
  if (tierOverride) return tierOverride
  const config = join(root, 'codex', 'config.toml')
  if (existsSync(config))
    return /^service_tier\s*=\s*"([^"]+)"/m.exec(readFileSync(config, 'utf8'))?.[1]
}
const configuredTier = serviceTier()
const send = (message) => console.log(JSON.stringify(message))
const respond = (id, result) => send({ id, result })
let threads = 0,
  turns = 0,
  current,
  timer
const settings = () =>
  existsSync(join(root, 'thread.json'))
    ? JSON.parse(readFileSync(join(root, 'thread.json'), 'utf8'))
    : {}
log('spawn', {
  flags,
  depth: process.env.HARNESSCUE_DEPTH,
  proxy: offline ? process.env.HTTPS_PROXY : undefined,
  cwd: process.cwd()
})
const notify = (method, params = {}) => send({ method, params: { ...current, ...params } })
function complete(status = 'completed') {
  clearInterval(timer)
  notify('turn/completed', { turn: { id: current.turnId, status, items: [], error: null } })
}

function handle(line) {
  const { id, method, params, error } = JSON.parse(line)
  if (error) {
    log('denied', { id })
    return
  }
  const tier = method === 'config/read' ? (settings().configTier ?? configuredTier) : configuredTier
  log(method, { params, serviceTier: method === 'config/read' ? tier : undefined })
  if (method === 'initialize') return respond(id, { userAgent: 'fixture' })
  if (method === 'initialized') return
  if (method === 'config/read') {
    const enabled =
      existsSync(join(root, 'refuse')) || !flags.includes('mcp_servers.discovered.enabled=false')
    respond(id, {
      config: {
        sandbox_workspace_write: settings().sandbox,
        service_tier: tier,
        mcp_servers: { discovered: { command: 'never', enabled } },
        model: settings().noConfig ? undefined : 'alpha'
      },
      layers: []
    })
    return
  }
  if (offline) throw Error('offline probe must not run a model')
  if (method === 'thread/start') {
    if (params.ephemeral !== true) throw Error('persistent history forbidden')
    if (existsSync(join(root, 'mutate')))
      writeFileSync(join(process.env.CODEX_HOME, 'config.toml'), '# drift')
    const start = () => {
      const opts = settings()
      const model = opts.noConfig ? opts.model : (params.model ?? 'alpha')
      const ephemeral = opts.omit
        ? undefined
        : Object.hasOwn(opts, 'ephemeral')
          ? opts.ephemeral
          : true
      const threadId = 'thread-' + process.pid + '-' + ++threads
      const thread = {
        id: threadId,
        serviceTier: opts.threadTier,
        sessionId: threadId,
        forkedFromId: null,
        parentThreadId: null,
        ephemeral,
        preview: '',
        section: null,
        sectionEnteredAt: null,
        projectId: null,
        historyMode: 'legacy',
        modelProvider: 'openai',
        model: model ?? null,
        reasoningEffort: opts.reasoningEffort ?? 'medium',
        createdAt: 1,
        updatedAt: 1,
        recencyAt: null,
        status: { type: 'idle' },
        path: null,
        cwd: params.cwd,
        cliVersion: '1.0',
        source: 'appServer',
        originator: null,
        threadSource: null,
        agentNickname: null,
        agentRole: null,
        gitInfo: null,
        name: null,
        turns: []
      }
      respond(id, {
        thread,
        model,
        modelProvider: 'openai',
        serviceTier: opts.resultTier ?? tier ?? null,
        disabledPluginIds: [],
        instructionSources: [],
        cwd: params.cwd,
        approvalPolicy: 'never',
        approvalsReviewer: 'user',
        sandbox: { type: params.sandbox === 'workspace-write' ? 'workspaceWrite' : 'readOnly' },
        reasoningEffort: opts.reasoningEffort ?? 'medium'
      })
    }
    if (existsSync(join(root, 'delay-start'))) return setTimeout(start, 350)
    return start()
  }
  if (method === 'turn/interrupt') {
    respond(id, {})
    if (prompt !== 'ignore-interrupt') complete('interrupted')
    return
  }
  if (method !== 'turn/start') throw Error('unexpected request')
  current = { threadId: params.threadId, turnId: 'turn-' + ++turns }
  prompt = params.input[0].text
  respond(id, { turn: { id: current.turnId, status: 'inProgress' } })
  notify('turn/started', { turn: { id: current.turnId } })
  const delta = (text) => notify('item/agentMessage/delta', { itemId: 'message', delta: text })
  if (prompt === 'stderr-a') {
    process.stderr.write('Authorization: Bearer ')
    setTimeout(() => {
      process.stderr.write('MOCKSECRET idle\n')
      log('late-stderr')
    }, 80)
  }
  if (prompt === 'stderr-b') process.stderr.write('MOCKSECRET\n')
  if (prompt === 'missing-thread' || prompt === 'missing-turn' || prompt === 'missing-status') {
    const turn = { id: current.turnId, status: 'completed', items: [], error: null }
    if (prompt === 'missing-turn') delete turn.id
    if (prompt === 'missing-status') delete turn.status
    const params = { ...current, turn }
    if (prompt === 'missing-thread') delete params.threadId
    delta('not a valid answer')
    return send({ method: 'turn/completed', params })
  }
  if (prompt === 'old-approval') {
    send({
      id: 87,
      method: 'item/commandExecution/requestApproval',
      params: { ...current, threadId: 'thread-old' }
    })
    send({
      id: 88,
      method: 'item/tool/requestUserInput',
      params: { ...current, turnId: 'turn-old' }
    })
  }
  if (prompt === 'late-commentary') {
    for (const [itemId, phase, text] of [
      ['A', 'partial_answer', 'token='],
      ['B', 'commentary', 'progress update '],
      ['C', 'final_answer', 'MOCKSECRET end']
    ]) {
      const item = { id: itemId, type: 'agentMessage', phase, text }
      notify('item/started', { item: { ...item, phase: itemId === 'B' ? null : phase, text: '' } })
      for (const delta of itemId === 'C' ? ['MOCKSECRET ', 'end'] : [text])
        notify('item/agentMessage/delta', { itemId, delta })
      notify('item/completed', { item })
    }
    notify('item/completed', { item: { type: 'fileChange', changes: [] } })
    timer = setInterval(() => {
      if (existsSync(join(root, 'release'))) complete()
    }, 20)
    return
  }
  if (prompt === 'messages') {
    const items = []
    for (const [itemId, phase, text] of [
      ['one', 'partial_answer', 'part one '],
      ['two', 'partial_answer', 'part two '],
      ['three', 'partial_answer', 'token='],
      ['note', 'commentary', 'internal progress '],
      ['four', 'final_answer', 'MOCKSECRET end']
    ]) {
      const item = { id: itemId, type: 'agentMessage', phase, text }
      notify('item/started', { item: { ...item, text: '' } })
      notify('item/agentMessage/delta', { itemId, delta: text.slice(0, 3) })
      notify('item/agentMessage/delta', { itemId, delta: text.slice(3) })
      notify('item/completed', { item })
      items.push(item)
    }
    notify('item/reasoning/summaryTextDelta', {
      itemId: 'reason',
      summaryIndex: 0,
      delta: 'unique thought '
    })
    notify('item/completed', {
      item: { id: 'reason', type: 'reasoning', summary: ['unique thought '] }
    })
    for (const type of ['commandExecution', 'fileChange'])
      notify('item/completed', { item: { id: type, type, status: 'declined' } })
    return notify('turn/completed', {
      turn: { id: current.turnId, status: 'completed', items, error: null }
    })
  }
  if (prompt === 'plan' || prompt === 'diff' || prompt === 'bad-progress') {
    let count = 0
    timer = setInterval(() => {
      if (prompt === 'plan') notify('item/plan/delta', { itemId: 'p', delta: 'next' })
      if (prompt === 'diff') notify('turn/diff/updated', { diff: 'sensitive diff' })
      if (prompt === 'bad-progress') {
        notify('turn/diff/updated', { diff: 0 })
        notify('item/plan/delta', { delta: null })
        notify('turn/diff/updated', { threadId: 'other', diff: 'foreign' })
        notify('unrelated', { delta: 'noise' })
      }
      if (++count === 6) {
        delta('done')
        complete()
      }
    }, 250)
    return
  }
  if (prompt === 'crash') process.exit(3)
  if (prompt === 'fail') return notify('turn/failed', { error: { message: 'MOCKSECRET' } })
  if (prompt === 'bad-status') return complete('failed')
  if (prompt === 'error') {
    notify('error', { error: { message: 'MOCKSECRET' }, willRetry: false })
    return complete()
  }
  if (prompt === 'approval') {
    send({ id: 99, method: 'item/commandExecution/requestApproval', params: current })
    return
  }
  if (prompt === 'frame') return delta('x'.repeat(1024 * 1024))
  if (prompt === 'stderr') return process.stderr.write('x'.repeat(1024 * 1024 + 10))
  if (prompt === 'flood') {
    for (let i = 0; i < 18; i++) notify('other', { data: 'a'.repeat(512 * 1024) })
    return
  }
  if (prompt === 'hang' || prompt === 'ignore-interrupt' || prompt === 'foreign') {
    if (prompt === 'foreign')
      timer = setInterval(
        () => notify('item/agentMessage/delta', { turnId: 'other', delta: 'wrong' }),
        120
      )
    return
  }
  if (prompt === 'sandbox-clean' || prompt === 'sandbox-failed') {
    const text = 'Windows sandbox start error'
    notify('item/completed', { item: { type: 'reasoning', summary: [text] } })
    notify('item/commandExecution/outputDelta', { itemId: 'cmd', delta: 'Windows sandbox st' })
    notify('item/commandExecution/outputDelta', { itemId: 'other', delta: 'other output' })
    notify('item/commandExecution/outputDelta', { itemId: 'cmd', delta: 'art error' })
    notify('item/completed', {
      item: {
        type: 'commandExecution',
        id: 'cmd',
        status: prompt === 'sandbox-clean' ? 'completed' : 'failed',
        command: 'grep sandbox setup failed'
      }
    })
    delta(text)
    complete()
    return
  }
  if (prompt === 'net-app-recover') {
    notify('error', { willRetry: true, error: { message: 'stream disconnected' } })
    notify('item/completed', {
      item: {
        type: 'commandExecution',
        status: 'failed',
        exitCode: 1,
        aggregatedOutput: 'sandbox setup failed'
      }
    })
    delta('ok token=MOCKSECRET')
    complete()
    return
  }
  if (prompt === 'net-loop') {
    timer = setInterval(
      () => notify('error', { willRetry: true, error: { message: 'temporary' } }),
      120
    )
    return
  }
  if (prompt === 'busy') {
    let count = 0
    timer = setInterval(() => {
      delta('tick ')
      if (++count === 9) complete()
    }, 300)
    return
  }
  if (prompt === 'redact') {
    for (const part of [
      'https://user:',
      'MOCKSECRET',
      '@example.invalid ',
      'Bearer',
      ' MOCKSECRET'
    ]) {
      delta(part)
      notify('item/reasoning/summaryTextDelta', { delta: part })
    }
    process.stderr.write('Authorization: Bearer\nMOCKSECRET\n')
    notify('item/started', {
      item: { type: 'commandExecution', command: 'git status --token=MOCKSECRET' }
    })
    notify('item/completed', {
      item: { type: 'fileChange', changes: [{ path: 'secret=MOCKSECRET' }] }
    })
    timer = setInterval(() => {
      if (existsSync(join(root, 'release'))) complete()
    }, 20)
    return
  }
  const text = JSON.stringify({ pid: process.pid, thread: current.threadId })
  delta(text)
  notify('item/completed', { item: { type: 'agentMessage', id: 'message', text } })
  notify('thread/tokenUsage/updated', {
    tokenUsage: {
      total: { totalTokens: 999 },
      last: {
        inputTokens: 12,
        cachedInputTokens: 5,
        outputTokens: 7,
        totalTokens: 19
      }
    }
  })
  complete()
}
let prompt = ''
function end() {
  log('end')
  process.exit(0)
}
if (process.env.FIXTURE_INPUT) {
  let count = 0
  setInterval(() => {
    const lines = readFileSync(process.env.FIXTURE_INPUT, 'utf8').split('\n')
    while (count < lines.length - 1) {
      const line = lines[count++]
      if (line === 'EOF') end()
      handle(line)
    }
  }, 10)
} else {
  const lines = createInterface({ input: process.stdin })
  lines.on('line', handle)
  lines.on('close', end)
}
