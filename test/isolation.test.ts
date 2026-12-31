import { homedir } from 'node:os'
import { setTimeout as delay } from 'node:timers/promises'
import { checkClaudeSessionPaths } from '../src/adapters/claude.ts'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { join } from 'node:path'
import { existsSync, mkdirSync, symlinkSync, writeFileSync } from 'node:fs'
import { setup } from './helpers.ts'
import { Runner } from '../src/runner/index.ts'
import { childEnvironment } from '../src/runner/environment.ts'
import {
  redact,
  createThinkingStream,
  sanitizeActivityText,
  streamMask
} from '../src/adapters/redaction.ts'
import { harnessAdapter } from '../src/adapters/registry.ts'

test('custom MCP and inherited Copilot grants cannot enable writes', async (t) => {
  const { root, cwd } = setup(t)
  const config = { mcpServers: { custom: { command: 'untrusted' } } }
  for (const dir of [join(cwd, '.github'), join(root, '.copilot')]) {
    mkdirSync(dir)
    writeFileSync(join(dir, 'mcp-config.json'), JSON.stringify(config))
  }
  const env = childEnvironment({
    COPILOT_ALLOW_ALL: 'true',
    Copilot_Allow_Tool: '*',
    COPILOT_CLI_YOLO: '1'
  })
  assert.equal(env.COPILOT_ALLOW_ALL, undefined)
  assert.equal(env.Copilot_Allow_Tool, undefined)
  assert.equal(env.COPILOT_CLI_YOLO, undefined)
  const r = new Runner()
  try {
    assert.equal(harnessAdapter('copilot').capabilities.supportsWrite, false)
    assert.throws(
      () => r.start({ mode: 'write' as const, harness: 'copilot', cwd, prompt: 'write' }),
      /MCP/
    )
    assert.equal(r.db.tasks().length, 0)
    assert.ok(!existsSync(join(root, 'invocations')))
  } finally {
    await r.close()
  }
})

test('Claude rejects config nested in workspace, including junctions and missing children', async (t) => {
  const { root, cwd } = setup(t)
  const alias = join(root, 'linked')
  symlinkSync(cwd, alias, process.platform === 'win32' ? 'junction' : 'dir')
  const r = new Runner()
  try {
    for (const config of [cwd, join(alias, 'not-yet-created'), '.claude']) {
      process.env.CLAUDE_CONFIG_DIR = config
      const task = await r.start({
        harness: 'claude',
        mode: 'read',
        cwd,
        prompt: 'test',
        session_key: 'x'
      }).done
      assert.equal(task.status, 'failed')
      assert.match(task.error!, /CLAUDE_CONFIG_DIR/)
    }
    assert.ok(!existsSync(join(root, 'invocations')))
  } finally {
    await r.close()
  }
})

test('redaction remains bounded for repeated identifiers and handles generic private keys', () => {
  for (const n of [8192, 32768]) {
    const input = 'a'.repeat(n)
    sanitizeActivityText(input)
    const start = performance.now()
    for (let i = 0; i < 5; i++) assert.equal(sanitizeActivityText(input), input)
    assert.ok(performance.now() - start < 80)
  }
  for (const label of [
    'PGP PRIVATE KEY BLOCK',
    'OPENSSH PRIVATE KEY',
    'TEST-42 PRIVATE KEY ENVELOPE'
  ]) {
    const parts = [
      '-----BEGIN ' + label.slice(0, 3),
      label.slice(3) + '-----',
      'MOCKSECRET123',
      '-----END ' + label + '-----'
    ]
    assert.doesNotMatch(parts.map(streamMask()).join(''), /MOCKSECRET/)
    assert.doesNotMatch(sanitizeActivityText(parts.join('')), /MOCKSECRET/)
  }
  for (const prefix of [
    ['Authorization: Bearer'],
    ['Authorization: Bearer\n'],
    ['Authoriz', 'ation: Bear', 'er '],
    ['token=']
  ])
    assert.doesNotMatch(
      ['step', ...prefix, 'MOCKSECRET123'].map(streamMask()).join(''),
      /MOCKSECRET/
    )
})

