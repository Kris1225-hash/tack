import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, join, relative } from 'node:path'
import { after, describe, test } from 'node:test'
import { ShadowGitCheckpointer } from '../src/checkpoints.ts'
import type { CheckpointerOptions } from '../src/checkpoints.ts'

const temps: string[] = []
after(() => {
  for (const d of temps) rmSync(d, { recursive: true, force: true })
})

function tmp(prefix: string): string {
  const d = realpathSync(mkdtempSync(join(tmpdir(), prefix)))
  temps.push(d)
  return d
}

function put(root: string, rel: string, content: string | Buffer): void {
  const abs = join(root, rel)
  mkdirSync(dirname(abs), { recursive: true })
  writeFileSync(abs, content)
}

/** every file under root (skipping .git dirs and the given prefixes) -> content */
function tree(root: string, skip: string[] = []): Record<string, string> {
  const out: Record<string, string> = {}
  const walk = (dir: string) => {
    for (const name of readdirSync(dir)) {
      const abs = join(dir, name)
      const rel = relative(root, abs)
      if (name === '.git' || skip.some((s) => rel === s || rel.startsWith(s + '/'))) continue
      const st = lstatSync(abs)
      if (st.isDirectory()) walk(abs)
      else if (st.isSymbolicLink()) out[rel] = `-> ${readlinkSync(abs)}`
      else out[rel] = readFileSync(abs, 'utf8')
    }
  }
  walk(root)
  return out
}

async function setup(files: Record<string, string | Buffer> = {}, opts: CheckpointerOptions = {}) {
  const root = tmp('tack-cp-ws-')
  const store = tmp('tack-cp-store-')
  for (const [rel, content] of Object.entries(files)) put(root, rel, content)
  const cp = new ShadowGitCheckpointer(root, join(store, 'shadow.git'), opts)
  await cp.init()
  assert.equal(cp.available, true, `checkpoints unavailable: ${cp.unavailableReason}`)
  return { root, store, cp }
}

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_OPTIONAL_LOCKS: '0', GIT_AUTHOR_NAME: 'u', GIT_AUTHOR_EMAIL: 'u@x', GIT_COMMITTER_NAME: 'u', GIT_COMMITTER_EMAIL: 'u@x' },
  })
}

const sha = (p: string) => createHash('sha256').update(readFileSync(p)).digest('hex')

