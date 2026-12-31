import type { TestContext } from 'node:test'
import { homedir } from 'node:os'
import { mkdirSync, writeFileSync, mkdtempSync, rmSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import { setup } from './helpers.ts'
import type { Runner } from '../src/runner/index.ts'
import { git } from '../src/runner/worktree-git.ts'
import type { Inputs } from '../src/contracts/tools.ts'

export function env(t: TestContext, key: string, value: string) {
  const old = process.env[key]
  process.env[key] = value
  t.after(() => {
    if (old === undefined) delete process.env[key]
    else process.env[key] = old
  })
}

export function isolatedRef(t: TestContext, root: string) {
  const temp = join(root, 'writable-temp')
  mkdirSync(temp)
  for (const key of ['TEMP', 'TMP', 'TMPDIR']) env(t, key, temp)
  const dir = realpathSync.native(
    mkdtempSync(join(process.platform === 'win32' ? root : homedir(), 'hc-reference-'))
  )
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 3 }))
  return dir
}
export async function fixture(t: TestContext, large = false) {
  const { cwd: repo, root } = setup(t)
  const trees = join(root, 'external trees'),
    sub = join(repo, '子目录 with spaces')
  env(t, 'HARNESSCUE_WORKTREE_ROOT', trees)
  env(t, 'FIXTURE_WORKTREE', 'yes')
  env(t, 'GIT_INDEX_FILE', join(root, 'injected'))
  env(t, 'GIT_WORK_TREE', root)
  env(t, 'GIT_COMMON_DIR', root)
  const run = async (...args: string[]) => (await git(repo, args)).text.trim()
  await run('init', '-q', '--initial-branch=main')
  mkdirSync(sub)
  const source = join(sub, 'tracked file.txt')
  writeFileSync(source, 'original\n')
  writeFileSync(join(sub, 'delete.txt'), 'delete\n')
  writeFileSync(join(repo, 'staged.txt'), 'base\n')
  if (large) {
    writeFileSync(join(sub, 'token=MOCKSECRET' + 'x'.repeat(75) + 'MOCKSECRET'), 'before')
    for (let i = 0; i < 350; i++)
      writeFileSync(join(sub, 'z-' + i + '-a-long-file-name-to-limit-the-stat.txt'), 'before')
  }
  await run('add', '--all')
  // Install a synthetic fixture object using plumbing only. No user repository is involved.
  const author = 'Fixture <test@example.invalid> 1700000000 +0000'
  const object = join(root, 'fixture-object')
  writeFileSync(
    object,
    'tree ' +
      (await run('write-tree')) +
      '\nauthor ' +
      author +
      '\ncommitter ' +
      author +
      '\n\nfixture\n'
  )
  const head = await run('hash-object', '-t', 'commit', '-w', object)
  await run('update-ref', 'HEAD', head)
  writeFileSync(source, 'unstaged\n')
  writeFileSync(join(repo, 'staged.txt'), 'staged\n')
  await run('add', 'staged.txt')
  writeFileSync(join(repo, 'untracked.txt'), 'private')
  const input = {
    harness: 'claude' as const,
    cwd: sub,
    prompt: 'worktree-change',
    mode: 'write' as const,
    isolation: 'worktree' as const
  }
  return { root, repo, sub, source, trees, input, head, run }
}

export function manage(r: Runner, args: Inputs['harness_worktrees']) {
  return r.worktrees(args)
}
export const remove = (r: Runner, id: string) =>
  manage(r, { action: 'remove', force: true, worktree_id: id })