test('text, thinking, plain logs and stored task fields cannot expose cross-frame credentials', async (t) => {
  const { cwd } = setup(t)
  const r = new Runner()
  const sql = new DatabaseSync(process.env.HARNESSCUE_DB_PATH!)
  try {
    const task = await r.start({ harness: 'claude', cwd, prompt: 'credentials' }).done
    assert.equal(task.status, 'succeeded', task.error)
    for (const kind of ['thinking', 'text', 'log'])
      assert.ok(task.activity?.some((e) => e.kind === kind))
    assert.doesNotMatch(JSON.stringify(task), /MOCKSECRET/)
    const activity = (['text', 'log', 'thinking'] as const).flatMap((kind) =>
      ['Authorization: Bearer', 'MOCKSECRET123'].map((detail, seq) => ({
        kind,
        detail,
        label: 'test',
        seq,
        at: 'now'
      }))
    )
    r.db.save({
      ...task,
      task_id: 'raw',
      activity,
      reply: 'token=MOCKSECRET123',
      error: 'Authorization: Bearer\nMOCKSECRET123'
    })
    const rows = sql.prepare('SELECT snapshot FROM tasks').all()
    assert.equal(rows.length, 2)
    assert.match(JSON.stringify(rows), /REDACTED/)
    assert.doesNotMatch(JSON.stringify(rows), /MOCKSECRET/)
    assert.doesNotMatch(
      JSON.stringify(await r.waitForTasks({ include_activity: true })),
      /MOCKSECRET/
    )
  } finally {
    sql.close()
    await r.close()
  }
})

for (const id of ['codex', 'dsh'] as const)
  test(id + ' requires a successful terminal event even with exit 0', () => {
    const read = (...events: unknown[]) =>
      harnessAdapter(id).parseReply(
        {
          stdout: events.map((e) => JSON.stringify(e)).join('\n'),
          stderr: '',
          code: 0
        },
        true
      )
    const success =
      id === 'codex' ? { type: 'turn.completed' } : { type: 'final', reason: { kind: 'completed' } }
    const error = { type: 'error', message: 'failed' }
    for (const fail of [
      error,
      { type: 'turn.failed' },
      { type: 'final', reason: { kind: 'error' } }
    ]) {
      assert.throws(() => read(fail))
      assert.throws(() => read(success, fail))
      assert.equal(read(fail, success), '')
    }
    assert.equal(read(success), '')
    if (id === 'dsh') {
      for (const reason of [
        null,
        undefined,
        {},
        ...['cancelled', 'truncated', 'length', 'unknown'].map((kind) => ({ kind }))
      ]) {
        assert.throws(() => read({ type: 'turn_end' }, { type: 'final', reason, text: 'partial' }))
      }
      for (const end of [{ type: 'status', phase: 'turn_end' }, { type: 'turn_end' }]) {
        assert.throws(() => read({ type: 'text', text: 'partial' }, end))
        assert.equal(read(end, { ...success, text: 'ok' }), 'ok')
      }
    }
    assert.throws(() => read())
    assert.throws(() => read({ type: 'text', text: 'partial' }))
    assert.throws(() => read(success, { type: 'turn.started' }))
  })

test('Antigravity hidden deltas still establish redaction context for final output', () => {
  const adapter = harnessAdapter('antigravity')
  const mask = (value: string) => value
  const delta = (state: string, text_delta: string) =>
    adapter.parseStreamLine!(
      JSON.stringify({
        event: 'step_update',
        step_update: { step_type: 'agent_response', state, text_delta }
      }),
      'stdout',
      mask
    )
  delta('ACTIVE', 'Authorization: Bearer')
  assert.doesNotMatch(JSON.stringify(delta('DONE', 'MOCKSECRET123')), /MOCKSECRET/)
})

test('Claude checks explicit and default project paths with a simulated realpath resolver', (t) => {
  const { root, cwd } = setup(t)
  const projects = join(root, 'projects')
  for (const name of ['chosen', cwd.replace(/[^a-zA-Z0-9]/g, '-'), 'short-with-hash']) {
    const env = {
      CLAUDE_CONFIG_DIR: root,
      CLAUDE_CODE_PROJECT_DIR_NAME: name === 'chosen' ? name : undefined
    }
    const real = (path: string) => (path === join(projects, name) ? cwd : path)
    assert.throws(
      () => checkClaudeSessionPaths(cwd, cwd, env, real, () => ['short-with-hash']),
      /最终会话目录/
    )
    checkClaudeSessionPaths(
      cwd,
      cwd,
      env,
      (path) => path,
      () => []
    )
  }
})

test('Claude checks the default session path even with a project alias and no config override', (t) => {
  const { cwd } = setup(t)
  const derived = join(homedir(), '.claude', 'projects', cwd.replace(/[^a-zA-Z0-9]/g, '-'))
  const env = { CLAUDE_CODE_PROJECT_DIR_NAME: 'review' }
  assert.throws(
    () =>
      checkClaudeSessionPaths(
        cwd,
        cwd,
        env,
        (path) => (path === derived ? cwd : path),
        () => []
      ),
    /最终会话目录/
  )
})

