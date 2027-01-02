import {
  App,
  applyDocumentTheme,
  applyHostStyleVariables,
  type McpUiHostContext
} from '@modelcontextprotocol/ext-apps'
import {
  appVersion,
  type WorktreeResult,
  type MonitorSession,
  type MonitorTab,
  type Snapshot
} from '../contracts/tools.ts'
import { harnessNames, type HarnessId } from '../contracts/agents.ts'
import { treeRisk, active, harnesses, sessions, tasks } from './views.ts'

const app = new App({ name: 'HarnessCue Monitor', version: appVersion })
const view = document.querySelector('main')!
const status = document.querySelector<HTMLElement>('#status')!
const notice = document.querySelector<HTMLElement>('#notice')!
const refreshButton = document.querySelector<HTMLButtonElement>('#refresh')!
const auto = document.querySelector<HTMLInputElement>('#auto')!
const dialog = document.querySelector('dialog')!
const tabs = document.querySelectorAll<HTMLButtonElement>('nav button')
let tab: MonitorTab = 'tasks',
  data: Snapshot | undefined
let connected = false,
  busy = false,
  stopped = false,
  timer: number | undefined
let failures = 0,
  lastUpdate = '',
  revision = 0

const state = {
  selectedTaskId: undefined as string | undefined,
  displayedTaskId: undefined as string | undefined,
  pendingTaskId: undefined as string | undefined,
  renderedTab: tab as MonitorTab,
  all: false,
  scanning: undefined as string | undefined,
  following: true,
  anchor: undefined as { seq: string; offset: number } | undefined,
  focus: new Map<MonitorTab, string>(),
  expanded: new Set<string>(),
  scroll: new Map<string, number>()
}
let confirmation:
  | { revision: number; operation: string; target: string; trigger?: HTMLElement; run: () => void }
  | undefined
