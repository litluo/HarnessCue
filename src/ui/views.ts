import { harnessNames, type HarnessId } from '../contracts/agents.ts'
import type { WorktreeSummary, MonitorSession, Snapshot, Task } from '../contracts/tools.ts'

const labels: Record<string, string> = {
  queued: '排队中',
  running: '运行中',
  succeeded: '已完成',
  failed: '失败',
  interrupted: '已中断',
  cancelled: '已取消',
  ready: '就绪',
  missing: '未发现',
  unverified: '未验证'
}
const modeNames = { write: '写入', read: '只读', text: '纯文本' }
export const active = (task: Task) => task.status === 'queued' || task.status === 'running'
function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls = '', text?: string) {
  const node = document.createElement(tag)
  node.className = cls
  if (text !== undefined) node.textContent = text
  return node
}
function row(...nodes: HTMLElement[]) {
  const line = el('div', 'row')
  line.append(...nodes)
  return line
}
function button(label: string, action: () => void, cls = '') {
  const node = el('button', cls, label)
  node.dataset.id = label
  node.onclick = () => {
    node.focus({ preventScroll: true })
    action()
  }
  return node
}
function networkBadge(node: HTMLElement, task: Task) {
  if (task.status === 'running' && task.network_issue?.degraded)
    node.append(el('span', 'badge queued', '网络重连中（' + task.network_issue.retries + ' 次）'))
}
function badge(state: string) {
  return el('span', 'badge ' + state, labels[state] ?? state)
}
const model = (item: Task | MonitorSession) =>
  [item.model ?? '默认模型', item.effort].filter(Boolean).join(' · ')
function duration(ms: number) {
  const seconds = Math.max(0, ms) / 1000
  return seconds < 60
    ? seconds.toFixed(1) + ' 秒'
    : Math.floor(seconds / 60) + ' 分 ' + Math.floor(seconds % 60) + ' 秒'
}
function usage(task: Task) {
  const u = task.usage
  if (!u) return 'Token 暂无'
  const parts = [
    ['输入', u.inputTokens],
    ['缓存', u.cachedInputTokens],
    ['输出', u.outputTokens],
    ['合计', u.totalTokens]
  ]
  return (
    'Token ' +
    parts
      .filter(([, n]) => n !== undefined)
      .map(([label, n]) => label + ' ' + n?.toLocaleString())
      .join(' · ')
  )
}

function taskDetails(task: Task, id: string, label: string) {
  const node = el('details')
  node.dataset.id = id
  node.dataset.task = task.task_id
  node.append(el('summary', '', label))
  return node
}

export function treeRisk(tree?: WorktreeSummary) {
  if (!tree) return '无法确认当前 HEAD 和文件状态，请人工核查'
  if (tree.state_unverified)
    return tree.state_unverified + '，HEAD ' + (tree.head_commit ?? '未知') + '，请人工核查'
  if (!tree.head_commit)
    return 'HEAD 未知，记录的未提交变更 ' + tree.changed_files_total + ' 项，请人工核查'
  const moved = tree.head_commit !== tree.base_commit
  return (
    (moved
      ? 'HEAD 已偏离基线，新增提交 ' +
        (tree.commits_ahead ?? '未知') +
        ' 个，相对基线变更 ' +
        (tree.base_diff_files_total ?? '未知') +
        ' 项。'
      : '') +
    '未提交变更 ' +
    tree.changed_files_total +
    ' 项（含未跟踪文件）'
  )
}
function worktreePanel(task: Task, remove?: (id: string) => void) {
  const tree = task.worktree!
  const panel = el('section', 'worktree')
  const state = { active: '使用中', retained: '已保留', removed: '已清理', failed: '异常' }[
    tree.status
  ]
  const title = row(
    el('strong', '', 'Worktree · ' + state),
    el('code', 'path', '基线 ' + tree.base_commit)
  )
  panel.append(
    title,
    el('code', 'path', 'HEAD ' + (tree.head_commit ?? '暂不可用')),
    el('p', 'path', tree.worktree_path)
  )
  if (tree.error) panel.append(el('p', 'error', tree.error))
  if (task.cleanup_incomplete)
    panel.append(el('p', 'warning', '进程清理未确认，已阻止重叠写入和自动清理。'))
  if (tree.status !== 'active') {
    panel.append(
      el(
        'p',
        tree.head_commit !== tree.base_commit || tree.changed_files_total ? 'warning' : 'meta',
        treeRisk(tree)
      )
    )
    if (tree.status === 'retained')
      panel.append(el('p', 'meta', '清理前请保存文件并保留所需提交。强制清理会丢弃工作树成果。'))
    const changes = taskDetails(task, 'tree-changes', '查看文件与差异统计')
    if (tree.changed_files.length || tree.diff_stat) panel.append(changes)
    if (tree.changed_files.length) {
      const files = el('ul', 'tree-files')
      for (const name of tree.changed_files) files.append(el('li', 'path', name))
      changes.append(files)
    }
    if (tree.diff_stat) changes.append(el('pre', 'tree-diff', tree.diff_stat))
    if (tree.diff_truncated) panel.append(el('p', 'meta', '变更摘要可能不完整。'))
  }
  if (remove && !active(task) && tree.status === 'retained' && !task.cleanup_incomplete)
    panel.append(button('清理 Worktree', () => remove(tree.worktree_id), 'danger'))
  return panel
}

