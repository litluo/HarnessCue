import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
const args = process.argv.slice(2)
const home = process.env.DSH_HOME
if (args.includes('--version')) console.log('0.3.0-rc.5')
else if (args.includes('--help')) console.log('DeepSeek Harness')
else if (args.includes('--dump-default-config')) {
  const profile = JSON.parse(readFileSync(join(home, 'profiles/tw/package.json'), 'utf8'))
  if (!profile.dsh.profile.bundles.includes('@ustc/tokenworks-desktop')) process.exit(2)
  console.log(
    '- id: tokenworks-bootstrap\n  config:\n    routeId: campus\n    modelCatalog:\n      alpha:\n        details: Off、Low、Medium、High、Xhigh，默认 Medium\n      beta:\n        details: Low、High，默认 High'
  )
} else {
  const mode = process.env.FIXTURE_TW
  if (mode === 'exit') process.exit(1)
  let input = ''
  const file = process.env.FIXTURE_INPUT
  if (!file) process.stdin.on('data', (b) => (input += b))
  const received = () => (file ? readFileSync(file, 'utf8') : input)
  if (mode === 'ready') {
    process.stdout.write('tokenworks-bootstrap: 配置')
    await delay(100)
    if (received()) throw Error('NOT_READY')
    console.log('已应用（2 个模型）')
  }
  for (let n = 0; n < 200 && !received(); n++) await delay(10)
  if (!received()) process.exit(2)
  writeFileSync(join(process.env.FIXTURE_ROOT, 'received'), received())
  if (args.includes('workspace-write') && process.env.FIXTURE_WORKTREE === 'yes') {
    writeFileSync('tw-output', 'result')
    writeFileSync(join(process.env.FIXTURE_ROOT, 'temporary-home'), home)
  }
  console.log(JSON.stringify({ type: 'session', sessionId: 'tw-session' }))
  console.log(JSON.stringify({ type: 'text', text: 'ok' }))
  console.log(
    JSON.stringify({ type: 'final', reason: { kind: 'completed' }, usage: { input: 12 } })
  )
  console.log('tokenworks-bootstrap: 已忽略 2 个重复键')
}