const back = document.querySelector<HTMLButtonElement>('#back')!
const proceed = document.querySelector<HTMLButtonElement>('#proceed')!
const details = document.querySelector<HTMLElement>('#connection-details')!
const announce = document.querySelector<HTMLElement>('#announce')!
function theme(ctx?: Partial<McpUiHostContext>) {
  if (ctx?.theme) applyDocumentTheme(ctx.theme)
  if (ctx?.styles?.variables) applyHostStyleVariables(ctx.styles.variables)
}
function compareVersions(a: string, b: string) {
  const parse = (value: string) => {
    const match =
      /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([a-zA-Z0-9-]+(?:\.[a-zA-Z0-9-]+)*))?(?:\+[a-zA-Z0-9-]+(?:\.[a-zA-Z0-9-]+)*)?$/.exec(
        value
      )
    if (!match) return
    const pre = match[4]?.split('.')
    if (pre?.some((part) => /^0\d+$/.test(part))) return
    return { core: match.slice(1, 4), pre }
  }
  const left = parse(a),
    right = parse(b)
  if (!left || !right) return 0
  for (let i = 0; i < 3; i++)
    if (left.core[i] !== right.core[i]) return BigInt(left.core[i]) > BigInt(right.core[i]) ? 1 : -1
  if (!left.pre || !right.pre) return Number(!left.pre) - Number(!right.pre)
  for (let i = 0; i < Math.min(left.pre.length, right.pre.length); i++) {
    const x = left.pre[i],
      y = right.pre[i]
    if (x === y) continue
    const nx = /^\d+$/.test(x),
      ny = /^\d+$/.test(y)
    if (nx !== ny) return nx ? -1 : 1
    return (nx ? BigInt(x) > BigInt(y) : x > y) ? 1 : -1
  }
  return left.pre.length - right.pre.length
}
function mismatchedVersion() {
  const version = data?.serverVersion
  return version && version !== appVersion ? version : undefined
}
const operation = document.querySelector<HTMLElement>('#operation')!
const operationText = document.querySelector<HTMLElement>('#operation-text')!
let operationState: 'success' | 'failed' | 'stale' | undefined
function outcome(kind?: typeof operationState, text = '') {
  operationState = kind
  operation.hidden = !kind
  operationText.textContent = text
  operationText.className = kind === 'success' ? 'succeeded' : 'failed'
}
document.querySelector<HTMLButtonElement>('#dismiss-operation')!.onclick = () => outcome()
function message(text = '', success = false) {
  const version = mismatchedVersion()
  let warning = ''
  if (version) {
    const order = compareVersions(appVersion, version)
    const advice =
      order > 0
        ? '后台服务较旧，请在宿主中重载 MCP 服务或重启客户端。'
        : order < 0
          ? '看板页面较旧，请关闭并重新打开看板。'
          : '请在宿主中重载 MCP 服务或重新打开看板。'
    warning = `当前看板版本（${appVersion}）与后台 MCP 服务版本（${version}）不一致，${advice}`
  }
  notice.dataset.success = String(success && !warning)
  const next = [text, warning].filter(Boolean).join(' ')
  if (notice.textContent !== next) notice.textContent = next
  if (notice.hidden !== !next) notice.hidden = !next
}
function fail(error: unknown) {
  message(error instanceof Error ? error.message : '请求失败，请手动刷新。')
}
function scanControls() {
  if (tab !== 'harnesses') return
  const locked = busy || !!state.scanning || stopped || !connected
  for (const button of view.querySelectorAll<HTMLButtonElement>('button')) {
    const id = button.dataset.id
    if (button.dataset.edge !== undefined) {
      button.disabled = locked || button.dataset.edge === 'true'
      continue
    }
    if (button.textContent === '恢复默认顺序') {
      button.disabled = locked
      continue
    }
    if (!id || !(id.endsWith('-rescan') || id.startsWith('inventory-'))) continue
    button.disabled = locked
    if (id === 'inventory-toggle') continue
    const label =
      id === state.scanning
        ? '扫描中…'
        : id === 'inventory-rescan-all'
          ? '全部重新扫描'
          : '重新扫描模型'
    if (button.textContent !== label) button.textContent = label
  }
}
function schedule() {
  clearTimeout(timer)
  const enabled = connected && !stopped && auto.checked && !document.hidden && !dialog.open
  const hot = data?.tasks.some(active) || (data?.detail && active(data.detail))
  const interval = failures ? [5000, 10000, 30000][Math.min(2, failures - 1)] : hot ? 2500 : 30000
  const connection = !connected || stopped ? '未连接' : failures ? '刷新失败' : '已连接'
  if (announce.textContent !== connection) announce.textContent = connection
  status.textContent = [
    connection,
    data ? (data.readOnly ? '只读' : '完整') : '模式待确认',
    enabled ? '每 ' + interval / 1000 + ' 秒刷新' : '自动刷新暂停',
    lastUpdate || '—',
    data?.truncated && '快照已截断'
  ]
    .filter(Boolean)
    .join(' · ')
  details.textContent =
    '服务 ' +
    (data?.serverVersion ?? '—') +
    '（看板 ' +
    appVersion +
    '） · 最近成功刷新 ' +
    (lastUpdate || '—') +
    ' · 连续失败 ' +
    failures +
    ' 次'
  auto.disabled = !!state.scanning
  scanControls()
  refreshButton.disabled = !connected || busy || stopped
  if (enabled && !busy) timer = window.setTimeout(() => void refresh(undefined, {}, true), interval)
}
let closing = false
function dismiss() {
  const trigger = confirmation?.trigger
  confirmation = undefined
  proceed.onclick = null
  if (dialog.open) {
    closing = true
    dialog.close()
  }
  trigger?.focus({ preventScroll: true })
}
function invalidate() {
  revision++
  outcome()
  state.pendingTaskId = undefined
  dismiss()
}
function confirmAction(operation: string, target: string, text: string, run: () => void) {
  if (busy || stopped || dialog.open) return
  const context = {
    revision,
    operation,
    target,
    trigger: document.activeElement instanceof HTMLElement ? document.activeElement : undefined,
    run
  }
  confirmation = context
  dialog.querySelector('p')!.textContent = text
  proceed.onclick = () => {
    if (confirmation !== context || context.revision !== revision || stopped || !dialog.open) return
    dismiss()
    context.run()
  }
  dialog.showModal()
  back.focus()
  schedule()
}
function reset(item?: MonitorSession) {
  const filter = item ? { session_key: item.session_key, harness: item.harness, cwd: item.cwd } : {}
  confirmAction(
    'reset',
    JSON.stringify(filter),
    item
      ? '重置 ' +
          item.session_key +
          ' · ' +
          harnessNames[item.harness] +
          ' 在 ' +
          item.cwd +
          ' 的会话绑定？'
      : '重置所有会话绑定？包括未在当前快照显示的绑定。',
    () => {
      void refresh('harness_sessions', { action: 'reset', ...filter })
    }
  )
}
function cancel(task_id: string) {
  confirmAction(
    'cancel',
    task_id,
    '取消任务 ' + task_id + '？已写入的文件将保留。',
    () => void refresh('harness_cancel', { task_id })
  )
}
function resumePending() {
  if (state.pendingTaskId && !stopped && !busy && !dialog.open) {
    state.pendingTaskId = undefined
    void refresh()
  } else schedule()
}
function removeTree(worktree_id: string) {
  const args = { action: 'remove', worktree_id }
  confirmAction(
    'remove',
    worktree_id,
    '确认检查并清理 ' + worktree_id + '？仅自动移除干净的工作树。',
    async () => {
      if (!connected || busy || stopped) return
      const current = revision
      busy = true
      message()
      schedule()
      let result: WorktreeResult | undefined
      try {
        result = await call('harness_worktrees', { ...args, dry_run: true })
      } catch (error) {
        if (current === revision && !stopped) outcome('failed', '清理预检失败：' + String(error))
      } finally {
        busy = false
      }
      if (stopped || current !== revision || !result) return resumePending()
      // Finish the original preflight before letting the queued selection change the view.
      if (result?.skipped_dirty?.includes(worktree_id)) {
        const confirm_token = result.confirm_token
        if (!confirm_token) {
          outcome('failed', '预检缺少状态令牌，已停止清理。请重新预检。')
          return resumePending()
        }
        outcome('success', '清理预检已完成，尚未执行清理。')
        const tree = result.worktrees?.find((item) => item.worktree_id === worktree_id)
        confirmAction(
          'force',
          worktree_id,
          '强制清理 ' +
            worktree_id +
            '？' +
            treeRisk(tree) +
            '。预检发现风险，可能另有忽略文件或索引异常。将永久丢弃未保存文件和未保留的提交。确认已备份并强制移除？',
          () => void refresh('harness_worktrees', { ...args, force: true, confirm_token })
        )
      } else if (result?.would_remove?.includes(worktree_id) && !result.skipped_dirty?.length)
        await refresh('harness_worktrees', args)
      else {
        outcome('failed', '预检未确认可清理，请刷新后重试。')
        resumePending()
      }
    }
  )
}
function key(node: HTMLElement) {
  return JSON.stringify([
    state.renderedTab,
    node.dataset.task ??
      (node.closest('.list') ? null : state.renderedTab === 'tasks' ? state.displayedTaskId : null),
    node.dataset.id ?? node.className
  ])
}
view.addEventListener('focusin', (event) => {
  if (event.target instanceof HTMLElement) state.focus.set(state.renderedTab, key(event.target))
})
function remember() {
  for (const panel of view.querySelectorAll('details')) {
    if (panel.open) state.expanded.add(key(panel))
    else state.expanded.delete(key(panel))
  }
  for (const node of view.querySelectorAll<HTMLElement>('.list, pre, .tree-files')) {
    if (node.scrollTop) state.scroll.set(key(node), node.scrollTop)
    else if (!node.closest('details:not([open])')) state.scroll.delete(key(node))
  }
  const active = document.activeElement
  const focused = active instanceof HTMLElement && view.contains(active) ? key(active) : undefined
  if (focused) state.focus.set(state.renderedTab, focused)
  return state.renderedTab === tab ? focused : state.focus.get(tab)
}
// If reading begins during a poll, discard its unpinned result and request the visible task.
function lockDisplayedTask() {
  if (state.selectedTaskId || !state.displayedTaskId) return
  state.selectedTaskId = state.displayedTaskId
  if (busy) state.pendingTaskId = state.displayedTaskId
}
function followTimeline() {
  const log = view.querySelector<HTMLElement>('.timeline')
  if (!log) return
  const label = view.querySelector<HTMLElement>('.follow-state')!
  const reset = view.querySelector<HTMLButtonElement>('.follow button')!
  const note = view.querySelector<HTMLElement>('.anchor-note')!
  const events = [...log.querySelectorAll<HTMLElement>('.event')]
  let programmatic: number | undefined
  function update() {
    label.textContent = state.following ? '✓ 跟随最新' : '已暂停跟随'
    reset.hidden = state.following
  }
  function position(top: number) {
    log!.scrollTop = top
    programmatic = log!.scrollTop
  }
  function bottom() {
    state.following = true
    state.anchor = undefined
    note.textContent = ''
    position(log!.scrollHeight)
    update()
  }
  reset.onclick = () => {
    bottom()
    log.focus({ preventScroll: true })
  }
  log.onscroll = () => {
    if (!view.contains(log) || log.scrollTop === programmatic) return
    programmatic = undefined
    state.following = log.scrollHeight - log.clientHeight - log.scrollTop <= 16
    if (state.following) {
      state.anchor = undefined
      note.textContent = ''
    } else {
      lockDisplayedTask()
      const first = events.findLast((e) => e.offsetTop <= log.scrollTop) ?? events[0]
      if (first) state.anchor = { seq: first.dataset.seq!, offset: log.scrollTop - first.offsetTop }
    }
    update()
  }
  update()
  requestAnimationFrame(() => {
    if (!view.contains(log)) return
    if (state.following) bottom()
    else if (state.anchor) {
      const anchor = events.find((e) => e.dataset.seq === state.anchor?.seq)
      if (!anchor) note.textContent = '较早活动已移出当前快照'
      position(anchor ? anchor.offsetTop + state.anchor.offset : 0)
    }
  })
}
function selectTask(id: string) {
  state.selectedTaskId = id
  if (busy) state.pendingTaskId = id
  else void refresh()
}
function render() {
  for (const node of tabs) node.setAttribute('aria-pressed', String(node.dataset.tab === tab))
  if (!data) return
  const focus = remember()
  const next =
    tab === 'tasks'
      ? tasks(data, selectTask, cancel, removeTree)
      : tab === 'harnesses'
        ? harnesses(
            data,
            (id) =>
              void refresh('scan', id ? { refresh_harness: id } : { refresh_harnesses: true }),
            (harness_order) => void refresh(undefined, { harness_order }),
            state.all,
            () => {
              if (busy || stopped) return
              void refresh(undefined, {}, false, !state.all)
            }
          )
        : sessions(data, reset)
  state.renderedTab = tab
  if (tab === 'tasks' && state.displayedTaskId !== data.detail?.task_id) {
    state.displayedTaskId = data.detail?.task_id
    state.following = true
    state.anchor = undefined
  }
  view.replaceChildren(next)
  for (const panel of view.querySelectorAll('details')) {
    panel.open = state.expanded.has(key(panel))
    const summary = panel.querySelector('summary')
    if (summary) summary.dataset.id = panel.dataset.id + '-summary'
  }
  for (const node of view.querySelectorAll<HTMLElement>('.list, pre, .tree-files')) {
    const savedTop = state.scroll.get(key(node)) ?? 0
    node.scrollTop = savedTop
    node.onscroll = () => {
      if (view.contains(node) && state.renderedTab === 'tasks' && node.scrollTop !== savedTop)
        lockDisplayedTask()
    }
  }
  if (focus)
    for (const node of view.querySelectorAll<HTMLElement>('button, summary, .timeline')) {
      if (key(node) === focus) node.focus({ preventScroll: true })
    }
  followTimeline()
  scanControls()
}
function accept(value: unknown, all = state.all) {
  const result = value as Snapshot | undefined
  if (
    !result ||
    !Array.isArray(result.tasks) ||
    !Array.isArray(result.harnesses) ||
    !Array.isArray(result.sessions)
  )
    throw new Error('未收到有效的结构化快照。')
  failures = 0
  state.all = all
  if (operationState === 'stale') outcome('success', '操作已完成，状态已刷新。')
  data = result
  lastUpdate = new Date().toLocaleTimeString()
  render()
  message()
}
async function call(name: string, args: Record<string, unknown>) {
  const result = await app.callServerTool({ name, arguments: args })
  if (result.isError) {
    const block = result.content.find((item) => item.type === 'text')
    throw new Error(block?.type === 'text' ? block.text : '操作未完成')
  }
  if (result.structuredContent) return result.structuredContent
  const block = result.content[0]
  if (block?.type !== 'text') throw new Error('未收到工具响应。')
  return JSON.parse(block.text)
}
async function refresh(
  action?: 'scan' | 'harness_sessions' | 'harness_cancel' | 'harness_worktrees',
  args: Record<string, unknown> = {},
  automatic = false,
  requestAll = state.all
) {
  if (!connected || stopped || busy) return
  const current = revision
  if (!automatic) message()
  let completed = false
  const target = args.refresh_harness as HarnessId | undefined
  const scanId =
    action === 'scan' ? (target ? target + '-rescan' : 'inventory-rescan-all') : undefined
  state.scanning = scanId
  busy = true
  schedule()
  try {
    if (action && action !== 'scan') {
      await call(action, args)
      completed = true
    }
    if (stopped || current !== revision) return
    if (completed) outcome('success', '操作已完成。')
    const requestedId = state.selectedTaskId
    state.pendingTaskId = undefined
    const snapshot = await call('harness_app_snapshot', {
      ...(!action || action === 'scan' ? args : {}),
      ...(requestAll ? { include_all_harnesses: true } : {}),
      ...(requestedId ? { task_id: requestedId } : {})
    })
      .catch((error) => {
        const code =
          typeof (error as { code?: unknown } | null)?.code === 'number'
            ? (error as { code: number }).code
            : undefined
        const reason = error instanceof Error ? error.message : String(error)
        const field = target ? 'refresh_harness' : requestAll ? 'include_all_harnesses' : undefined
        const legacyAllowed = code === undefined || code === -32602
        const serverOrTransport =
          /-32603|-320\d\d|\bhttp(?:\/\d+(?:\.\d+)?|\s+error)?\s+5\d\d\b|service unavailable|bad gateway|gateway timeout|internal (?:server )?error|server busy|服务端内部|服务器内部|内部错误|timed out|timeout|超时|sqlite|EACCES|EPERM|EIO|连接|connect|offline|io\.modelcontextprotocol|MCP Apps|未声明|能力|does not support|serverTools|capabilit|network|ECONN|ETIMEDOUT|storage|database|disk|存储|数据库|磁盘/i.test(
            reason
          )
        const named =
          legacyAllowed &&
          !serverOrTransport &&
          field &&
          new RegExp(
            String.raw`\b(?:unsupported|unknown|unexpected|unrecognized|invalid|additional)\s+(?:parameter|property|argument|field)\b[\s:"'\x60]*\b${field}\b|\b${field}\b[\s:"'\x60]*(?:is\s+)?\b(?:unsupported|not supported|unknown|unexpected|unrecognized|invalid|not allowed)\b`,
            'i'
          ).test(reason)
        if (named)
          throw new Error(
            target
              ? '后台不支持单入口重新扫描，请重载 MCP 服务或点击全部重新扫描。'
              : '后台不支持显示全部入口，请重载 MCP 服务。'
          )
        if (
          !serverOrTransport &&
          /授权|权限|已禁用|白名单|denied|disabled|not allowed|not authori[sz]ed|unauthori[sz]ed|forbidden|allowlist|whitelist|permission|authentication/i.test(
            reason
          )
        )
          throw new Error(
            '当前宿主未授权 harness_app_snapshot，请将该工具加入 MCP 白名单并重载服务。'
          )
        if (!legacyAllowed || serverOrTransport) throw error
        const schemaError =
          !/unsupported|不支持/i.test(reason) &&
          /(?:^|(?:-32602|:)\s*)invalid (?:params|(?:tool )?arguments)[.!]?\s*$|(?:^|:\s*)(?:参数(?:无效|非法|未知|不合法)|(?:无效|未知|非法)(?:的)?参数)[。.!！]?\s*$/i.test(
            reason
          )
        if (field && schemaError)
          throw new Error(
            target
              ? '后台不支持单入口重新扫描，请重载 MCP 服务或点击全部重新扫描。'
              : '后台不支持显示全部入口，请重载 MCP 服务。'
          )
        throw error
      })
      .finally(() => {
        if (current === revision && state.pendingTaskId === requestedId)
          state.pendingTaskId = undefined
      })
    if (!stopped && current === revision) {
      if (automatic && window.getSelection?.()?.toString()) return
      accept(snapshot, requestAll)
      if (action === 'scan') {
        if (target) {
          const entry = data?.harnesses.find((h) => h.id === target)
          outcome(
            entry?.status === 'ready' ? 'success' : 'failed',
            harnessNames[target] +
              (entry?.status === 'ready'
                ? entry.truncated
                  ? ' 模型扫描完成，已展示 ' + entry.models.length + ' 个模型（目录已截断）。'
                  : ' 模型扫描完成，共 ' + entry.models.length + ' 个模型。'
                : ' 模型扫描未就绪，' + (entry?.note || '请检查本机入口。'))
          )
        } else {
          const found = data?.harnesses.filter((h) => h.status !== 'missing').length ?? 0
          const ready = data?.harnesses.filter((h) => h.status === 'ready').length ?? 0
          outcome('success', '全部入口扫描完成，已发现 ' + found + ' 个，就绪 ' + ready + ' 个。')
        }
      }
    }
  } catch (error) {
    if (current === revision && !stopped) {
      if (!completed && action && action !== 'scan') {
        outcome('failed', '操作调用失败：' + String(error))
      } else {
        failures++
        if (completed) outcome('stale', '操作已完成，但状态刷新失败，请点击刷新重试。')
        if (action === 'scan') {
          const detail = error instanceof Error ? error.message : String(error)
          outcome(
            'failed',
            target
              ? harnessNames[target] + ' 模型扫描失败：' + detail
              : '全部入口扫描失败：' + detail
          )
        } else fail(error)
      }
    }
  } finally {
    busy = false
    state.scanning = undefined
    scanControls()
    if (
      scanId &&
      current === revision &&
      !stopped &&
      tab === 'harnesses' &&
      (!document.activeElement ||
        document.activeElement === document.body ||
        (!view.contains(document.activeElement) &&
          document.activeElement instanceof HTMLElement &&
          document.activeElement.dataset.id === scanId))
    ) {
      for (const button of view.querySelectorAll<HTMLButtonElement>('button'))
        if (button.dataset.id === scanId) button.focus({ preventScroll: true })
    }
    resumePending()
  }
}
function initial(value: unknown) {
  const args = value as { tab?: MonitorTab; task_id?: string } | undefined
  state.all = false
  tab = args?.tab === 'sessions' || args?.tab === 'harnesses' ? args.tab : 'tasks'
  state.selectedTaskId = typeof args?.task_id === 'string' ? args.task_id : undefined
}

