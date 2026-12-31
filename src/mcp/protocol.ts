import { qoderWriteRefsError, claudeWriteRefsError } from '../contracts/agents.ts'
import { statusBudget } from '../storage/tasks.ts'
import { monitorSummary } from './monitor.ts'
import { sanitizeActivityText } from '../adapters/redaction.ts'
import { monitorResource, readMonitor } from './resources.ts'
import type { Runtime } from './tools.ts'
import { DomainError } from '../adapters/utils.ts'
import { appVersion } from '../contracts/tools.ts'
import { availableTools, record, valid } from './schema.ts'
import { executeTool } from './tools.ts'

type Id = string | number
const isId = (value: unknown): value is Id =>
  typeof value === 'string' || (typeof value === 'number' && Number.isSafeInteger(value))
export function rpcError(id: Id | null, code: number, message: string) {
  return { jsonrpc: '2.0', id, error: { code, message } }
}

export function batchError(message: unknown[]) {
  if (!message.length || message.some((item) => record(item) && item.method === 'initialize'))
    return rpcError(null, -32600, 'Invalid Request')
  if (message.length > 32) return rpcError(null, -32003, 'Batch size exceeds limit (32)')
}

export function createProtocol(runtime: Runtime) {
  let apps = false
  let visible = availableTools(false, runtime.readOnly)
  let state: 'uninitialized' | 'initializing' | 'ready' | 'closed' = 'uninitialized'
  const close = () => {
    state = 'closed'
  }
  if (runtime.shutdownSignal.aborted) close()
  else runtime.shutdownSignal.addEventListener('abort', close, { once: true })
  const active = new Map<Id, Set<AbortController>>()
  return async function handle(message: unknown) {
    if (!Array.isArray(message)) return single(message)
    // 初始化必须单独发送，在派发任何同批写操作之前拒绝整个批次。
    const error = batchError(message)
    if (error) return error
    const replies = (await Promise.all(message.map((item) => single(item)))).filter(
      (r) => r !== undefined
    )
    return replies.length ? replies : undefined
  }

  async function single(message: unknown) {
    if (
      !record(message) ||
      message.jsonrpc !== '2.0' ||
      typeof message.method !== 'string' ||
      (message.id !== undefined && !isId(message.id))
    )
      return rpcError(null, -32600, 'Invalid Request')
    const { id, method } = message
    const params = message.params === undefined ? {} : message.params
    if (state === 'closed')
      return id === undefined ? undefined : rpcError(id, -32000, 'Server closed')
    if (id === undefined) {
      if (method === 'notifications/initialized' && record(params) && state === 'initializing')
        state = 'ready'
      if (!record(params) && !Array.isArray(params))
        return rpcError(null, -32600, 'Invalid Request')
      if (method === 'notifications/cancelled' && record(params) && isId(params.requestId)) {
        const pending = active.get(params.requestId)
        if (pending?.size === 1) for (const controller of pending) controller.abort()
      }
      return
    }
    if (
      method === 'tools/call' &&
      record(params) &&
      (params.name === 'harness_status' || params.name === 'harness_threads') &&
      typeof id === 'string' &&
      Buffer.byteLength(JSON.stringify(id)) > statusBudget - 1024
    )
      return rpcError(null, -32600, 'Request ID too long')
    const result = (result: unknown) => ({ jsonrpc: '2.0', id, result })
    const invalid = () => rpcError(id, -32602, 'Invalid params')
    if (!record(params)) return invalid()
    if (
      ['tools/list', 'tools/call', 'resources/list', 'resources/read'].includes(method) &&
      state !== 'ready'
    )
      return rpcError(id, -32002, 'Server not initialized')
    switch (method) {
      case 'initialize':
        if (state !== 'uninitialized') return rpcError(id, -32600, 'Already initialized')
        if (
          typeof params.protocolVersion !== 'string' ||
          !params.protocolVersion.trim() ||
          !record(params.capabilities) ||
          !record(params.clientInfo) ||
          typeof params.clientInfo.name !== 'string' ||
          !params.clientInfo.name.trim() ||
          typeof params.clientInfo.version !== 'string' ||
          !params.clientInfo.version.trim()
        )
          return invalid()
        const extensions = params.capabilities.extensions
        const ui = record(extensions) && extensions['io.modelcontextprotocol/ui']
        apps =
          record(ui) &&
          Array.isArray(ui.mimeTypes) &&
          ui.mimeTypes.includes(monitorResource.mimeType)
        visible = availableTools(apps, runtime.readOnly)
        state = 'initializing'
        return result({
          protocolVersion: params.protocolVersion === '2024-11-05' ? '2024-11-05' : '2025-03-26',
          capabilities: { tools: { listChanged: false }, resources: { listChanged: false } },
          serverInfo: { name: 'HarnessCue', version: appVersion }
        })
      case 'ping':
        return result({})
      case 'resources/list':
        return result({ resources: [monitorResource] })
      case 'resources/read':
        if (typeof params.uri !== 'string') return invalid()
        if (params.uri !== monitorResource.uri) return rpcError(id, -32002, 'Resource not found')
        try {
          return result(await readMonitor())
        } catch {
          return rpcError(id, -32603, 'Monitor HTML unavailable or invalid. Run pnpm build:ui.')
        }
      case 'tools/list':
        return result({ tools: visible })
      case 'tools/call': {
        if (!apps && params.name === 'harness_app_snapshot')
          return rpcError(
            id,
            -32602,
            'harness_app_snapshot 仅供 MCP Apps 看板使用。请确认宿主声明 UI 能力并放行该工具，重载 MCP 或新建会话。'
          )
        if (
          runtime.readOnly &&
          (params.name === 'harness_run' || params.name === 'harness_worktrees')
        )
          return rpcError(id, -32602, '只读服务未启用该工具。')
        const tool = visible.find((t) => t.name === params.name)
        if (!tool && params.name === 'harness_threads')
          return rpcError(
            id,
            -32602,
            '原生会话查询默认关闭。请在服务环境设置 HARNESSCUE_NATIVE_THREADS=read 并重载 MCP。'
          )
        const args = params.arguments === undefined ? {} : params.arguments
        if (!tool || !record(args)) return invalid()
        if (
          (tool.name === 'harness_start' || tool.name === 'harness_run') &&
          args.isolation === 'worktree'
        ) {
          if (args.session_key !== undefined)
            return rpcError(id, -32602, 'worktree 不支持 session_key')
          if (args.mode !== undefined && args.mode !== 'write')
            return rpcError(id, -32602, 'worktree 仅支持 write 模式')
        }
        if (
          (args.harness === 'qodercn' || args.harness === 'claude') &&
          args.read_only_dirs !== undefined &&
          (tool.name === 'harness_run' || (tool.name === 'harness_start' && args.mode === 'write'))
        )
          return rpcError(
            id,
            -32602,
            args.harness === 'qodercn' ? qoderWriteRefsError : claudeWriteRefsError
          )
        if (!valid(tool.inputSchema, args)) return invalid()
        const controller = new AbortController()
        const pending = active.get(id) ?? new Set<AbortController>()
        active.set(id, pending)
        pending.add(controller)
        try {
          const signal = AbortSignal.any([runtime.shutdownSignal, controller.signal])
          if (signal.aborted) throw new DomainError('服务正在关闭。')
          if (!apps && tool.name === 'harness_open_monitor') {
            const text = await monitorSummary(runtime, signal)
            if (controller.signal.aborted) return
            return result({ content: [{ type: 'text', text }] })
          }
          // Reserve the escaped ID, text block and (for status) the tasks wrapper.
          let budget: number | undefined
          if (tool.name === 'harness_threads' || tool.name === 'harness_status') {
            const text = tool.name === 'harness_status' ? '{"tasks":[]}' : ''
            budget =
              statusBudget -
              Buffer.byteLength(JSON.stringify(result({ content: [{ type: 'text', text }] })))
          }
          const value = await executeTool(runtime, tool.name, args, signal, budget)
          if (controller.signal.aborted) return
          const failed =
            (tool.name === 'harness_ask' || tool.name === 'harness_run') &&
            'status' in value &&
            value.status !== 'succeeded'
          const structured =
            apps && (tool.name === 'harness_open_monitor' || tool.name === 'harness_app_snapshot')
          const text =
            tool.name === 'harness_open_monitor' && 'tasks' in value && 'sessions' in value
              ? JSON.stringify({
                  summary:
                    'HarnessCue 看板已打开，近期任务 ' +
                    value.tasks.length +
                    ' 个，已绑定会话 ' +
                    value.sessions.length +
                    ' 个。'
                })
              : JSON.stringify(value)
          const reply = result({
            content: [{ type: 'text', text }],
            ...(failed ? { isError: true } : {}),
            ...(structured ? { structuredContent: value } : {})
          })
          const bytes = Buffer.byteLength(JSON.stringify(reply))
          if (budget !== undefined && bytes > statusBudget)
            return rpcError(id, -32602, '响应预算不足，请缩短请求 ID 或缩小查询范围。')
          if (bytes >= 1024 * 1024)
            return result({
              isError: true,
              content: [
                {
                  type: 'text',
                  text: JSON.stringify({ truncated: true, error: '响应过大，请缩小查询范围。' })
                }
              ]
            })
          return reply
        } catch (e) {
          if (controller.signal.aborted) return
          const text =
            e instanceof DomainError
              ? sanitizeActivityText(e.message)
              : '操作失败，请检查本机服务状态。'
          return result({ isError: true, content: [{ type: 'text', text }] })
        } finally {
          pending.delete(controller)
          if (!pending.size) active.delete(id)
        }
      }
      default:
        return rpcError(id, -32601, 'Method not found')
    }
  }
}