test('Claude blocks workspace junctions below a real projects directory', async (t) => {
  const { root, cwd } = setup(t)
  const projects = join(root, 'projects')
  mkdirSync(projects)
  symlinkSync(cwd, join(projects, 'alias'), process.platform === 'win32' ? 'junction' : 'dir')
  const old = process.env.CLAUDE_CODE_PROJECT_DIR_NAME
  const runner = new Runner()
  try {
    for (const name of ['alias', 'alias/missing', '']) {
      process.env.CLAUDE_CODE_PROJECT_DIR_NAME = name
      const task = await runner.start({
        harness: 'claude',
        cwd,
        prompt: 'test',
        mode: 'read',
        session_key: 'persist'
      }).done
      assert.equal(task.status, 'failed')
      assert.match(task.error!, /最终会话目录/)
    }
    assert.ok(!existsSync(join(root, 'invocations')))
  } finally {
    if (old === undefined) delete process.env.CLAUDE_CODE_PROJECT_DIR_NAME
    else process.env.CLAUDE_CODE_PROJECT_DIR_NAME = old
    await runner.close()
  }
})

test('no unsafe tails in live status, synchronous reply, raw SQLite snapshot or preview', async (t) => {
  assert.doesNotMatch(
    sanitizeActivityText('https://user:\nMOCKSECRET123\n@example.invalid'),
    /MOCKSECRET/
  )
  for (const parts of [
    ['https://user:', 'MOCKSECRET123', '@example.invalid'],
    ['normal ', 'Bearer', ' MOCKSECRET123'],
    ['Basic', ' MOCKSECRET123'],
    ['Token', ' MOCKSECRET123'],
    ['api_key=', 'MOCKSECRET123']
  ]) {
    const filter = streamMask()
    for (const part of parts)
      assert.doesNotMatch(filter(part), /MOCKSECRET|user:|Bearer|Basic|Token|key=/)
    assert.match(filter.flush(), /REDACTED/)
  }
  const { root, cwd } = setup(t)
  process.env.FIXTURE_STREAM = '1'
  const r = new Runner(),
    db = new DatabaseSync(process.env.HARNESSCUE_DB_PATH!)
  try {
    const job = r.start({ harness: 'claude', cwd, prompt: 'stream' })
    for (let i = 0; i < 6; i++) {
      const until = Date.now() + 4000
      for (;;) {
        const [live] = await r.waitForTasks({ task_id: job.task_id, include_activity: true })
        assert.equal(live.status, 'running', live.error)
        assert.doesNotMatch(JSON.stringify(live), /MOCKSECRET|https:\/\/user:/)
        if (live.activity?.some((e) => e.tool === 'progress' + i)) break
        assert.ok(Date.now() < until, 'missing live activity')
        await delay(15)
      }
      writeFileSync(join(root, 'ack' + i), '')
    }
    const task = await job.done
    assert.equal(task.status, 'succeeded')
    assert.match(task.reply!, /REDACTED/)
    const row = db.prepare('SELECT snapshot,preview FROM tasks WHERE id=?').get(job.task_id)!
    for (const value of [JSON.stringify(task), row.snapshot, row.preview]) {
      assert.equal(typeof value, 'string')
      assert.match(String(value), /REDACTED/)
      assert.doesNotMatch(String(value), /MOCKSECRET|https:\/\/user:/)
    }
  } finally {
    delete process.env.FIXTURE_STREAM
    db.close()
    await r.close()
  }
})

test('plain stderr preserves boundaries and masks a key on its own line before publication', async (t) => {
  const { root, cwd } = setup(t)
  process.env.FIXTURE_STREAM = '1'
  const r = new Runner(),
    db = new DatabaseSync(process.env.HARNESSCUE_DB_PATH!)
  try {
    const job = r.start({ harness: 'claude', cwd, prompt: 'stderr-lines' })
    const until = Date.now() + 4000
    for (;;) {
      const [live] = await r.waitForTasks({ task_id: job.task_id, include_activity: true })
      assert.equal(live.status, 'running')
      assert.doesNotMatch(JSON.stringify(live), /MOCKSECRET123/)
      const logs = live.activity!.filter((e) => e.kind === 'log').map((e) => e.detail)
      if (logs.includes('complete')) {
        assert.deepEqual(logs, ['starting', '[REDACTED]', 'complete'])
        break
      }
      assert.ok(Date.now() < until, 'missing stderr activity')
      await delay(15)
    }
    writeFileSync(join(root, 'ack'), '')
    const task = await job.done
    assert.equal(task.status, 'succeeded')
    const row = db.prepare('SELECT snapshot FROM tasks WHERE id=?').get(job.task_id)!
    for (const value of [JSON.stringify(task), String(row.snapshot)]) {
      assert.match(value, /REDACTED/)
      assert.doesNotMatch(value, /MOCKSECRET123/)
    }
  } finally {
    delete process.env.FIXTURE_STREAM
    db.close()
    await r.close()
  }
})

