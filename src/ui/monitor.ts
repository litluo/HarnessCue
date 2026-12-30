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
  selected: string | undefined,
  data: Snapshot | undefined
let connected = false,
  busy = false,
  stopped = false,
  timer: number | undefined
let failures = 0,
  lastUpdate = '',
  revision = 0

function theme(ctx?: Partial<McpUiHostContext>) {
  if (ctx?.theme) applyDocumentTheme(ctx.theme)
  if (ctx?.styles?.variables) applyHostStyleVariables(ctx.styles.variables)
}
function mismatchedVersion() {
  const version = data?.serverVersion
  return version && version !== appVersion ? version : undefined
}
function message(text = '') {
  const version = mismatchedVersion()
  const warning = version
    ? `当前看板版本（${appVersion}）与后台 MCP 服务版本（${version}）不一致，请在宿主中重载 MCP 服务或重新打开看板。`
    : ''
  notice.textContent = [text, warning].filter(Boolean).join(' ')
  notice.hidden = !notice.textContent
}
function fail(error: unknown) {
  message(error instanceof Error ? error.message : '请求失败，请手动刷新。')
}
function schedule() {
  clearTimeout(timer)
  const enabled = connected && !stopped && !busy && auto.checked && !document.hidden && !dialog.open
  const hot = data?.tasks.some(active) || (data?.detail && active(data.detail))
  const state = busy
    ? '更新中…'
    : !enabled
      ? '自动刷新已暂停'
      : hot
        ? '每 2.5 秒更新'
        : '空闲 · 每 30 秒更新'
  status.textContent = [
    state,
    `服务 ${data?.serverVersion ?? '—'}` + (mismatchedVersion() ? `（看板 ${appVersion}）` : ''),
    data ? (data.readOnly ? '只读' : '完整') : '模式待确认',
    connected && !stopped ? '已连接' : '未连接',
    '最近成功刷新 ' + (lastUpdate || '—'),
    '连续失败 ' + failures + ' 次',
    data?.truncated && '快照已截断'
  ]
    .filter(Boolean)
    .join('  ·  ')
  refreshButton.disabled = !connected || busy || stopped
  if (enabled) timer = window.setTimeout(() => void refresh(), hot ? 2500 : 30000)
}
function confirmAction(text: string, run: () => void) {
  if (busy || stopped) return
  dialog.querySelector('p')!.textContent = text
  dialog.querySelector<HTMLButtonElement>('#proceed')!.onclick = () => {
    dialog.close()
    run()
  }
  dialog.showModal()
  schedule()
}
function reset(item?: MonitorSession) {
  const filter = item ? { session_key: item.session_key, harness: item.harness, cwd: item.cwd } : {}
  confirmAction(
    item
      ? '重置 ' + item.session_key + ' 在 ' + item.cwd + ' 的会话绑定？'
      : '重置所有会话绑定？包括未在当前快照显示的绑定。',
    () => {
      void refresh('harness_sessions', { action: 'reset', ...filter })
    }
  )
}
function cancel(task_id: string) {
  confirmAction(
    '取消任务 ' + task_id + '？已写入的文件将保留。',
    () => void refresh('harness_cancel', { task_id })
  )
}
function removeTree(worktree_id: string) {
  const args = { action: 'remove', worktree_id }
  confirmAction('确认检查并清理 ' + worktree_id + '？仅自动移除干净的工作树。', async () => {
    if (!connected || busy || stopped) return
    const current = revision
    busy = true
    message()
    schedule()
    let result: WorktreeResult
    try {
      result = await call('harness_worktrees', { ...args, dry_run: true })
    } catch (error) {
      fail(error)
      return
    } finally {
      busy = false
      schedule()
    }
    if (stopped || current !== revision) return
    if (result?.skipped_dirty?.includes(worktree_id)) {
      const confirm_token = result.confirm_token
      if (!confirm_token) return message('预检缺少状态令牌，已停止清理。请重新预检。')
      const tree = result.worktrees?.find((item) => item.worktree_id === worktree_id)
      confirmAction(
        '强制清理 ' +
          worktree_id +
          '？' +
          treeRisk(tree) +
          '。预检发现风险，可能另有忽略文件或索引异常。将永久丢弃未保存文件和未保留的提交。确认已备份并强制移除？',
        () => void refresh('harness_worktrees', { ...args, force: true, confirm_token })
      )
    } else if (result?.would_remove?.includes(worktree_id) && !result.skipped_dirty?.length)
      await refresh('harness_worktrees', args)
    else message('预检未确认可清理，请刷新后重试。')
  })
}
function render() {
  for (const node of tabs) node.setAttribute('aria-pressed', String(node.dataset.tab === tab))
  if (!data) return
  const expanded = new Set(
    [...view.querySelectorAll('details[open]')].map((n) => n.getAttribute('data-id'))
  )
  const scroll = view.querySelector('.list')?.scrollTop ?? 0
  const timeline = view.querySelector('.timeline')
  const follow =
    !timeline || timeline.scrollHeight - timeline.clientHeight - timeline.scrollTop < 12
  const focus =
    document.activeElement instanceof HTMLElement ? document.activeElement.dataset.id : undefined
  const next =
    tab === 'tasks'
      ? tasks(
          data,
          (id) => {
            if (busy) return
            selected = id
            void refresh()
          },
          cancel,
          removeTree
        )
      : tab === 'harnesses'
        ? harnesses(
            data,
            () => void refresh('scan'),
            (harness_order) => void refresh(undefined, { harness_order })
          )
        : sessions(data, reset)
  view.replaceChildren(next)
  for (const panel of view.querySelectorAll('details')) panel.open = expanded.has(panel.dataset.id!)
  const list = view.querySelector('.list')
  if (list) list.scrollTop = scroll
  const log = view.querySelector('.timeline')
  if (log) log.scrollTop = follow ? log.scrollHeight : (timeline?.scrollTop ?? 0)
  if (focus)
    for (const button of view.querySelectorAll<HTMLButtonElement>('button[data-id]')) {
      if (button.dataset.id === focus) button.focus({ preventScroll: true })
    }
}
function accept(value: unknown) {
  const result = value as Snapshot | undefined
  if (
    !result ||
    !Array.isArray(result.tasks) ||
    !Array.isArray(result.harnesses) ||
    !Array.isArray(result.sessions)
  )
    throw new Error('未收到有效的结构化快照。')
  failures = 0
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
  args: Record<string, unknown> = {}
) {
  if (!connected || stopped || busy) return
  const current = revision
  busy = true
  message()
  schedule()
  try {
    if (action && action !== 'scan') await call(action, args)
    if (stopped || current !== revision) return
    const snapshot = await call('harness_app_snapshot', {
      ...(!action ? args : {}),
      ...(selected ? { task_id: selected } : {}),
      ...(action === 'scan' ? { refresh_harnesses: true } : {})
    }).catch((error) => {
      const reason = String(error)
      if (
        !/timed out|timeout|超时|sqlite|EACCES|EPERM|EIO/i.test(reason) &&
        /未授权|已禁用|白名单|(?:tool|harness_app_snapshot).*disabled|not allowed|unauthorized|forbidden|allowlist/i.test(
          reason
        )
      )
        throw new Error(
          '当前宿主未授权 harness_app_snapshot，请将该工具加入 MCP 白名单并重载服务。'
        )
      throw error
    })
    if (!stopped && current === revision) accept(snapshot)
  } catch (error) {
    if (current === revision && !stopped) {
      failures++
      fail(error)
    }
  } finally {
    busy = false
    schedule()
  }
}
function initial(value: unknown) {
  const args = value as { tab?: MonitorTab; task_id?: string } | undefined
  tab = args?.tab === 'sessions' || args?.tab === 'harnesses' ? args.tab : 'tasks'
  selected = typeof args?.task_id === 'string' ? args.task_id : undefined
}

for (const node of tabs)
  node.onclick = () => {
    tab = node.dataset.tab as MonitorTab
    render()
  }
auto.onchange = schedule
refreshButton.onclick = () => void refresh()
document.querySelector<HTMLButtonElement>('#back')!.onclick = () => dialog.close()
dialog.onclose = schedule
document.addEventListener('visibilitychange', () => {
  schedule()
  if (!document.hidden && auto.checked && !dialog.open) void refresh()
})

app.ontoolinput = ({ arguments: args }) => {
  revision++
  stopped = false
  initial(args)
  render()
}
app.ontoolresult = (result) => {
  revision++
  if (result.isError) {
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
  revision++
  schedule()
  message('宿主已取消本次调用。')
}
app.onhostcontextchanged = theme
app.onteardown = async () => {
  stopped = true
  revision++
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
