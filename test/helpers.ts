import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { realpathSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import type { TestContext } from 'node:test'
import './windows-files.mjs'

export function setup(t: TestContext) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'hc-test-')))
  const cwd = join(root, 'workspace')
  mkdirSync(cwd)
  const fixture = fileURLToPath(new URL('./fixture.mjs', import.meta.url))
  const win = process.platform === 'win32'
  const path = join(root, win ? 'fixture.cmd' : 'fixture')
  writeFileSync(
    path,
    win
      ? '@echo off\r\n"' + process.execPath + '" "' + fixture + '" %*\r\n'
      : '#!/bin/sh\nexec "' + process.execPath + '" "' + fixture + '" "$@"\n',
    { mode: 0o700 }
  )
  const settings = {
    HARNESSCUE_ENTRY_CLAUDE: path,
    HARNESSCUE_DB_PATH: join(root, 'db'),
    HARNESSCUE_MAX_CONCURRENCY: '1',
    HARNESSCUE_DEPTH: '0',
    HARNESSCUE_MAX_DEPTH: '1',
    CLAUDE_CONFIG_DIR: root,
    FIXTURE_PID: join(root, 'pid'),
    FIXTURE_ROOT: root,
    GIT_DIR: 'injected'
  }
  for (const [k, v] of Object.entries(settings)) {
    const old = process.env[k]
    process.env[k] = v
    t.after(() => {
      if (old === undefined) delete process.env[k]
      else process.env[k] = old
    })
  }
  t.after(() => rmSync(root, { force: true, recursive: true, maxRetries: 5 }))
  return { root, cwd }
}
