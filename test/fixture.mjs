import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { appendFileSync, writeFileSync, existsSync, readFileSync, unlinkSync } from 'node:fs'
// A watchdog is a last resort when Windows disallows taskkill on the wrapper.
const watchParent = () => {
  const parent = process.ppid
  setInterval(() => {
    try {
      process.kill(parent, 0)
    } catch {
      try {
        process
          .getBuiltinModule('node:fs')
          .appendFileSync(process.env.FIXTURE_ROOT + '/watchdog', 'fallback')
      } catch {}
      process.exit(0)
    }
  }, 250)
  setTimeout(() => process.exit(3), 8000)
}
const args = process.argv.slice(2)
if (args.includes('app-server') && process.env.FIXTURE_THREADS)
  await import('./threads-fixture.mjs')
else if (process.env.FIXTURE_TW) await import('./tokenworks-fixture.mjs')
else if (args.includes('app-server') && process.env.FIXTURE_CODEX)
  await import('./codex-fixture.mjs')
else if (args.includes('--version'))
  console.log(
    process.env.FIXTURE_VERSION ??
      (process.env.FIXTURE_COPILOT ? 'Copilot CLI 1.2.3' : 'Claude Code 1.2.3')
  )
else if (args.includes('--help'))
  console.log(process.env.FIXTURE_COPILOT || '  --effort <level>  low, medium, high')
