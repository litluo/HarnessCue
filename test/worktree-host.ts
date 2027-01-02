import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { setTimeout as delay } from 'node:timers/promises'
import { runInNewContext } from 'node:vm'
import { createProtocol } from '../src/mcp/protocol.ts'
import type { Runner } from '../src/runner/index.ts'

// Exercise the built SDK and click handlers through a parent-window transport.
type ToolCall = { protocolVersion: string; name: string; arguments: Record<string, string> }
export function mountMonitor(initial: unknown, call: (params: ToolCall) => Promise<unknown>) {
  const elements: Record<string, Element> = {}
  class Element {
    children: Element[] = []
    style = { setProperty() {} }
    className = ''
    classList = {
      add: (name: string) => {
        this.className += ' ' + name
      }
    }
    parent?: Element
    scrollTop = 0
    scrollHeight = 600
    clientHeight = 120
    offsetTop = 0
    onscroll = () => {}
    onfocusin?: (event: { target: Element }) => void
    focus() {
      document.activeElement = this
      if (elements.main?.contains(this)) elements.main.onfocusin?.({ target: this })
    }
    contains(node: Element): boolean {
      return node === this || this.children.some((c) => c.contains(node))
    }
    closest(key: string): Element | undefined {
      if (key === 'details:not([open])' ? this.tag === 'details' && !this.open : this.is(key))
        return this
      return this.parent?.closest(key)
    }
    is(key: string) {
      if (key.startsWith('.')) return this.className.split(' ').includes(key.slice(1))
      return key === this.tag
    }
    dataset: Record<string, string> = {}
    textContent = ''
    checked = false
    hidden = false
    open = false
    disabled = false
    onclick: (event?: Event) => void = () => {}
    onclose = () => {}
    setAttribute() {}
    getBoundingClientRect() {
      return { height: 600 }
    }
    append(...nodes: Element[]) {
      for (const node of nodes) {
        node.parent = this
        node.offsetTop = this.children.length * 30
        this.children.push(node)
      }
    }
    get childElementCount() {
      return this.children.length
    }
    replaceChildren(...nodes: Element[]) {
      this.children = []
      this.append(...nodes)
    }
    showModal() {
      this.open = true
    }
    close() {
      this.open = false
      this.onclose()
    }
    querySelector(key: string): Element | undefined {
      if (Object.is(this, document) || this === elements.dialog)
        return (elements[key] ??= new Element())
      return this.querySelectorAll(key)[0]
    }
    tag = ''
    querySelectorAll(key: string): Element[] {
      if (key === 'details' || key === 'details[open]')
        return this.children.flatMap((child) =>
          child.tag === 'details' && (key === 'details' || child.open)
            ? [child]
            : child.querySelectorAll(key)
        )
      if (key === 'nav button') return tabs
      if (key === '.follow button')
        return this.querySelectorAll('.follow').flatMap((e) => e.querySelectorAll('button'))
      return this.children.flatMap((child) => [
        ...(key.split(', ').some((k) => child.is(k)) ? [child] : []),
        ...child.querySelectorAll(key)
      ])
    }
    createElement(tag: string) {
      return Object.assign(new Element(), { tag })
    }
    addEventListener(type: string, listener: (event: { target: Element }) => void) {
      if (type === 'focusin') this.onfocusin = listener
    }
    get text(): string {
      return [this.textContent, ...this.children.map((c) => c.text)].join(' ')
    }
    matches(text: string): Element[] {
      return this.textContent === text
        ? [this]
        : this.children.flatMap((child) => child.matches(text))
    }
    find(text: string): Element | undefined {
      return this.textContent === text ? this : this.children.map((c) => c.find(text)).find(Boolean)
    }
  }
  const tabs = ['tasks', 'harnesses', 'sessions'].map((tab) =>
    Object.assign(new Element(), { dataset: { tab } })
  )
  const document = Object.assign(new Element(), {
    activeElement: undefined as Element | undefined,
    documentElement: new Element(),
    body: new Element()
  })
  type Message = {
    method: string
    id: number
    params: ToolCall
  }
  let receive!: (event: unknown) => void
  const send = (message: object) =>
    receive({ source: parent, data: { jsonrpc: '2.0', ...message } })
  const parent = {
    postMessage(msg: Message) {
      if (msg.method === 'ui/initialize')
        setImmediate(() =>
          send({
            id: msg.id,
            result: {
              protocolVersion: msg.params.protocolVersion,
              hostInfo: { name: 'test', version: '1' },
              hostCapabilities: { serverTools: {} },
              hostContext: { theme: 'dark' }
            }
          })
        )
      if (msg.method === 'ui/notifications/initialized')
        setImmediate(() => send({ method: 'ui/notifications/tool-result', params: initial }))
      if (msg.method === 'tools/call') {
        void call(msg.params).then((result) => {
          const error =
            result && typeof result === 'object' && 'error' in result
              ? (result as { error?: unknown }).error
              : undefined
          send(error ? { id: msg.id, error } : { id: msg.id, result })
        })
      }
    }
  }
  const window = {
    parent,
    addEventListener(type: string, fn: typeof receive) {
      if (type === 'message') receive = fn
    },
    removeEventListener() {},
    setTimeout,
    innerWidth: 750
  }
  const html = readFileSync('src/ui/monitor.generated.html', 'utf8')
  runInNewContext(html.split('<script>')[1].split('</script>')[0], {
    window,
    document,
    navigator: {},
    location: {},
    crypto,
    HTMLElement: Element,
    EventTarget,
    Event,
    AbortSignal,
    AbortController,
    TextEncoder,
    TextDecoder,
    URL,
    URLSearchParams,
    setInterval,
    clearInterval,
    setTimeout,
    clearTimeout,
    queueMicrotask,
    structuredClone,
    fetch,
    Headers,
    Response,
    Request,
    performance,
    console: { ...console, debug() {} },
    ResizeObserver: class {
      observe() {}
    },
    requestAnimationFrame: setImmediate
  })
  const wait = async (label: string) => {
    const until = Date.now() + 5000
    while (!elements.main.text.includes(label) && Date.now() < until) await delay(15)
    assert.ok(elements.main.text.includes(label), elements['#notice'].textContent)
  }
  return { elements, tabs, send, wait, document }
}