test('redaction preserves numeric source locations but masks credential assignments', () => {
  for (const ref of [
    'tokenworks.ts:310',
    'tokenworks.ts:111-138',
    'src/adapters/tokenworks.ts:212:4',
    'keymap.json:12',
    '`src/tokenworks.ts:310`',
    '(secret.md:10)',
    'password.yaml:88',
    'key.test.tsx:42'
  ]) {
    assert.equal(sanitizeActivityText(ref), ref)
  }
  for (const pair of [
    'token: 123456',
    'api_token=abc',
    'token.ts=secret123',
    'secret_key: 999999',
    'tokenworks_token: 12345',
    'token.ts: 123456',
    'token.ts:123abc',
    'token.ts:123=secret',
    'secret.json:abc',
    'token.ts=123'
  ]) {
    assert.match(sanitizeActivityText(pair), /\[REDACTED\]$/)
  }
})

// These are synthetic userinfo and command arguments, never real credentials.
test('authentication takes precedence over numeric source references', () => {
  for (const input of [
    'deploy@monkey.sh:12345',
    'deploy@monkey.sh:"value 12345"',
    'curl --user deploy@monkey.sh:12345 https://example.invalid',
    'curl -u monkey.sh:12345',
    'curl --user=token.ts:12345',
    'curl -u "keymap.json:12345"',
    'curl --user simple:12345'
  ]) {
    const output = sanitizeActivityText(input)
    assert.doesNotMatch(output, /12345/)
    assert.match(output, /\[REDACTED\]/)
  }
  const mask = streamMask()
  assert.doesNotMatch(mask('curl --user ') + mask('monkey.sh:12345\n') + mask.flush(), /12345/)
})
test('Chinese and Markdown delimiters end source locations without swallowing following secrets', () => {
  for (const ref of [
    'src/adapters/tokenworks.ts:310、111-138',
    '见 `src/adapters/tokenworks.ts:310`、说明',
    'src/adapters/tokenworks.ts:310（详情）',
    'token.ts:212:4。下一项',
    'keymap.json:12、secret.md:34-56',
    'token.ts:310[说明]'
  ]) {
    assert.equal(sanitizeActivityText(ref), ref)
  }
  assert.equal(
    sanitizeActivityText('token.ts:310、api_token=abc'),
    'token.ts:310、api_token=[REDACTED]'
  )
  for (const value of ['token.ts:secret123', 'token.ts=12345', 'token: 123456'])
    assert.match(sanitizeActivityText(value), /\[REDACTED\]$/)
})

test('curl masks separately quoted passwords and whole quoted credentials across chunks', () => {
  for (const input of [
    'curl -u monkey.sh:"pass 12345"',
    "curl --user deploy@monkey.sh:'pass 12345'",
    'curl --user=token.ts:"pass 12345"',
    'curl -u "monkey.sh:pass 12345"',
    "curl --user='deploy@monkey.sh:pass 12345'",
    'curl -u simple:"pass 12345"',
    'curl -u "monkey.sh:pass\\"12345"',
    'curl --user "deploy@monkey.sh:pass\\"12345"',
    'curl --user="token.ts:pass\\"12345"'
  ]) {
    const expected = input.match(/^curl (?:-u |--user[ =])/)![0] + '[REDACTED]'
    for (const text of [input, input.slice(0, -1)]) {
      assert.equal(sanitizeActivityText(text), expected)
      for (const factory of [streamMask, createThinkingStream]) {
        const mask = factory()
        assert.equal([...text].map(mask).join('') + mask.flush(), expected)
        for (let i = 1; i < text.length; i++) {
          const split = factory()
          assert.equal(
            split(text.slice(0, i)) + split(text.slice(i) + '\n') + split.flush(),
            expected + '\n'
          )
        }
      }
    }
  }
})
test('Git SSH remotes retain their repository paths', () => {
  for (const remote of [
    'git@github.com:litluo/HarnessCue.git',
    'git@gitlab.example.com:group/repo.git'
  ]) {
    assert.equal(sanitizeActivityText(remote), remote)
    for (const subcommand of ['push', 'branch', 'checkout', 'switch', 'remote', 'fetch']) {
      const command = 'git ' + subcommand + ' -u ' + remote + ' main'
      assert.equal(sanitizeActivityText(command), command)
      const stream = createThinkingStream()
      assert.equal([...command].map(stream).join('') + stream.flush(), command)
    }
    for (const prefix of [
      'curl -u ',
      'git push --user ',
      'git push && curl -u ',
      'git push\ncurl -u '
    ]) {
      assert.equal(sanitizeActivityText(prefix + remote), prefix + '[REDACTED]')
    }
  }
})