else {
  let prompt = ''
  for await (const chunk of process.stdin) prompt += chunk
  appendFileSync(process.env.FIXTURE_ROOT + '/invocations', prompt + '\n')
  const instruction = prompt.trimEnd().split(/\r?\n/).at(-1)
  if (instruction === 'worktree-change' && process.env.FIXTURE_WORKTREE === 'yes')
    prompt = instruction
  const codexExec = process.env.FIXTURE_CODEX && args.includes('exec')
  if (codexExec && prompt !== 'worktree-change') {
    console.log(JSON.stringify({ type: 'thread.started', thread_id: 'persistent' }))
    console.log(
      JSON.stringify({
        type: 'item.completed',
        item: { type: 'agent_message', text: JSON.stringify(args) }
      })
    )
    console.log(JSON.stringify({ type: 'turn.completed' }))
    process.exit(0)
  }
  if (process.env.FIXTURE_COPILOT) {
    if (prompt === 'brace-progress') {
      for (let i = 0; i < 8; i++) {
        process.stdout.write('{"index":' + i + '}')
        await new Promise((resolve) => setTimeout(resolve, 220))
      }
      process.exit(0)
    }
    console.log(JSON.stringify({ cwd: process.cwd(), args, allow: process.env.COPILOT_ALLOW_ALL }))
    process.exit(0)
  }
  const resume = args.includes('--resume') ? args[args.indexOf('--resume') + 1] : null
  if (resume && prompt === 'ambiguous') {
    console.error('Session ' + resume + ' not found')
    process.exit(0)
  }
  if (resume && prompt === 'expired') {
    console.error('Session ' + resume + ' not found')
    process.exit(1)
  }
  const send = (event) => console.log(JSON.stringify(event))
  const session_id = resume ?? randomUUID()
  send({ type: 'system', subtype: 'init', session_id })
  for (const thinking of [
    '-----BEGIN PRIVATE KEY-----',
    'hidden',
    '-----END PRIVATE KEY-----',
    'step'
  ]) {
    send({ type: 'assistant', message: { content: [{ type: 'thinking', thinking }] } })
  }
  if (prompt === 'split-reconnect') {
    for (let i = 0; i < 10; i++) {
      for (const part of ['Reconnecting ', '1/5', '\n']) {
        process.stderr.write(part)
        await new Promise((resolve) => setTimeout(resolve, 75))
      }
    }
    send({ type: 'result', subtype: 'success', result: 'ok' })
  } else if (prompt === 'mixed-noise' || prompt === 'raw-loop' || prompt === 'raw-progress') {
    for (let i = 0; i < 12; i++) {
      if (prompt === 'mixed-noise') {
        console.error('Reconnecting...')
        send({ type: 'ping' })
        send({ type: 'system', subtype: 'api_retry', attempt: i })
        console.error('keep-alive')
      } else process.stderr.write(prompt === 'raw-loop' ? 'Reconnecting... ' : 'normal output ')
      await new Promise((resolve) => setTimeout(resolve, 150))
    }
    send({ type: 'result', subtype: 'success', result: 'ok' })
  } else if (prompt === 'denied' || prompt === 'source-error') {
    send({
      type: 'result',
      is_error: true,
      subtype: 'error',
      errors: [
        prompt === 'denied'
          ? { statusCode: 403, message: 'failed to fetch' }
          : { message: 'src/app.ts:503:8' }
      ]
    })
  } else if (prompt === 'tool-errors' || prompt === 'tool-clean') {
    const failed = prompt === 'tool-errors'
    const text = 'Windows sandbox initialization failed'
    send({
      type: 'assistant',
      message: {
        content: [
          { type: 'thinking', thinking: text },
          { type: 'text', text }
        ]
      }
    })
    send({
      type: 'user',
      message: {
        content: [
          {
            type: 'tool_result',
            is_error: failed,
            content: [{ type: 'text', text: 'setup helper exited with code 5 ECONNRESET' }]
          }
        ]
      }
    })
    send({ type: 'tool_result', status: failed ? 'failed' : 'completed', output: 'ECONNRESET' })
    for (const type of ['file_change', 'mcp_tool_call', 'command_execution'])
      send({
        type: 'item.completed',
        item: {
          type,
          status: failed ? 'failed' : 'completed',
          aggregated_output: 'x'.repeat(70000) + text
        }
      })
    send({ type: 'result', subtype: 'success', result: text })
  } else if (prompt === 'net-loop' || prompt === 'net-recover') {
    writeFileSync(process.env.FIXTURE_PID, String(process.pid))
    for (let i = 0; i < (prompt === 'net-loop' ? 40 : 3); i++) {
      process.stderr.write('Reconnecting ' + i + ' token=HIDDEN\n')
      await new Promise((resolve) => setTimeout(resolve, 160))
    }
    send({ type: 'assistant', message: { content: [{ type: 'text', text: 'progress' }] } })
    await new Promise((resolve) => setTimeout(resolve, 800))
    send({ type: 'result', subtype: 'success', result: 'ok' })
  } else if (prompt.startsWith('net-fail')) {
    console.error(prompt.slice(9))
    process.exitCode = 1
  } else if (prompt === 'net-warnings') {
    console.error('Windows sandbox setup failed: setup helper exited with status 1')
    send({
      type: 'user',
      message: {
        content: [
          { type: 'tool_result', is_error: true },
          { type: 'tool_result', is_error: true }
        ]
      }
    })
    send({
      type: 'result',
      subtype: 'success',
      result: '[REDACTED] fn(token=abc) key="sk-1234567890"'
    })
  } else if (prompt.startsWith('worktree-') && process.env.FIXTURE_WORKTREE === 'yes') {
    const original = readFileSync('tracked file.txt', 'utf8').trim()
    writeFileSync('tracked file.txt', prompt + '\n')
    writeFileSync('中文 空格 #.txt', 'new')
    writeFileSync(
      prompt === 'worktree-large'
        ? 'token=MOCKSECRET' + 'x'.repeat(75) + 'MOCKSECRET'
        : 'token=MOCKSECRET',
      'safe'
    )
    unlinkSync('delete.txt')
    if (prompt === 'worktree-large') {
      for (let i = 0; i < 230; i++) writeFileSync('new-' + i, '')
      for (let i = 0; i < 350; i++)
        writeFileSync('z-' + i + '-a-long-file-name-to-limit-the-stat.txt', 'after')
    }
    if (prompt === 'worktree-hang') {
      writeFileSync(process.env.FIXTURE_PID, String(process.pid))
      watchParent()
    } else {
      await new Promise((resolve) => setTimeout(resolve, 150))
      if (prompt === 'worktree-fail') process.exit(2)
      if (codexExec) {
        send({ type: 'item.completed', item: { type: 'agent_message', text: 'changed' } })
        send({ type: 'turn.completed' })
        process.exit(0)
      }
      send({
        type: 'result',
        session_id,
        subtype: 'success',
        result: JSON.stringify({ cwd: process.cwd(), original })
      })
    }
  } else if (prompt === 'stderr-lines') {
    process.stderr.write('starting\nsk-proj-MOCKSECRET123\ncomplete \n')
    const until = Date.now() + 4000
    while (!existsSync(process.env.FIXTURE_ROOT + '/ack')) {
      if (Date.now() > until) process.exit(1)
      await new Promise((resolve) => setTimeout(resolve, 10))
    }
    send({ type: 'result', subtype: 'success', result: 'ok' })
  } else if (prompt === 'stream') {
    const parts = [
      'https://user:',
      'MOCKSECRET123',
      '@example.invalid',
      'normal ',
      'Bearer',
      ' MOCKSECRET123'
    ]
    for (const [index, value] of parts.entries()) {
      for (const type of ['thinking', 'text'])
        send({ type: 'assistant', message: { content: [{ type, [type]: value }] } })
      console.error(value)
      send({
        type: 'assistant',
        message: { content: [{ type: 'tool_use', name: 'progress' + index }] }
      })
      const until = Date.now() + 4000
      while (!existsSync(process.env.FIXTURE_ROOT + '/ack' + index)) {
        if (Date.now() > until) process.exit(1)
        await new Promise((resolve) => setTimeout(resolve, 10))
      }
    }
    const result = parts.join('') + ' ' + '.'.repeat(530000)
    send({ type: 'result', subtype: 'success', result })
  } else if (prompt === 'credentials') {
    for (const value of ['Authorization: Bearer', 'MOCKSECRET123']) {
      for (const type of ['thinking', 'text'])
        send({ type: 'assistant', message: { content: [{ type, [type]: value }] } })
      console.error(value)
    }
    send({
      type: 'result',
      subtype: 'success',
      result:
        '-----BEGIN PGP PRIVATE KEY BLOCK-----\nMOCKSECRET123\n-----END PGP PRIVATE KEY BLOCK-----'
    })
  } else if (prompt === 'side-effect' && resume) {
    send({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Edit' }] } })
    console.error('Session ' + resume + ' not found')
    process.exitCode = 1
  } else if (prompt === 'misleading' && resume) {
    send({
      type: 'result',
      session_id,
      result: 'Session ' + resume + ' not found',
      num_turns: 0,
      subtype: 'success'
    })
  } else if (prompt === 'tree') {
    const worker = spawn(process.execPath, ['-e', 'setTimeout(()=>{},15000)'], { stdio: 'ignore' })
    writeFileSync(
      process.env.FIXTURE_PID,
      JSON.stringify({ parent: process.ppid, pids: [process.pid, worker.pid] })
    )
    setTimeout(() => process.exit(3), 15000)
  } else if (prompt === 'hang') {
    writeFileSync(process.env.FIXTURE_PID, String(process.pid))
    watchParent()
  } else {
    if (prompt === 'silent') await new Promise((resolve) => setTimeout(resolve, 1500))
    if (prompt === 'busy') {
      for (let i = 0; i < 6; i++) {
        await new Promise((resolve) => setTimeout(resolve, 300))
        process.stderr.write('.')
      }
    }
    if (prompt === 'slow') await new Promise((resolve) => setTimeout(resolve, 180))
    if (prompt === 'fail') process.exit(2)
    const result = JSON.stringify({
      prompt,
      session_id,
      resume,
      cwd: process.cwd(),
      args,
      depth: process.env.HARNESSCUE_DEPTH,
      git: process.env.GIT_DIR,
      db: process.env.HARNESSCUE_DB_PATH
    })
    send({
      type: 'result',
      session_id,
      result,
      subtype: 'success',
      usage: { input_tokens: 4, output_tokens: 2 }
    })
  }
}