describe('shadow git checkpoints', () => {
  test('snapshot returns the previous id when nothing changed, a new one when something did', async () => {
    const { root, cp } = await setup({ 'a.txt': 'one\n' })
    const first = await cp.snapshot('session start', 0)
    assert.match(first!, /^[0-9a-f]{10}$/)
    assert.equal(await cp.snapshot('before turn 1', 1), first)
    put(root, 'a.txt', 'two\n')
    const second = await cp.snapshot('before turn 2', 2)
    assert.notEqual(second, first)
    const list = await cp.list()
    assert.deepEqual(
      list.map((c) => [c.id, c.label, c.turn]),
      [
        [second, 'before turn 2', 2],
        [first, 'session start', 0],
      ],
    )
    assert.ok(list[0].at >= list[1].at && Math.abs(list[0].at - Date.now()) < 60_000)
  })

  test('restore round trip: added, modified, deleted, renamed, nested, spaces and unicode', async () => {
    const { root, cp } = await setup({
      'keep.txt': 'keep\n',
      'mod.txt': 'original\n',
      'del.txt': 'delete me\n',
      'old name.txt': 'renamed content\n',
      'deep/nested/dir/file.ts': 'export const x = 1\n',
      'ünïcödé/日本.txt': 'konnichiwa\n',
      'script.sh': '#!/bin/sh\necho hi\n',
      '.gitignore': 'ignored.log\nbuild/\n',
    })
    chmodSync(join(root, 'script.sh'), 0o755)
    symlinkSync('keep.txt', join(root, 'link'))
    const before = tree(root)
    const id = (await cp.snapshot('before turn 1', 1))!

    put(root, 'mod.txt', 'changed\n')
    rmSync(join(root, 'del.txt'))
    renameSync(join(root, 'old name.txt'), join(root, 'new name.txt'))
    put(root, 'added/sub/new.txt', 'brand new\n')
    put(root, 'deep/nested/dir/file.ts', 'export const x = 2\n')
    rmSync(join(root, 'ünïcödé'), { recursive: true })
    chmodSync(join(root, 'script.sh'), 0o644)
    rmSync(join(root, 'link'))
    symlinkSync('mod.txt', join(root, 'link'))
    put(root, 'ignored.log', 'ignored stays\n')
    put(root, 'build/out.js', 'ignored dir stays\n')
    put(root, 'node_modules/pkg/index.js', 'default-excluded stays\n')

    const r = await cp.restore(id)
    assert.deepEqual(r.removed, ['added/sub/new.txt', 'new name.txt'])
    assert.deepEqual(r.restored, ['deep/nested/dir/file.ts', 'del.txt', 'link', 'mod.txt', 'old name.txt', 'script.sh', 'ünïcödé/日本.txt'])
    assert.deepEqual(tree(root, ['ignored.log', 'build', 'node_modules']), before)
    assert.equal(lstatSync(join(root, 'script.sh')).mode & 0o111, 0o111, 'executable bit restored')
    assert.equal(existsSync(join(root, 'added')), false, 'emptied directories are pruned')
    // ignored files are never touched
    assert.equal(readFileSync(join(root, 'ignored.log'), 'utf8'), 'ignored stays\n')
    assert.equal(readFileSync(join(root, 'build/out.js'), 'utf8'), 'ignored dir stays\n')
    assert.equal(readFileSync(join(root, 'node_modules/pkg/index.js'), 'utf8'), 'default-excluded stays\n')

    // the restore is itself undoable
    const list = await cp.list()
    assert.match(list[0].label, new RegExp(`^before restore to ${id}`))
    const undo = await cp.restore(list[0].id)
    assert.deepEqual(undo.removed.sort(), ['del.txt', 'old name.txt', 'ünïcödé/日本.txt'])
    assert.equal(readFileSync(join(root, 'mod.txt'), 'utf8'), 'changed\n')
    assert.equal(readFileSync(join(root, 'added/sub/new.txt'), 'utf8'), 'brand new\n')
    assert.equal(readlinkSync(join(root, 'link')), 'mod.txt')
  })

  test('restore limited to paths (relative, absolute, directories) leaves everything else alone', async () => {
    const { root, cp } = await setup({ 'a.txt': 'a1\n', 'b.txt': 'b1\n', 'dir/c.txt': 'c1\n', 'dir/d.txt': 'd1\n' })
    const id = (await cp.snapshot('t1', 1))!
    put(root, 'a.txt', 'a2\n')
    put(root, 'b.txt', 'b2\n')
    put(root, 'dir/c.txt', 'c2\n')
    put(root, 'dir/e.txt', 'e new\n')
    put(root, 'f.txt', 'f new\n')

    const r = await cp.restore(id, ['a.txt', join(root, 'dir')])
    assert.deepEqual(r, { restored: ['a.txt', 'dir/c.txt'], removed: ['dir/e.txt'] })
    assert.equal(readFileSync(join(root, 'a.txt'), 'utf8'), 'a1\n')
    assert.equal(readFileSync(join(root, 'b.txt'), 'utf8'), 'b2\n')
    assert.equal(readFileSync(join(root, 'f.txt'), 'utf8'), 'f new\n')
    assert.deepEqual(await cp.restore(id, []), { restored: [], removed: [] })
    await assert.rejects(cp.restore(id, ['/etc/passwd']), /outside the workspace/)
  })

  test('restore rejects ids that are not checkpoints', async () => {
    const { cp } = await setup({ 'a.txt': 'a\n' })
    await cp.snapshot('t', 1)
    await assert.rejects(cp.restore('--help'), /not a checkpoint id/)
    await assert.rejects(cp.restore('HEAD'), /not a checkpoint id/)
    await assert.rejects(cp.restore('deadbeef00'), /no checkpoint with id/)
  })

  test('changesSince and diff compare a checkpoint with the live tree without moving anything', async () => {
    const { root, cp } = await setup({ 'mod.txt': 'l1\nl2\nl3\n', 'gone.txt': 'x\ny\n', 'img.bin': Buffer.from([0, 1, 2, 3, 0, 255]) })
    const id = (await cp.snapshot('t1', 1))!
    put(root, 'mod.txt', 'l1\nL2\nl3\nl4\n')
    rmSync(join(root, 'gone.txt'))
    put(root, 'new/file.txt', 'a\nb\nc\n')
    put(root, 'img.bin', Buffer.from([0, 9, 9, 9, 0, 255, 7]))

    const changes = await cp.changesSince(id)
    assert.deepEqual(changes, [
      { path: 'gone.txt', status: 'deleted', added: 0, removed: 2 },
      { path: 'img.bin', status: 'modified', added: 0, removed: 0 },
      { path: 'mod.txt', status: 'modified', added: 2, removed: 1 },
      { path: 'new/file.txt', status: 'added', added: 3, removed: 0 },
    ])
    assert.equal((await cp.list()).length, 1, 'changesSince must not create checkpoints')

    const all = await cp.diff(id)
    assert.match(all, /^diff --git a\/gone.txt b\/gone.txt/m)
    assert.match(all, /^-l2\n\+L2$/m)
    assert.match(all, /^\+\+\+ b\/new\/file.txt$/m)
    const one = await cp.diff(id, 'mod.txt')
    assert.match(one, /^--- a\/mod.txt\n\+\+\+ b\/mod.txt$/m)
    assert.doesNotMatch(one, /gone.txt/)
    assert.equal(await cp.diff(id, 'missing.txt'), '')

    // unchanged since the snapshot: the next one dedupes
    put(root, 'mod.txt', 'l1\nl2\nl3\n')
    put(root, 'gone.txt', 'x\ny\n')
    rmSync(join(root, 'new'), { recursive: true })
    put(root, 'img.bin', Buffer.from([0, 1, 2, 3, 0, 255]))
    assert.deepEqual(await cp.changesSince(id), [])
    assert.equal(await cp.snapshot('t2', 2), id)
  })

  test("the user's own git repo (HEAD, index, refs, status) is untouched", async () => {
    const root = tmp('tack-cp-userrepo-')
    const store = tmp('tack-cp-store-')
    git(root, 'init', '-q', '-b', 'main')
    put(root, 'tracked.txt', 'v1\n')
    put(root, '.gitignore', 'secret.env\n')
    put(root, 'secret.env', 'TOKEN=x\n')
    git(root, 'add', '-A')
    git(root, 'commit', '-qm', 'init')
    put(root, 'untracked.txt', 'u\n')
    const snapshotOf = () => ({
      head: git(root, 'rev-parse', 'HEAD'),
      refs: git(root, 'for-each-ref'),
      status: git(root, 'status', '--porcelain'),
      index: sha(join(root, '.git/index')),
      gitFiles: readdirSync(join(root, '.git')).sort().join(','),
    })
    const before = snapshotOf()

    const cp = new ShadowGitCheckpointer(root, join(store, 'shadow.git'))
    await cp.init()
    assert.equal(cp.available, true)
    const id = (await cp.snapshot('start', 0))!
    put(root, 'tracked.txt', 'v2\n')
    put(root, 'another.txt', 'a\n')
    await cp.snapshot('t1', 1)
    assert.deepEqual((await cp.changesSince(id)).map((c) => c.path), ['another.txt', 'tracked.txt'])
    await cp.diff(id)
    await cp.restore(id)

    assert.deepEqual(snapshotOf(), before)
    assert.equal(readFileSync(join(root, 'secret.env'), 'utf8'), 'TOKEN=x\n')
    // the shadow store never got the gitignored secret
    const objects = execFileSync('git', ['--git-dir', join(store, 'shadow.git'), 'ls-tree', '-r', '--name-only', 'refs/tack/head'], { encoding: 'utf8' })
    assert.doesNotMatch(objects, /secret\.env/)
    assert.match(objects, /tracked\.txt/)
  })

  test('nested repos and submodule checkouts are snapshotted as plain files', async () => {
    const { root, cp } = await setup({ 'top.txt': 't\n' })
    // a nested repo with commits and its own .gitignore
    put(root, 'vendor/lib/lib.txt', 'lib v1\n')
    put(root, 'vendor/lib/.gitignore', 'local.cache\n')
    put(root, 'vendor/lib/local.cache', 'nested-ignored\n')
    git(join(root, 'vendor/lib'), 'init', '-q')
    git(join(root, 'vendor/lib'), 'add', '-A')
    git(join(root, 'vendor/lib'), 'commit', '-qm', 'x')
    // an empty nested repo (git add -A would normally die on this), with a repo inside a repo
    put(root, 'scratch/notes.md', 'notes\n')
    git(join(root, 'scratch'), 'init', '-q')
    put(root, 'scratch/inner/deep.txt', 'deep\n')
    git(join(root, 'scratch/inner'), 'init', '-q')
    const nestedHead = git(join(root, 'vendor/lib'), 'rev-parse', 'HEAD')

    const id = (await cp.snapshot('t1', 1))!
    put(root, 'vendor/lib/lib.txt', 'lib v2\n')
    rmSync(join(root, 'scratch/inner/deep.txt'))
    put(root, 'scratch/new.md', 'new\n')
    assert.deepEqual(
      (await cp.changesSince(id)).map((c) => `${c.status} ${c.path}`),
      ['deleted scratch/inner/deep.txt', 'added scratch/new.md', 'modified vendor/lib/lib.txt'],
    )
    const r = await cp.restore(id)
    assert.deepEqual(r, { restored: ['scratch/inner/deep.txt', 'vendor/lib/lib.txt'], removed: ['scratch/new.md'] })
    assert.equal(readFileSync(join(root, 'vendor/lib/lib.txt'), 'utf8'), 'lib v1\n')
    assert.equal(readFileSync(join(root, 'vendor/lib/local.cache'), 'utf8'), 'nested-ignored\n')
    assert.equal(git(join(root, 'vendor/lib'), 'rev-parse', 'HEAD'), nestedHead)
    assert.ok(existsSync(join(root, 'vendor/lib/.git/HEAD')), "the nested repo's .git is left alone")
  })

  test('large files are left out of snapshots and never removed or overwritten by restore', async () => {
    const { root, cp } = await setup({ 'small.txt': 's\n', 'grows.dat': 'tiny\n' }, { maxFileBytes: 1000 })
    const id = (await cp.snapshot('t1', 1))!
    put(root, 'huge.bin', 'x'.repeat(5000))
    put(root, 'grows.dat', 'y'.repeat(5000))
    put(root, 'small.txt', 's2\n')
    const id2 = (await cp.snapshot('t2', 2))!
    const files = execFileSync('git', ['--git-dir', cp.gitDir, 'ls-tree', '-r', '--name-only', id2], { encoding: 'utf8' })
    assert.equal(files, 'small.txt\n', 'neither the new huge file nor the tracked file that grew are stored')

    const r = await cp.restore(id)
    assert.deepEqual(r, { restored: ['small.txt'], removed: [] })
    assert.equal(readFileSync(join(root, 'huge.bin'), 'utf8').length, 5000, 'unsnapshotted big file survives')
    assert.equal(readFileSync(join(root, 'grows.dat'), 'utf8').length, 5000, "a big file isn't overwritten with an old small version")

    // shrinks back under the cap: snapshotted again
    put(root, 'huge.bin', 'small now\n')
    const id3 = (await cp.snapshot('t3', 3))!
    const files3 = execFileSync('git', ['--git-dir', cp.gitDir, 'ls-tree', '-r', '--name-only', id3], { encoding: 'utf8' })
    assert.match(files3, /^huge\.bin$/m)
  })

  test('concurrent calls are serialized', async () => {
    const { root, cp } = await setup({ 'a.txt': '0\n' })
    const ids = await Promise.all([1, 2, 3, 4, 5].map((n) => cp.snapshot(`c${n}`, n)))
    assert.equal(new Set(ids).size, 1)
    put(root, 'a.txt', '1\n')
    const mixed = await Promise.all([cp.snapshot('x1', 6), cp.changesSince(ids[0]!), cp.snapshot('x2', 7), cp.list(), cp.snapshot('x3', 8), cp.snapshot('x4', 9), cp.snapshot('x5', 10)])
    const [s1, changes, s2, , s3, s4, s5] = mixed as [string, unknown[], string, unknown, string, string, string]
    assert.equal(new Set([s1, s2, s3, s4, s5]).size, 1)
    assert.notEqual(s1, ids[0])
    assert.equal(changes.length, 1)
    const list = await cp.list()
    assert.equal(list.length, 2)
    assert.equal(list[0].label, 'x1')
  })

  test('a few thousand files: repeat snapshots stay fast', async () => {
    const files: Record<string, string> = {}
    for (let i = 0; i < 3000; i++) files[`src/m${i % 30}/f${i}.ts`] = `export const v${i} = ${i}\n`
    const { root, cp } = await setup(files)
    let t = performance.now()
    await cp.snapshot('first', 0)
    const first = performance.now() - t
    put(root, 'src/m1/f1.ts', 'export const v1 = "changed"\n')
    t = performance.now()
    await cp.snapshot('second', 1)
    const second = performance.now() - t
    t = performance.now()
    await cp.snapshot('third (unchanged)', 2)
    const third = performance.now() - t
    console.log(`    3000 files: first snapshot ${first.toFixed(0)}ms, one-file change ${second.toFixed(0)}ms, unchanged ${third.toFixed(0)}ms`)
    assert.ok(second < 1000, `second snapshot took ${second}ms`)
    assert.ok(third < 1000, `third snapshot took ${third}ms`)
  })

  test('file <-> directory swaps and case-only renames round trip', async () => {
    const { root, cp } = await setup({ 'x': 'was a file\n', 'y/inner.txt': 'was a dir\n', 'Readme.md': 'readme\n' })
    const before = tree(root)
    const id = (await cp.snapshot('t1', 1))!
    rmSync(join(root, 'x'))
    put(root, 'x/now.txt', 'now a dir\n')
    rmSync(join(root, 'y'), { recursive: true })
    put(root, 'y', 'now a file\n')
    renameSync(join(root, 'Readme.md'), join(root, 'tmp-name'))
    renameSync(join(root, 'tmp-name'), join(root, 'README.md'))
    await cp.restore(id)
    assert.deepEqual(tree(root, ['Readme.md', 'README.md']), { x: before.x, 'y/inner.txt': before['y/inner.txt'] })
    // case-only renames: on a case-insensitive disk git (core.ignorecase) keeps the old index entry,
    // so the content comes back but the new spelling may stay. never two copies, never a lost file
    assert.equal(readdirSync(root).filter((n) => n.toLowerCase() === 'readme.md').length, 1)
    assert.equal(readFileSync(join(root, 'Readme.md'), 'utf8'), 'readme\n')
  })

  test('inherited GIT_* variables (tack started from a git hook) are ignored', async () => {
    const { root, cp } = await setup({ 'a.txt': 'a\n' })
    const saved = { dir: process.env.GIT_DIR, index: process.env.GIT_INDEX_FILE }
    process.env.GIT_DIR = join(root, 'nope.git')
    process.env.GIT_INDEX_FILE = join(root, 'nope-index')
    try {
      const id = (await cp.snapshot('t1', 1))!
      put(root, 'a.txt', 'b\n')
      assert.equal((await cp.changesSince(id)).length, 1)
      await cp.restore(id)
      assert.equal(readFileSync(join(root, 'a.txt'), 'utf8'), 'a\n')
      assert.equal(existsSync(join(root, 'nope.git')) || existsSync(join(root, 'nope-index')), false)
    } finally {
      if (saved.dir === undefined) delete process.env.GIT_DIR
      else process.env.GIT_DIR = saved.dir
      if (saved.index === undefined) delete process.env.GIT_INDEX_FILE
      else process.env.GIT_INDEX_FILE = saved.index
    }
  })

  test('workspaces without files and with the store inside the workspace', async () => {
    const root = tmp('tack-cp-inside-')
    const cp = new ShadowGitCheckpointer(root, join(root, '.tack', 'shadow.git'))
    await cp.init()
    assert.equal(cp.available, true)
    const empty = (await cp.snapshot('empty', 0))!
    put(root, 'a.txt', 'a\n')
    await cp.snapshot('one file', 1)
    assert.deepEqual((await cp.changesSince(empty)).map((c) => c.path), ['a.txt'])
    const r = await cp.restore(empty)
    assert.deepEqual(r, { restored: [], removed: ['a.txt'] })
    assert.ok(existsSync(join(root, '.tack/shadow.git/HEAD')), 'the store never snapshots or removes itself')
  })

  describe('unavailable', () => {
    async function assertDegrades(cp: ShadowGitCheckpointer) {
      assert.equal(cp.available, false)
      assert.equal(await cp.snapshot('x', 1), null)
      assert.deepEqual(await cp.list(), [])
      assert.deepEqual(await cp.changesSince('abcdef1234'), [])
      assert.equal(await cp.diff('abcdef1234'), '')
      assert.deepEqual(await cp.restore('abcdef1234'), { restored: [], removed: [] })
    }

    test('home directory and / are refused before touching anything', async () => {
      const store = tmp('tack-cp-store-')
      const home = new ShadowGitCheckpointer(homedir(), join(store, 'home.git'))
      await home.init()
      assert.match(home.unavailableReason!, /home directory/)
      await assertDegrades(home)
      const slash = new ShadowGitCheckpointer('/', join(store, 'slash.git'))
      await slash.init()
      assert.match(slash.unavailableReason!, /filesystem root/)
      assert.equal(existsSync(join(store, 'home.git')), false)
      assert.equal(existsSync(join(store, 'slash.git')), false)
    })

    test('too many non-ignored files', async () => {
      const root = tmp('tack-cp-many-')
      const store = tmp('tack-cp-store-')
      for (let i = 0; i < 30; i++) put(root, `f${i}.txt`, `${i}`)
      const cp = new ShadowGitCheckpointer(root, join(store, 's.git'), { maxFiles: 20 })
      await cp.init()
      assert.match(cp.unavailableReason!, /more than 20 files/)
      await assertDegrades(cp)
    })

    test('ignored files do not count toward the cap; nested repo files do', async () => {
      const root = tmp('tack-cp-cap-')
      const store = tmp('tack-cp-store-')
      for (let i = 0; i < 30; i++) put(root, `node_modules/p/f${i}.js`, `${i}`)
      for (let i = 0; i < 30; i++) put(root, `dist/f${i}.js`, `${i}`)
      put(root, '.gitignore', 'dist/\n')
      put(root, 'src/a.ts', 'a')
      const ok = new ShadowGitCheckpointer(root, join(store, 'ok.git'), { maxFiles: 20 })
      await ok.init()
      assert.equal(ok.available, true, ok.unavailableReason ?? '')

      for (let i = 0; i < 30; i++) put(root, `repo/f${i}.txt`, `${i}`)
      git(join(root, 'repo'), 'init', '-q')
      const tooMany = new ShadowGitCheckpointer(root, join(store, 'many.git'), { maxFiles: 20 })
      await tooMany.init()
      assert.equal(tooMany.available, false)
    })

    test('git missing', async () => {
      const root = tmp('tack-cp-nogit-')
      const cp = new ShadowGitCheckpointer(root, join(tmp('tack-cp-store-'), 's.git'), { git: join(root, 'no-such-git') })
      await cp.init()
      assert.match(cp.unavailableReason!, /git isn't installed/)
      await assertDegrades(cp)
    })

    test("a store that belongs to another workspace isn't reused", async () => {
      const store = tmp('tack-cp-store-')
      const a = new ShadowGitCheckpointer(tmp('tack-cp-a-'), join(store, 's.git'))
      await a.init()
      assert.equal(a.available, true)
      const b = new ShadowGitCheckpointer(tmp('tack-cp-b-'), join(store, 's.git'))
      await b.init()
      assert.match(b.unavailableReason!, /belongs to another workspace/)
    })
  })
})