export function tasks(
  data: Snapshot,
  select: (id: string) => void,
  cancel: (id: string) => void,
  remove: (id: string) => void
) {
  const section = el('section')
  const counts = el('div', 'stats')
  const running = data.tasks.filter(active).length
  const done = data.tasks.filter((t) => t.status === 'succeeded').length
  const errors = data.tasks.filter((t) => ['failed', 'interrupted'].includes(t.status)).length
  for (const [name, n, cls] of [
    ['近期', data.tasks.length, ''],
    ['活跃', running, 'running'],
    ['完成', done, 'succeeded'],
    ['异常', errors, 'failed']
  ] as const) {
    const item = el('div', 'stat')
    item.append(el('span', 'meta', name), el('strong', cls, String(n)))
    counts.append(item)
  }
  section.append(counts)
  const split = el('div', 'split'),
    list = el('div', 'panel list')
  const current = data.detail
  const rows =
    current && !data.tasks.some((t) => t.task_id === current.task_id)
      ? [current, ...data.tasks]
      : data.tasks
  for (const task of rows) {
    const id = task.task_id
    const item = button('', () => select(id), 'task')
    item.dataset.id = id
    item.setAttribute('aria-current', String(id === current?.task_id))
    const head = row(el('strong', '', harnessNames[task.harness]), badge(task.status))
    networkBadge(head, task)
    if (!data.tasks.includes(task)) head.append(el('span', 'meta', '快照外'))
    item.append(
      head,
      el('span', 'sub', model(task)),
      el(
        'span',
        'meta',
        [
          id.slice(0, 8),
          task.isolation === 'worktree' ? 'Worktree' : modeNames[task.effective_mode],
          duration(task.duration_ms),
          task.usage?.totalTokens !== undefined
            ? task.usage.totalTokens.toLocaleString() + ' Token'
            : 'Token —'
        ].join(' · ')
      )
    )
    list.append(item)
  }
  if (!rows.length) list.append(el('p', 'empty', '暂无任务'))
  const panel = el('article', 'panel')
  split.append(list, panel)
  section.append(split)
  if (!current) {
    panel.append(
      el(
        'p',
        'empty',
        rows.length ? '未找到所选任务，请重新选择。' : '任务启动后，活动和结果会显示在这里。'
      )
    )
    return section
  }
  const title = row(el('h2', '', harnessNames[current.harness]), badge(current.status))
  networkBadge(title, current)
  if (active(current)) title.append(button('取消任务', () => cancel(current.task_id), 'danger'))
  const mode = current.mode === current.effective_mode ? modeNames[current.mode] : '只读 → 纯文本'
  panel.append(title, el('p', 'sub', model(current) + ' · ' + mode), el('p', 'path', current.cwd))
  const refs = current.read_only_dirs
  if (refs?.length) {
    const block =
      refs.length === 1
        ? el('div', 'refs')
        : taskDetails(current, 'task-readonly-dirs', '外部只读参考目录 · ' + refs.length)
    if (refs.length === 1) block.append(el('span', 'meta', '外部只读参考目录'))
    for (const path of refs) block.append(el('code', 'path ref', path))
    panel.append(block)
  }
  panel.append(
    el('p', 'meta', current.task_id),
    el(
      'p',
      'meta',
      new Date(current.created_at).toLocaleString() + ' · ' + duration(current.duration_ms)
    ),
    el('p', 'meta', usage(current))
  )
  if (current.fast !== undefined)
    panel.append(el('span', 'chip', current.fast ? '快速模式' : '标准模式（关闭快速）'))
  if (current.worktree) panel.append(worktreePanel(current, data.readOnly ? undefined : remove))
  if (current.warning) panel.append(el('p', 'warning', current.warning))
  if (current.error) panel.append(el('p', 'error', current.error))
  if (current.truncated)
    panel.append(el('p', 'warning', '内容已截断，仅展示部分目录、提示词、活动或回复。'))
  if (current.prompt) {
    const prompt = taskDetails(current, 'task-prompt', '派发提示词')
    prompt.append(el('pre', 'prompt', current.prompt))
    panel.append(prompt)
  }
  const timeline = el('div', 'timeline')
  timeline.tabIndex = 0
  timeline.dataset.id = 'timeline'
  timeline.setAttribute('aria-label', '近期活动与思考')
  for (const event of current.activity ?? []) {
    const node = el('div', 'event ' + event.kind)
    node.dataset.seq = String(event.seq)
    node.append(
      el('time', '', new Date(event.at).toLocaleTimeString()),
      el('strong', '', event.label)
    )
    if (event.detail) node.append(el('p', '', event.detail))
    timeline.append(node)
  }
  if (timeline.childElementCount) {
    const controls = row(
      el('span', 'follow-state', '✓ 跟随最新'),
      button('↓ 回到底部', () => {})
    )
    controls.classList.add('follow')
    panel.append(
      row(el('h3', '', '近期活动与思考'), controls),
      el('p', 'meta anchor-note'),
      timeline
    )
  } else panel.append(el('p', 'sub', current.phase ?? '暂无活动记录'))
  if (current.reply) panel.append(el('h3', '', '任务回复'), el('pre', 'reply', current.reply))
  return section
}