export async function monitorCleanup(runner: Runner, task_id: string, id: string, dirty = true) {
  const rpc = createProtocol(runner)
  let requestId = 0
  async function request(method: string, params: unknown) {
    const reply = (await rpc({ jsonrpc: '2.0', id: ++requestId, method, params })) as {
      result: unknown
    }
    assert.ok(reply.result)
    return reply.result
  }
  await request('initialize', {
    protocolVersion: '2025-03-26',
    clientInfo: { name: 'test', version: '1' },
    capabilities: {
      extensions: { 'io.modelcontextprotocol/ui': { mimeTypes: ['text/html;profile=mcp-app'] } }
    }
  })
  await rpc({ jsonrpc: '2.0', method: 'notifications/initialized' })
  const initial = await request('tools/call', {
    name: 'harness_open_monitor',
    arguments: { task_id }
  })
  assert.doesNotMatch(JSON.stringify(initial), /MOCKSECRET/)
  let denied = ''
  const calls: string[] = []
  const { elements, tabs, send, wait } = mountMonitor(initial, async (params) => {
    if (denied) return { isError: true, content: [{ type: 'text', text: denied }] }
    calls.push(params.name)
    if (params.name === 'harness_worktrees') {
      assert.equal(params.arguments.action, 'remove')
      assert.equal(params.arguments.worktree_id, id)
      if (calls.length === 1) {
        assert.equal(params.arguments.dry_run, true)
        assert.equal(params.arguments.force, undefined)
      } else {
        assert.equal(params.arguments.force, dirty ? true : undefined)
        if (dirty) assert.match(params.arguments.confirm_token, /^[a-f0-9]{64}$/)
      }
    }

    return request('tools/call', params)
  })
  if (runner.readOnly) {
    await wait('Worktree · 已保留')
    assert.match(elements['#status'].text, /只读/)
    assert.match(elements.main.text, /Worktree · 已保留/)
    assert.ok(elements.main.find('快速模式'))
    const standard = structuredClone(initial) as {
      structuredContent: { detail: { fast: boolean } }
    }
    standard.structuredContent.detail.fast = false
    send({ method: 'ui/notifications/tool-result', params: standard })
    await wait('标准模式（关闭快速）')
    assert.doesNotMatch(elements.main.text, /清理 Worktree/)
    tabs[1].onclick()
    assert.match(elements.main.text, /CLI 支持写入，服务已禁用/)
    assert.equal(elements.main.matches('支持快速模式').length, 1)
    assert.match(elements.main.text, /USTC 词元工坊/)
    const move = async (direction: string, index = 0) => {
      const first = elements.main.matches(direction)[index]
      assert.ok(!first.disabled)
      let stopped = false
      const event = new Event('click', { cancelable: true })
      event.stopPropagation = () => {
        stopped = true
      }
      first.onclick(event)
      assert.ok(event.defaultPrevented && stopped)
      const until = Date.now() + 3000
      while (elements.main.matches(direction).includes(first) && Date.now() < until) await delay(10)
      assert.ok(!elements.main.matches(direction).includes(first))
    }
    assert.ok(elements.main.find('↑')!.disabled)
    assert.ok(elements.main.matches('↓').at(-1)!.disabled)
    await move('↓')
    await wait('恢复默认顺序')
    assert.deepEqual(runner.db.harnessOrder().slice(0, 2), ['claude', 'codex'])
    assert.ok(elements.main.text.indexOf('Claude Code') < elements.main.text.indexOf('Codex'))
    await move('↑', 1)
    assert.deepEqual(runner.db.harnessOrder().slice(0, 2), ['codex', 'claude'])
    await move('↓')
    elements.main.find('恢复默认顺序')!.onclick()
    const until = Date.now() + 3000
    while (elements.main.find('恢复默认顺序') && Date.now() < until) await delay(10)
    assert.deepEqual(runner.db.harnessOrder(), [])
    assert.ok(elements.main.text.indexOf('Claude Code') > elements.main.text.indexOf('Codex'))
    tabs[2].onclick()
    assert.match(elements.main.text, /原生会话落盘：始终无痕/)
    assert.match(elements.main.text, /会话绑定/)
    assert.doesNotMatch(elements.main.text, /全部重置|重置会话/)
    assert.deepEqual(calls, Array(4).fill('harness_app_snapshot'))
    return
  }
  await wait('清理 Worktree')
  if (dirty) assert.ok(elements.main.text.includes('tracked file.txt'))
  assert.doesNotMatch(elements.main.text, /MOCKSECRET/)
  elements.main.find('清理 Worktree')!.onclick()
  assert.ok(elements.dialog.open)
  assert.deepEqual(calls, [])
  elements['#proceed'].onclick()
  if (dirty) {
    const deadline = Date.now() + 10000
    while (!elements.dialog.open && Date.now() < deadline) await delay(15)
    assert.ok(elements.dialog.open, elements['#notice'].text)
    assert.match(elements.p.text, /强制清理.*未提交变更/)
    assert.deepEqual(calls, ['harness_worktrees'])
    elements['#proceed'].onclick()
  }
  await wait('已清理')
  assert.equal(elements.main.find('清理 Worktree'), undefined)
  assert.deepEqual(calls, ['harness_worktrees', 'harness_worktrees', 'harness_app_snapshot'])
  assert.match(elements['#status'].text, /已连接.*完整/)
  assert.match(elements['#connection-details'].text, /服务 .*最近成功刷新.*连续失败 0/)
  denied = 'unauthorized'
  elements['#refresh'].onclick()
  await delay(100)
  assert.match(elements['#notice'].text, /未授权 harness_app_snapshot.*白名单/)
  assert.match(elements['#connection-details'].text, /连续失败 1/)
  for (const reason of [
    '工具已禁用',
    '未授权',
    'tool harness_app_snapshot is disabled',
    'allowlist denied',
    'forbidden'
  ]) {
    denied = reason
    elements['#refresh'].onclick()
    await delay(30)
    assert.match(elements['#notice'].text, /未授权 harness_app_snapshot.*白名单/)
  }
  for (const reason of [
    'harness_app_snapshot timed out',
    'unauthorized timeout',
    'state.sqlite permission denied',
    'EACCES forbidden',
    'EPERM not allowed'
  ]) {
    denied = reason
    elements['#refresh'].onclick()
    await delay(30)
    assert.equal(elements['#notice'].text, reason)
  }
}