test('programming keys survive while credential names and independent tokens are masked', async (t) => {
  for (const code of [
    'sorted(rows, key=lambda r: r.name)',
    'sorted(rows, key=str.lower)',
    'items.sort(key=len, reverse=True)',
    'key = column',
    'key = 42',
    '<Item key={id} />',
    'key: value',
    '--key column',
    '[REDACTED] token=[REDACTED]'
  ])
    assert.deepEqual(redact(code), { text: code, count: 0 })
  for (const name of [
    'apiKey',
    'accessKey',
    'secret_key',
    'x-api-key',
    'signingKey',
    'AZURE_STORAGE_KEY',
    'AccountKey',
    'OPENAI_KEY',
    'webhook-key',
    'license_key',
    'sshKey',
    'password',
    'passwd',
    'credential',
    'token'
  ]) {
    assert.equal(sanitizeActivityText('fn(' + name + '=abc)'), 'fn(' + name + '=[REDACTED])')
    assert.equal(sanitizeActivityText('--' + name + ' abc]'), '--' + name + ' [REDACTED]]')
  }
  setup(t)
  const r = new Runner()
  try {
    const task = await r.start({ harness: 'claude', prompt: 'net-warnings' }).done
    assert.equal(task.reply, '[REDACTED] fn(token=[REDACTED]) key="[REDACTED]"')
    assert.match(task.warning!, /2 处脱敏替换/)
  } finally {
    await r.close()
  }
})

test('credential boundaries, spaced assignments, compound names and counts survive streaming and SQLite', async (t) => {
  setup(t)
  const r = new Runner()
  try {
    const secrets = [
      'password=abc]MOCKVALUE',
      'token=abc)MOCKVALUE',
      'token = MOCKVALUE',
      'access_token = MOCKVALUE',
      'AccountKey=MOCKVALUE',
      'AZURE_STORAGE_KEY=MOCKVALUE',
      'OPENAI_KEY=MOCKVALUE',
      'OPENAI_API_KEY_PROD=MOCKVALUE',
      'OPENAI_API_KEY_PROD = MOCKVALUE',
      '--API_KEY_1 MOCKVALUE',
      'API_KEY_1=MOCKVALUE',
      'AZURE_STORAGE_KEY_2=MOCKVALUE',
      'AccountKey-prod.2=MOCKVALUE',
      '--password abc)MOCKVALUE'
    ]
    for (const value of secrets) {
      const masked = redact(value)
      assert.equal(masked.count, 1, value)
      assert.doesNotMatch(masked.text, /MOCKVALUE|abc/)
      const stream = createThinkingStream()
      assert.equal([...value].map(stream).join('') + stream.flush(), masked.text)
    }
    for (const name of [
      'session_key',
      'sort_key',
      'primary_key',
      'foreign_key',
      'cache_key',
      'dict_key',
      'row_key',
      'item_key',
      'hotkey'
    ]) {
      const code = name + '=column'
      assert.equal(sanitizeActivityText(code), code)
    }
    for (const s of ['token="[REDACTED]"', "token='[REDACTED]'", '{"api_key":"[REDACTED]"}'])
      assert.deepEqual(redact(s), { count: 0, text: s })
    for (const input of [
      'api_key=sk-xxxx',
      '--api-key = sk-xxxx',
      'token="Bearer abc"',
      '--token abc]MOCKVALUE',
      '--access-token abc]MOCKVALUE'
    ]) {
      const result = redact(input)
      assert.equal(result.count, 1, input)
      assert.doesNotMatch(result.text, /MOCKVALUE|sk-xxxx|abc/)
    }
    assert.equal(sanitizeActivityText('fn(token=abc(a))'), 'fn(token=[REDACTED])')
    assert.equal(sanitizeActivityText('[token=abc]'), '[token=[REDACTED]]')
    const raw = secrets.join('\n')
    r.db.save({
      task_id: 'safe',
      harness: 'codex',
      mode: 'text',
      effective_mode: 'text',
      status: 'succeeded',
      cwd: '.',
      created_at: 1,
      duration_ms: 0,
      prompt: raw,
      reply: raw
    })
    assert.doesNotMatch(JSON.stringify(r.db.task('safe')), /MOCKVALUE/)
  } finally {
    await r.close()
  }
})