export function harnesses(
  data: Snapshot,
  scan: (id?: HarnessId) => void,
  save: (order: HarnessId[]) => void,
  all: boolean,
  toggle: () => void
) {
  const section = el('section')
  const found = data.harnesses.filter((h) => h.status !== 'missing')
  const missing = data.harnesses.filter((h) => h.status === 'missing')
  const ready = data.harnesses.filter((h) => h.status === 'ready').length
  const switchView = button(all ? '仅显示本机入口' : '显示全部支持的 Harness', toggle)
  switchView.dataset.id = 'inventory-toggle'
  const rescan = button('全部重新扫描', () => scan(), 'inventory-scan')
  rescan.dataset.id = 'inventory-rescan-all'
  const title = row(
    el('h2', '', '本机入口 · 已发现 ' + found.length + ' · 就绪 ' + ready),
    switchView,
    rescan
  )
  title.classList.add('tools')
  const saved = data.harnessOrder ?? []
  if (saved.length) title.append(button('恢复默认顺序', () => save([])))
  section.append(title)
  if (!found.length)
    section.append(el('p', 'empty', '尚未发现本机入口，请检查安装或点击全部重新扫描。'))
  if (!all && missing.some((h) => h.note))
    section.append(el('p', 'sub', '部分入口存在配置问题，显示全部支持的 Harness 可查看详情。'))
  const ids = found.map((h) => h.id)
  const allIds = data.harnesses.map((h) => h.id)
  for (const [index, h] of [...found, ...(all ? missing : [])].entries()) {
    if (index === found.length) section.append(el('h3', '', '未发现的入口 · ' + missing.length))
    const moves = el('span', 'order-controls')
    if (h.status !== 'missing')
      for (const step of [-1, 1]) {
        const target = ids[index + step]
        const control = el('button', 'move', step < 0 ? '↑' : '↓')
        control.disabled = !target
        control.dataset.edge = String(!target)
        control.dataset.id = h.id + '-move-' + step
        control.title = (step < 0 ? '上移' : '下移') + harnessNames[h.id]
        control.setAttribute('aria-label', control.title)
        control.onclick = (event) => {
          event.preventDefault()
          event.stopPropagation()
          if (!target) return
          // Preserve the slots of temporarily hidden optional entries.
          const order = [...new Set([...saved, ...allIds])]
          save(order.map((id) => (id === h.id ? target : id === target ? h.id : id)))
        }
        moves.append(control)
      }
    const card = el('details'),
      summary = el('summary')
    card.dataset.id = h.id
    summary.append(
      el('strong', '', harnessNames[h.id]),
      badge(h.status),
      el('span', 'meta', '  ' + (h.version ?? '') + ' · ' + h.models.length + ' 个模型')
    )
    card.append(summary, el('p', 'path', h.path ?? '无可用入口'))
    const cap = h.capabilities
    for (const label of [
      cap.supportsWorkspaceRead ? '目录只读' : '只读降级为纯文本',
      cap.supportsWrite ? (data.readOnly ? 'CLI 支持写入，服务已禁用' : '支持写入') : '禁止写入',
      cap.supportsSessionResume ? '可续接' : '不支持续接'
    ])
      card.append(el('span', 'chip', label))
    if (cap.supportsFast) card.append(el('span', 'chip', '支持快速模式'))
    if (h.note) card.append(el('p', 'sub', h.note))
    card.append(el('p', 'sub', cap.sessionNote))
    if (h.status !== 'missing') {
      const refresh = button('重新扫描模型', () => scan(h.id), 'inventory-scan')
      refresh.dataset.id = h.id + '-rescan'
      refresh.setAttribute('aria-label', '重新扫描模型 · ' + harnessNames[h.id])
      const header = row(el('strong', '', '模型与思考强度'), refresh)
      header.classList.add('model-actions')
      card.append(header)
    }
    if (h.configuredModel) card.append(el('p', 'sub', '默认模型 · ' + h.configuredModel))
    for (const name of h.models) {
      const levels = h.reasoning[name]?.levels ?? h.cliEfforts
      const line = row(
        el('code', '', name),
        el('span', 'meta', cap.supportsEffort && levels.length ? levels.join(' / ') : '无可选强度')
      )
      line.classList.add('model')
      card.append(line)
    }
    if (h.truncated) card.append(el('p', 'meta', '模型目录已截断'))
    const shell = el('div', 'harness-card')
    shell.append(card)
    if (h.status !== 'missing') shell.append(moves)
    section.append(shell)
  }
  return section
}

