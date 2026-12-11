// tack update: fast-forward only, deps only when the lockfile moved, refuse anything risky.
// real git, in temp repos; npm is stubbed
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, realpathSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, test } from 'node:test'
import { formatUpdate, update } from '../src/update.ts'

const g = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8', env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' } }).trim()

/** a remote with one commit, and a clone of it (the "install") */
function setup() {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'tack-update-')))
  const upstream = join(base, 'upstream')
  g(base, 'init', '-q', '-b', 'main', upstream)
  writeFileSync(join(upstream, 'a.txt'), 'one\n')
  writeFileSync(join(upstream, 'package-lock.json'), '{"v":1}\n')
  g(upstream, 'add', '.')
  g(upstream, 'commit', '-qm', 'first')
  const install = join(base, 'install')
  g(base, 'clone', '-q', upstream, install)
  const commit = (file: string, text: string, msg: string) => {
    writeFileSync(join(upstream, file), text)
    g(upstream, 'add', '.')
    g(upstream, 'commit', '-qm', msg)
  }
  let deps = 0
  const run = (check = false) => update(install, { check, deps: async () => void deps++ })
  return { upstream, install, commit, run, deps: () => deps }
}

describe('tack update', () => {
  test('up to date says so', async () => {
    const s = setup()
    const r = await s.run()
    assert.equal(r.status, 'current')
    assert.match(formatUpdate(r), /^tack is up to date \([0-9a-f]+\)$/)
  })

  test('--check lists what is new without pulling', async () => {
    const s = setup()
    s.commit('a.txt', 'two\n', 'second')
    const before = g(s.install, 'rev-parse', 'HEAD')
    const r = await s.run(true)
    assert.equal(r.status, 'available')
    assert.equal(g(s.install, 'rev-parse', 'HEAD'), before)
    assert.match(formatUpdate(r), /^1 new commit \([0-9a-f]+ → [0-9a-f]+\)\. tack update pulls them:\n {2}[0-9a-f]+ second$/)
  })

  test('pulls new commits; reinstalls deps only when the lockfile changed', async () => {
    const s = setup()
    s.commit('a.txt', 'two\n', 'second')
    let r = await s.run()
    assert.equal(r.status, 'updated')
    assert.equal(s.deps(), 0)
    assert.equal(g(s.install, 'log', '-1', '--format=%s'), 'second')
    s.commit('package-lock.json', '{"v":2}\n', 'bump deps')
    r = await s.run()
    assert.equal(r.depsChanged, true)
    assert.equal(s.deps(), 1)
    assert.match(formatUpdate(r), /updated .* \(1 commit\):\n {2}[0-9a-f]+ bump deps\nrunning sessions keep the old code until you restart them\./)
  })

  test('local edits: refuses, touches nothing', async () => {
    const s = setup()
    s.commit('a.txt', 'two\n', 'second')
    writeFileSync(join(s.install, 'a.txt'), 'my edit\n')
    const r = await s.run()
    assert.equal(r.status, 'refused')
    assert.match(r.message ?? '', /uncommitted changes .* commit or stash them/)
    assert.equal(g(s.install, 'log', '-1', '--format=%s'), 'first')
  })

  test('a diverged checkout: refuses instead of merging', async () => {
    const s = setup()
    s.commit('a.txt', 'two\n', 'second')
    writeFileSync(join(s.install, 'b.txt'), 'local\n')
    g(s.install, 'add', '.')
    g(s.install, 'commit', '-qm', 'local work')
    const r = await s.run()
    assert.equal(r.status, 'refused')
    assert.match(r.message ?? '', /1 commit\(s\) that origin\/main doesn't, so it can't fast-forward/)
  })

  test('not a git checkout, or no upstream: says what to do', async () => {
    const plain = realpathSync(mkdtempSync(join(tmpdir(), 'tack-update-plain-')))
    assert.match((await update(plain)).message ?? '', /isn't a git checkout/)
    g(plain, 'init', '-q', '-b', 'main')
    writeFileSync(join(plain, 'x'), 'x')
    g(plain, 'add', '.')
    g(plain, 'commit', '-qm', 'x')
    assert.match((await update(plain)).message ?? '', /no upstream to pull from/)
  })
})
