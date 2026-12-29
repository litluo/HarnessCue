#!/usr/bin/env node
import { appVersion } from './contracts/tools.ts'
import { scanHarnesses } from './harnesses/index.ts'
import { stdio } from './mcp/stdio.ts'

const args = process.argv.slice(2)
if (!args.length || (args.length === 1 && args[0] === '--read-only'))
  await stdio(args.length ? true : undefined).catch((error) => {
    console.error('stdio transport stopped', error.code ?? error.message)
    process.exitCode = 1
  })
else if (['--risks', '--unlock', '--unlock-all'].includes(args[0])) {
  const { maintainRisks } = await import('./storage/risks.ts')
  try {
    console.log(maintainRisks(args))
  } catch (error) {
    console.error((error as Error).message)
    process.exitCode = 2
  }
} else if (args[0] === '--print-config') {
  const { printConfig } = await import('./config/snippets.ts')
  try {
    console.log(printConfig(args.slice(1)))
  } catch (error) {
    console.error((error as Error).message)
    process.exitCode = 2
  }
} else if (args.includes('--version')) console.log(appVersion)
else if (args.includes('--doctor')) {
  const harnesses = await scanHarnesses()
  const environment = {
    version: appVersion,
    node: process.version,
    platform: process.platform,
    arch: process.arch
  }
  if (args.includes('--json')) console.log(JSON.stringify({ ...environment, harnesses }))
  else {
    console.log('HarnessCue', appVersion, process.version, process.platform, process.arch)
    for (const h of harnesses)
      console.log(
        h.id,
        h.status,
        h.version ?? '',
        h.path ?? '',
        h.preferenceError ?? h.candidates.find((c) => c.path === h.path)?.note ?? ''
      )
  }
} else {
  console.log(
    'HarnessCue ' +
      appVersion +
      '\n  harnesscue [--read-only]  启动 stdio MCP 服务，可选只读异步模式（HARNESSCUE_READ_ONLY=1）\n  --doctor [--json]  探测本机入口\n  --print-config [antigravity|codex|claude|dsh|copilot|all] [--read-only] [--json]  输出注册模板\n  --risks [--json]  查看未确认清理的风险锁\n  --unlock <id> [--confirm]  预览或确认解除关联风险锁\n  --unlock-all [--confirm]  预览或确认解除所有可解除风险锁\n  --version  版本\n  --help  帮助'
  )
  if (!args.includes('--help')) process.exitCode = 1
}
