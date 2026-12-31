import assert from 'node:assert/strict'
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs'
import { createInterface } from 'node:readline'

const flags = process.argv.slice(2)
assert.equal(flags.at(-1), 'app-server')
for (const flag of [
  'mcp_servers={}',
  'mcp_servers.harnesscue.enabled=false',
  'mcp_servers.plugin_service.enabled=false'
])
  assert.equal(flags[flags.indexOf(flag) - 1], '-c')
for (const feature of ['plugins', 'apps'])
  assert.equal(flags[flags.indexOf(feature) - 1], '--disable')
const path = '/private/rollout-123.jsonl',
  originUrl = 'https://example.org/private/repo.git'
const privateText =
  path +
  ' ' +
  originUrl +
  ' /private/\x1b[31mrollout-123\x1b[0m.jsonl https://example.org/\x1b[32mprivate\x1b[0m/repo.git'
assert.equal(process.env.HARNESSCUE_DEPTH, '1')
writeFileSync(process.env.FIXTURE_PID, String(process.pid))
const thread = {
  id: 'abc',
  name: 'token=SECRET',
  preview: 'hello ' + privateText,
  cwd: 'repo',
  gitInfo: { originUrl, branch: 'dev' },
  path,
  model: 'm',
  reasoningEffort: 'high',
  status: { type: 'idle' },
  ephemeral: false,
  source: 'cli',
  createdAt: 1,
  updatedAt: 2
}
const send = (value) => console.log(JSON.stringify(value))
let loop = false
let pending
async function* input() {
  if (!process.env.FIXTURE_INPUT) return yield* createInterface({ input: process.stdin })
  let count = 0
  while (true) {
    const lines = readFileSync(process.env.FIXTURE_INPUT, 'utf8').split('\n')
    while (count < lines.length - 1) yield lines[count++]
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}
for await (const line of input()) {
  const { id, method, params, error } = JSON.parse(line)
  appendFileSync(process.env.FIXTURE_ROOT + '/log', line + '\n')
  const ok = (result) => send({ id, result })
  if (method === 'initialize') {
    assert.deepEqual(params.capabilities, {})
    pending = id
    send({ id: 'approval', method: 'item/commandExecution/requestApproval' })
  } else if (id === 'approval') {
    assert.equal(error.code, -32601)
    send({ id: pending, result: {} })
  } else if (method === 'initialized') continue
  else if (method === 'config/read') {
    const mode = process.env.FIXTURE_POLICY
    ok({
      config: {
        features: { plugins: mode === 'plugins', apps: mode === 'apps' },
        mcp_servers:
          mode === 'missing'
            ? undefined
            : { harnesscue: { enabled: false }, plugin_service: { enabled: mode === 'enabled' } }
      }
    })
  } else if (method === 'thread/list') {
    if (params.searchTerm === 'stderr') {
      for (let i = 0; i < 17; i++) process.stderr.write('x'.repeat(65536))
      continue
    }
    if (params.searchTerm === 'huge') {
      const field = '\u0001'.repeat(256)
      ok({
        nextCursor: 'skipped',
        data: Array.from({ length: 50 }, (_, i) => ({
          ...thread,
          id: 'id' + i,
          name: field,
          model: field,
          source: field,
          status: field,
          reasoningEffort: field,
          gitInfo: { branch: field }
        }))
      })
      continue
    }
    if (params.searchTerm === 'hang') continue
    if (params.searchTerm === 'large') {
      ok({
        data: Array.from({ length: 50 }, (_, i) => ({
          ...thread,
          id: 'abc' + i,
          preview: '😀"'.repeat(1365)
        }))
      })
      continue
    }
    if (params.searchTerm === 'startup')
      send({ method: 'mcpServer/startupStatus/updated', params: { status: 'starting' } })
    if (params.searchTerm === 'overflow') process.stdout.write('x'.repeat(9 * 1024 * 1024))
    else ok({ data: [thread], nextCursor: 'more' })
  } else if (method === 'thread/read') ok({ thread })
  else if (method === 'thread/turns/list') {
    loop = params.cursor === 'loop'
    const big = params.cursor === 'big'
    ok({
      nextCursor: 'older',
      data: Array.from({ length: big ? 20 : 1 }, (_, i) => ({
        id: 'turn' + i,
        status: 'completed',
        items: [
          {
            type: 'userMessage',
            content: [
              { type: 'text', text: privateText + ' ' },
              { type: 'text', text: 'password=' },
              { type: 'text', text: 'SECRET' }
            ]
          },
          { type: 'reasoning', text: 'SECRET' },
          {
            type: 'agentMessage',
            phase: 'final_answer',
            text: big ? 'a' + '😀"'.repeat(6000) : 'answer ' + privateText
          }
        ]
      }))
    })
  } else if (method === 'thread/items/list') {
    ok({
      data: [
        {
          turnId: params.cursor ? 'turn0' : 'else',
          item: {
            type: 'commandExecution',
            command: params.cursor ? 'echo ' + privateText + ' token=SECRET' : 'SECRET',
            exitCode: 0,
            aggregatedOutput: 'ok ' + privateText + ' api_key=SECRET'
          }
        }
      ],
      nextCursor: params.cursor && !loop ? null : 'next'
    })
  } else process.exit(2)
}