for (const node of tabs)
  node.onclick = () => {
    tab = node.dataset.tab as MonitorTab
    render()
  }
auto.onchange = schedule
refreshButton.onclick = () => void refresh()
back.onclick = () => {
  dismiss()
  resumePending()
}
dialog.onclose = () => {
  if (closing) {
    closing = false
    schedule()
    return
  }
  if (dialog.open) return
  if (confirmation) dismiss()
  if (state.pendingTaskId) return resumePending()
  if (!document.hidden && auto.checked && connected && !stopped && !busy && !dialog.open)
    void refresh()
  else schedule()
}
document.addEventListener('visibilitychange', () => {
  schedule()
  if (!document.hidden && auto.checked && !dialog.open) void refresh()
})

app.ontoolinput = ({ arguments: args }) => {
  invalidate()
  stopped = false
  initial(args)
  remember()
  data = undefined
  view.replaceChildren()
  render()
  schedule()
}
app.ontoolresult = (result) => {
  invalidate()
  if (result.isError) {
    schedule()
    message('看板加载失败，请刷新。')
    return
  }
  try {
    initial(result.structuredContent)
    accept(result.structuredContent)
  } catch (error) {
    fail(error)
  }
  schedule()
}
app.ontoolcancelled = () => {
  stopped = true
  invalidate()
  schedule()
  message('宿主已取消本次调用。')
}
app.onhostcontextchanged = theme
app.onteardown = async () => {
  stopped = true
  invalidate()
  clearTimeout(timer)
  return {}
}

async function connect() {
  await app.connect()
  connected = true
  theme(app.getHostContext())
  schedule()
  if (!data && !stopped && auto.checked && !document.hidden) {
    clearTimeout(timer)
    timer = window.setTimeout(() => void refresh(), 500)
  }
}
schedule()
void connect().catch(fail)