export function sessions(data: Snapshot, reset: (item?: MonitorSession) => void) {
  const section = el('section')
  const policy = { auto: '自动', always: '始终落盘', never: '始终无痕' }
  const title = row(
    el('h2', '', '会话绑定'),
    el('span', 'meta', '原生会话落盘：' + policy[data.persistSessions ?? 'auto'])
  )
  if (!data.readOnly) title.append(button('全部重置', () => reset(), 'danger'))
  title.classList.add('tools')
  section.append(title)
  if (data.sessionsTruncated ?? data.truncated)
    section.append(el('p', 'meta', '当前仅展示部分绑定'))
  if (!data.sessions.length) section.append(el('p', 'empty', '暂无绑定会话'))
  for (const item of data.sessions) {
    const card = el('article', 'panel')
    const clear = button(item.masked ? '标识已脱敏' : '重置会话', () => reset(item))
    clear.dataset.id = JSON.stringify([item.harness, item.session_key, item.cwd])
    clear.disabled = Boolean(item.masked)
    const header = row(el('h2', '', item.session_key))
    if (!data.readOnly) header.append(clear)
    card.append(
      header,
      el('p', 'sub', harnessNames[item.harness] + ' · ' + model(item)),
      el('p', 'path', item.cwd),
      el('p', 'meta', '更新于 ' + new Date(item.updated_at).toLocaleString())
    )
    section.append(card)
  }
  return section
}
