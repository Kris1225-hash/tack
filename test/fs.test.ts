import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, describe, test } from 'node:test'
import { DEFAULTS } from '../src/config.ts'
import { FileLedgerImpl, fsTools } from '../src/tools/fs.ts'
import type { FsToolOptions } from '../src/tools/fs.ts'
import { globToRegExp } from '../src/tools/fs-walk.ts'
import { unifiedDiff } from '../src/tools/fs-diff.ts'
import type { Checkpointer, ToolContext, ToolResult, ToolSpec, UIBridge } from '../src/types.ts'

const temps: string[] = []
after(() => {
  for (const d of temps) rmSync(d, { recursive: true, force: true })
})

function mkRoot(): string {
  const d = realpathSync(mkdtempSync(join(tmpdir(), 'tack-fs-')))
  temps.push(d)
  return d
}

const noCheckpoints: Checkpointer = {
  available: false,
  snapshot: async () => null,
  list: async () => [],
  restore: async () => ({ restored: [], removed: [] }),
  changesSince: async () => [],
  diff: async () => '',
}
const ui: UIBridge = { interactive: false, approve: async () => ({ kind: 'allow' }), ask: async () => null }

function setup(opts: FsToolOptions = {}, root = mkRoot()) {
  const ledger = new FileLedgerImpl(root)
  const ctx: ToolContext = {
    root,
    cwd: root,
    signal: new AbortController().signal,
    toolUseId: 'toolu_test0001',
    agentId: 'main',
    sessionId: 's',
    scratchDir: join(root, '.scratch'),
    files: ledger,
    checkpoints: noCheckpoints,
    ui,
    plan: { get: () => [], set() {} },
    remind() {},
    emit() {},
    config: { ...DEFAULTS, dataDir: join(root, '.data') },
  }
  const tools = Object.fromEntries(fsTools(opts).map((t) => [t.name, t])) as Record<'read' | 'glob' | 'grep' | 'edit' | 'write', ToolSpec>
  const call = async (name: keyof typeof tools, input: unknown): Promise<ToolResult> => tools[name].run(input, ctx)
  const put = (rel: string, content: string | Buffer) => {
    const p = join(root, rel)
    mkdirSync(join(p, '..'), { recursive: true })
    writeFileSync(p, content)
    return p
  }
  const get = (rel: string) => readFileSync(join(root, rel), 'utf8')
  return { root, ctx, ledger, tools, call, put, get }
}

function text(r: ToolResult): string {
  if (typeof r.content === 'string') return r.content
  return r.content.map((b) => (b.type === 'text' ? b.text : `<${b.type}>`)).join('\n')
}

const lines = (n: number, f = (i: number) => `line ${i}`) => Array.from({ length: n }, (_, i) => f(i + 1)).join('\n') + '\n'

const NO_HELPERS: FsToolOptions = { rg: false, fd: false, git: false, imageTools: false }
const BACKENDS: Array<[string, FsToolOptions]> = [
  ['rg', {}],
  ['fd', { rg: false }],
  ['node', NO_HELPERS],
]

// ---------------------------------------------------------------- tool list

test('fsTools returns read, glob, grep, edit, write in order; edit/write keep server-side json validation', () => {
  const t = fsTools()
  assert.deepEqual(
    t.map((x) => x.name),
    ['read', 'glob', 'grep', 'edit', 'write'],
  )
  // eager input streaming turns off the api's validation of tool json; big code bodies are where
  // malformed json shows up (seen live: {"old_string">…), so edit/write don't use it
  assert.equal(t[3].eagerInput, false)
  assert.equal(t[4].eagerInput, false)
  for (const spec of t) {
    assert.equal(spec.input_schema.additionalProperties, false)
    assert.ok(spec.description.length > 80 && !/IMPORTANT|MUST/.test(spec.description))
  }
})

test('summaries', () => {
  const { tools } = setup()
  assert.equal(tools.read.summarize!({ path: 'src/agent.ts', offset: 120, limit: 121 }), 'read src/agent.ts:120-240')
  assert.equal(tools.read.summarize!({ path: 'a.ts' }), 'read a.ts')
  assert.equal(tools.grep.summarize!({ pattern: 'foo', path: 'src/' }), 'grep "foo" in src/')
  assert.equal(tools.edit.summarize!({ path: 'src/a.ts', edits: [{}, {}, {}] }), 'edit src/a.ts (3 changes)')
  assert.equal(tools.write.summarize!({ path: 'notes.md', content: '' }), 'write notes.md')
  assert.equal(tools.glob.summarize!({ pattern: '**/*.ts' }), 'glob **/*.ts')
})

test('classify: reads are read; writes are local inside the workspace, process outside', async () => {
  const { tools, ctx, root } = setup()
  assert.deepEqual(await tools.read.classify({ path: '/etc/hosts' }, ctx), { effect: 'read' })
  assert.deepEqual(await tools.grep.classify({ pattern: 'x' }, ctx), { effect: 'read' })
  const local = await tools.edit.classify({ path: 'src/a.ts', edits: [] }, ctx)
  assert.deepEqual(local, { effect: 'local', paths: [join(root, 'src/a.ts')] })
  const outside = mkRoot()
  const out = await tools.write.classify({ path: join(outside, 'x.txt'), content: '' }, ctx)
  assert.equal(out.effect, 'process')
  assert.match(out.reason!, /outside the workspace \(not covered by undo\)/)
  assert.deepEqual(out.paths, [join(outside, 'x.txt')])
})

// ---------------------------------------------------------------- ledger

describe('FileLedgerImpl', () => {
  test('never_read, current, changed, deleted, touched-but-same', async () => {
    const { root, ledger, put } = setup()
    const p = put('a.txt', 'hello\n')
    assert.equal((await ledger.check(p))?.kind, 'never_read')
    ledger.noteRead(p, readFileSync(p))
    assert.equal(await ledger.check(p), null)
    // same bytes, new mtime: still current
    utimesSync(p, new Date(), new Date(Date.now() + 5000))
    assert.equal(await ledger.check(p), null)
    writeFileSync(p, 'hello world\n')
    const changed = await ledger.check(p)
    assert.equal(changed?.kind, 'changed')
    assert.match(changed!.message, /a\.txt changed on disk since you last read it/)
    // same size, different content
    ledger.noteRead(p, readFileSync(p))
    writeFileSync(p, 'HELLO world\n')
    assert.equal((await ledger.check(p))?.kind, 'changed')
    rmSync(p)
    assert.equal((await ledger.check(p))?.kind, 'deleted')
    ledger.noteDelete(p)
    assert.equal((await ledger.check(p))?.kind, 'never_read')
    assert.ok(root)
  })

  test('externallyChanged reports each distinct change once', async () => {
    const { ledger, put } = setup()
    const a = put('a.txt', 'a\n')
    const b = put('b.txt', 'b\n')
    ledger.noteRead(a, readFileSync(a))
    ledger.noteWrite(b, readFileSync(b))
    assert.deepEqual(await ledger.externallyChanged(), [])
    writeFileSync(a, 'a changed\n')
    assert.deepEqual(await ledger.externallyChanged(), ['a.txt'])
    assert.deepEqual(await ledger.externallyChanged(), [])
    writeFileSync(a, 'a changed again\n')
    assert.deepEqual(await ledger.externallyChanged(), ['a.txt'])
    // re-reading clears it
    ledger.noteRead(a, readFileSync(a))
    assert.deepEqual(await ledger.externallyChanged(), [])
    rmSync(b)
    assert.deepEqual(await ledger.externallyChanged(), ['b.txt (deleted)'])
    assert.deepEqual(await ledger.externallyChanged(), [])
  })

  test('partial reads count as seen but are remembered as partial', async () => {
    const { ledger, put } = setup()
    const p = put('a.txt', 'x\ny\n')
    ledger.noteRead(p, readFileSync(p), { partial: true })
    assert.equal(await ledger.check(p), null)
    assert.equal(ledger.wasPartial(p), true)
    ledger.noteRead(p, readFileSync(p))
    assert.equal(ledger.wasPartial(p), false)
    // a later partial look at the same content keeps it full
    ledger.noteRead(p, readFileSync(p), { partial: true })
    assert.equal(ledger.wasPartial(p), false)
  })
})

// ---------------------------------------------------------------- read

describe('read', () => {
  test('small file: header and cat -n lines', async () => {
    const { call, put, ledger, root } = setup()
    put('src/a.ts', 'one\ntwo\nthree\n')
    const r = await call('read', { path: 'src/a.ts' })
    assert.equal(r.isError, undefined)
    assert.equal(text(r), 'src/a.ts  (lines 1-3 of 3)\n     1\tone\n     2\ttwo\n     3\tthree')
    assert.equal(await ledger.check(join(root, 'src/a.ts')), null)
    assert.equal(ledger.wasPartial(join(root, 'src/a.ts')), false)
  })

  test('offset/limit range with continuation footer, recorded as partial', async () => {
    const { call, put, ledger, root } = setup()
    put('a.txt', lines(10))
    const r = text(await call('read', { path: 'a.txt', offset: 2, limit: 2 }))
    assert.equal(r, 'a.txt  (lines 2-3 of 10)\n     2\tline 2\n     3\tline 3\n[showing lines 2-3 of 10 · continue: offset=4]')
    assert.equal(ledger.wasPartial(join(root, 'a.txt')), true)
  })

  test('default limit is 2000 lines', async () => {
    const { call, put } = setup()
    put('big.txt', lines(2500))
    const r = text(await call('read', { path: 'big.txt' }))
    assert.match(r, /^big\.txt {2}\(lines 1-2000 of 2500\)/)
    assert.match(r, /\[showing lines 1-2000 of 2500 · continue: offset=2001\]$/)
    assert.match(r, /\n {2}2000\tline 2000\n/)
  })

  test('60 KB output budget stops early and says so', async () => {
    const { call, put } = setup()
    put('wide.txt', lines(1000, (i) => `${i} ${'x'.repeat(120)}`))
    const r = text(await call('read', { path: 'wide.txt' }))
    const m = /\[showing lines 1-(\d+) of 1000 \(60 KB output cap\) · continue: offset=(\d+)\]/.exec(r)
    assert.ok(m, r.slice(-200))
    assert.equal(Number(m[2]), Number(m[1]) + 1)
    assert.ok(r.length < 62_000)
  })

  test('long lines are clipped with a marker', async () => {
    const { call, put, ledger, root } = setup()
    put('min.js', 'a'.repeat(2500) + '\nshort\n')
    const r = text(await call('read', { path: 'min.js' }))
    assert.match(r, /\ta{2000}…\[\+500 chars\]\n/)
    assert.match(r, /clipped/)
    assert.equal(ledger.wasPartial(join(root, 'min.js')), true)
  })

  test('offset past the end is an error with a usable range', async () => {
    const { call, put } = setup()
    put('a.txt', lines(5))
    const r = await call('read', { path: 'a.txt', offset: 9 })
    assert.equal(r.isError, true)
    assert.equal(text(r), 'Error: offset 9 is past the end of a.txt (5 lines).\nNext: use an offset from 1 to 5.')
  })

  test('empty file', async () => {
    const { call, put } = setup()
    put('empty.ts', '')
    assert.equal(text(await call('read', { path: 'empty.ts' })), 'empty.ts  (empty file, 0 bytes)')
  })

  test('binary file is refused with its kind and size', async () => {
    const { call, put } = setup()
    put('app.bin', Buffer.from([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1, 0, 0, 0, 0, 0, 0, 0]))
    const r = await call('read', { path: 'app.bin' })
    assert.equal(r.isError, true)
    assert.match(text(r), /^Error: app\.bin is a binary file \(ELF executable, 14 B\)\.\nNext: inspect it with bash/)
  })

  test('missing file suggests a close path', async () => {
    const { call, put } = setup()
    put('src/config/load.ts', 'x\n')
    const r = await call('read', { path: 'src/confg/load.ts' })
    assert.equal(r.isError, true)
    assert.match(text(r), /Error: src\/confg\/load\.ts does not exist\.\nDid you mean: src\/config\/load\.ts\nNext:/)
  })

  test('CRLF files show clean lines and say so', async () => {
    const { call, put } = setup()
    put('win.txt', 'a\r\nb\r\n')
    const r = text(await call('read', { path: 'win.txt' }))
    assert.equal(r, 'win.txt  (lines 1-2 of 2 · CRLF line endings)\n     1\ta\n     2\tb')
  })

  test('directory: two levels, noise dirs collapsed, .git hidden', async () => {
    const { call, put, root } = setup({ git: false })
    put('src/a.ts', 'x'.repeat(5000))
    put('src/deep/b.ts', 'b')
    put('src/deep/deeper/c.ts', 'c')
    put('README.md', 'hi')
    put('node_modules/x/index.js', '1')
    put('node_modules/y/index.js', '1')
    mkdirSync(join(root, '.git'))
    const r = text(await call('read', { path: '.' }))
    const expected = [
      './  (2 levels · 6 entries)',
      '     -\tnode_modules/  (2 entries, not expanded)',
      '     -\tsrc/',
      '     -\tsrc/deep/',
      '  4.9K\tsrc/a.ts',
      '     2\tREADME.md',
    ]
    // README sorts with files after dirs; check structure rather than exact order of everything
    for (const l of expected.slice(1)) assert.ok(r.includes(l), `missing ${JSON.stringify(l)} in\n${r}`)
    assert.ok(!r.includes('.git'))
    assert.ok(!r.includes('deeper'))
    assert.match(r, /^\.\/ {2}\(2 levels · /)
  })

  test('directory listing hides .gitignored entries inside a git repo', async () => {
    const { call, put, root } = setup()
    execFileSync('git', ['init', '-q', root])
    put('.gitignore', 'dist/\n*.log\n')
    put('dist/bundle.js', 'x')
    put('debug.log', 'x')
    put('src/a.ts', 'x')
    const r = text(await call('read', { path: '.' }))
    assert.ok(!r.includes('dist'), r)
    assert.ok(!r.includes('debug.log'), r)
    assert.match(r, /src\/a\.ts/)
    assert.match(r, /2 \.gitignored hidden/)
  })

  test('outside git, the directory listing still honours .gitignore files', async () => {
    const { call, put } = setup(NO_HELPERS)
    put('.gitignore', 'dist/\n')
    put('pkg/.gitignore', '*.tmp\n')
    put('dist/a.js', 'x')
    put('pkg/keep.ts', 'x')
    put('pkg/junk.tmp', 'x')
    const r = text(await call('read', { path: '.' }))
    assert.ok(!r.includes('dist') && !r.includes('junk.tmp'), r)
    assert.match(r, /pkg\/keep\.ts/)
    assert.match(r, /2 \.gitignored hidden/)
  })

  test('invalid UTF-8 is shown lossily with a note; edit refuses it', async () => {
    const { call, put } = setup()
    put('latin1.txt', Buffer.from('caf\xe9 ol\xe9\n', 'latin1'))
    const r = text(await call('read', { path: 'latin1.txt' }))
    assert.match(r, /^latin1\.txt {2}\(lines 1-1 of 1 · not valid UTF-8; bad bytes shown as �\)\n {5}1\tcaf� ol�$/)
    const e = await call('edit', { path: 'latin1.txt', edits: [{ old_string: 'caf', new_string: 'kaf' }] })
    assert.equal(e.isError, true)
    assert.match(text(e), /isn't valid UTF-8/)
  })

  test('huge files are streamed: window shown, total counted, not recorded in the ledger', async () => {
    const { call, put, ledger, root } = setup()
    const row = 'x'.repeat(99) + '\n'
    put('huge.log', row.repeat(340_000) + 'the end\n') // ~34 MB
    const r = text(await call('read', { path: 'huge.log', offset: 340_000, limit: 5 }))
    assert.match(r, /^huge\.log {2}\(lines 340000-340001 of 340001 · large file, 32 MB\)\n/)
    assert.match(r, /\n340001\tthe end\n/)
    assert.equal(ledger.wasPartial(join(root, 'huge.log')), undefined)
    const first = text(await call('read', { path: 'huge.log', limit: 2 }))
    assert.match(first, /\[showing lines 1-2 of 340001 · continue: offset=3\]/)
    // no trailing newline: the last partial line still counts
    put('huge2.log', row.repeat(340_000) + 'tail')
    assert.match(text(await call('read', { path: 'huge2.log', offset: 340_001 })), /^huge2\.log {2}\(lines 340001-340001 of 340001 · large file, 32 MB\)\n340001\ttail\n/)
  })

  test('UTF-16 files read as text and keep their encoding through edit', async () => {
    const { call, put, root } = setup()
    put('u16.txt', Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('hello\nworld\n', 'utf16le')]))
    assert.equal(text(await call('read', { path: 'u16.txt' })), 'u16.txt  (lines 1-2 of 2 · UTF-16LE)\n     1\thello\n     2\tworld')
    const e = await call('edit', { path: 'u16.txt', edits: [{ old_string: 'world', new_string: 'there' }] })
    assert.equal(e.isError, undefined, text(e))
    const bytes = readFileSync(join(root, 'u16.txt'))
    assert.deepEqual([...bytes.subarray(0, 2)], [0xff, 0xfe])
    assert.equal(bytes.subarray(2).toString('utf16le'), 'hello\nthere\n')
  })

  test('png becomes an image block; oversized images are refused without helpers', async () => {
    const { call, put } = setup(NO_HELPERS)
    // 1x1 transparent png
    const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=', 'base64')
    put('img/dot.png', png)
    const r = await call('read', { path: 'img/dot.png' })
    assert.ok(Array.isArray(r.content))
    const [head, img] = r.content as any[]
    assert.equal(head.type, 'text')
    assert.match(head.text, /^img\/dot\.png · 1×1 PNG · \d+ B$/)
    assert.equal(img.type, 'image')
    assert.equal(img.source.media_type, 'image/png')
    assert.equal(img.source.data, png.toString('base64'))
    // a png header claiming 9000×9000
    const huge = Buffer.from(png)
    huge.writeUInt32BE(9000, 16)
    huge.writeUInt32BE(9000, 20)
    put('img/huge.png', huge)
    const big = await call('read', { path: 'img/huge.png' })
    assert.equal(big.isError, true)
    assert.match(text(big), /^Error: img\/huge\.png is too large to view .*9000×9000.*\nNext: make a smaller copy/)
  })

  test('pdf becomes a document block', async () => {
    const { call, put } = setup()
    put('doc.pdf', '%PDF-1.4\n1 0 obj << /Type /Pages /Kids [2 0 R] >>\n2 0 obj << /Type /Page >>\n%%EOF\n')
    const r = await call('read', { path: 'doc.pdf' })
    const [head, doc] = r.content as any[]
    assert.match(head.text, /^doc\.pdf · PDF · 1 page · /)
    assert.equal(doc.type, 'document')
    assert.equal(doc.source.media_type, 'application/pdf')
  })

  test('notebooks render cells and text outputs, skip binary outputs', async () => {
    const { call, put } = setup()
    const nb = {
      metadata: { language_info: { name: 'python' } },
      cells: [
        { cell_type: 'markdown', source: ['# Title\n', 'text'] },
        {
          cell_type: 'code',
          source: 'print(1)\nx',
          outputs: [
            { output_type: 'stream', text: ['1\n'] },
            { output_type: 'display_data', data: { 'image/png': 'AAAA', 'text/plain': ['<Figure>'] } },
            { output_type: 'error', ename: 'NameError', evalue: 'x', traceback: ['\x1b[31mTraceback\x1b[0m'] },
          ],
        },
      ],
    }
    put('n.ipynb', JSON.stringify(nb))
    const r = text(await call('read', { path: 'n.ipynb' }))
    assert.match(r, /^n\.ipynb {2}\(jupyter notebook · 2 cells · python\)/)
    assert.match(r, /── cell 1 \[markdown\] ──\n {5}1\t# Title\n {5}2\ttext/)
    assert.match(r, /── cell 2 \[code\] ──\n {5}1\tprint\(1\)\n {5}2\tx\n── output ──\n1\n── output ──\n<Figure>\n\[image\/png output not shown\]/)
    assert.match(r, /NameError: x\nTraceback/)
    assert.ok(!r.includes('\x1b'))
    const page = text(await call('read', { path: 'n.ipynb', offset: 2, limit: 1 }))
    assert.ok(!page.includes('cell 1 '))
  })
})

// ---------------------------------------------------------------- glob

describe('glob', () => {
  function tree(put: (rel: string, c: string) => string) {
    put('src/a.ts', 'a')
    put('src/b.test.ts', 'b')
    put('src/sub/c.ts', 'c')
    put('src/sub/d.js', 'd')
    put('top.ts', 't')
    put('.github/workflows/ci.yml', 'y')
    put('.gitignore', 'build/\n')
    put('build/out.ts', 'o')
    put('node_modules/pkg/index.ts', 'n')
  }

  for (const [name, opts] of BACKENDS) {
    test(`semantics are the same with ${name}`, async () => {
      const { call, put } = setup(opts)
      tree(put)
      const files = async (input: object) => {
        const r = await call('glob', input)
        return text(r).split('\n').slice(1).filter((l) => !l.startsWith('[')).sort()
      }
      assert.deepEqual(await files({ pattern: '*.ts' }), ['src/a.ts', 'src/b.test.ts', 'src/sub/c.ts', 'top.ts'])
      assert.deepEqual(await files({ pattern: 'src/*.ts' }), ['src/a.ts', 'src/b.test.ts'])
      assert.deepEqual(await files({ pattern: 'src/**/*.ts' }), ['src/a.ts', 'src/b.test.ts', 'src/sub/c.ts'])
      assert.deepEqual(await files({ pattern: '**/*.{js,yml}' }), ['.github/workflows/ci.yml', 'src/sub/d.js'])
      assert.deepEqual(await files({ pattern: '*.ts', path: 'src/sub' }), ['src/sub/c.ts'])
      const withIgnored = await files({ pattern: '**/out.ts', include_ignored: true })
      assert.deepEqual(withIgnored, ['build/out.ts'])
    })
  }

  test('newest first, capped at 200 with an offset footer', async () => {
    const { call, put, root } = setup()
    for (let i = 0; i < 250; i++) {
      const p = put(`many/f${String(i).padStart(3, '0')}.txt`, 'x')
      const t = new Date(1_700_000_000_000 + i * 1000)
      utimesSync(p, t, t)
    }
    const r = text(await call('glob', { pattern: 'many/*.txt' }))
    const ls = r.split('\n')
    assert.equal(ls[0], '250 files match many/*.txt  (newest first; showing 1-200)')
    assert.equal(ls[1], 'many/f249.txt')
    assert.equal(ls[200], 'many/f050.txt')
    assert.equal(ls[201], '[+50 more · continue: offset=200 · or narrow the pattern / pass path]')
    const next = text(await call('glob', { pattern: 'many/*.txt', offset: 200 })).split('\n')
    assert.equal(next[0], '250 files match many/*.txt  (newest first; showing 201-250)')
    assert.equal(next.length, 51)
    assert.ok(root)
  })

  test('no match is a normal result with a hint', async () => {
    const { call, put } = setup()
    put('src/a.ts', 'a')
    const r = await call('glob', { pattern: 'src/*.spec.ts' })
    assert.equal(r.isError, undefined)
    assert.match(text(r), /^No files match src\/\*\.spec\.ts \(searched \.\/, \.gitignored paths skipped\)\.\nNext: try \*\*\/\*\.spec\.ts/)
  })

  test('an absolute pattern is split into path + pattern', async () => {
    const { call, put, root } = setup()
    put('src/a.ts', 'a')
    put('src/sub/b.ts', 'b')
    const r = text(await call('glob', { pattern: join(root, 'src', '*.ts') }))
    assert.equal(r, '1 file matches /*.ts in src/  (newest first)\nsrc/a.ts')
  })

  test('missing path is an error', async () => {
    const { call } = setup()
    const r = await call('glob', { pattern: '*.ts', path: 'nope' })
    assert.equal(r.isError, true)
    assert.match(text(r), /^Error: nope does not exist/)
  })

  test('globToRegExp', () => {
    assert.ok(globToRegExp('*.ts').test('a/b/c.ts'))
    assert.ok(!globToRegExp('src/*.ts').test('src/a/b.ts'))
    assert.ok(globToRegExp('src/**/b.ts').test('src/b.ts'))
    assert.ok(globToRegExp('src/**/b.ts').test('src/x/y/b.ts'))
    assert.ok(globToRegExp('file[0-9].{md,txt}').test('docs/file3.txt'))
    assert.ok(!globToRegExp('file[!0-9].md').test('file3.md'))
    assert.ok(globToRegExp('a?c').test('abc'))
  })
})

// ---------------------------------------------------------------- grep

describe('grep', () => {
  function corpus(put: (rel: string, c: string | Buffer) => string) {
    put('src/config/load.ts', 'import fs from "fs"\nexport function parseConfig(raw: string) {\n  return JSON.parse(raw)\n}\nconst x = parseConfig(fs.readFileSync("a", "utf8"))\n')
    put('src/cli/main.ts', 'const cfg = parseConfig(args.config)\n// PARSECONFIG shouting\n')
    put('README.md', 'call parseConfig( to parse\n')
    put('bin/blob.dat', Buffer.from([0, 1, 2, 0x70, 0x61, 0x72, 0x73, 0x65, 0x43, 0x6f, 0x6e, 0x66, 0x69, 0x67, 0]))
    put('.gitignore', 'ignored/\n')
    put('ignored/x.ts', 'parseConfig()\n')
  }

  test('content output is identical with ripgrep and the node fallback', async () => {
    const outputs: string[][] = []
    for (const [, opts] of [BACKENDS[0], BACKENDS[2]]) {
      const { call, put } = setup(opts)
      corpus(put)
      const one: string[] = []
      for (const input of [
        { pattern: 'parseConfig\\(' },
        { pattern: 'parseconfig', case_insensitive: true, glob: '*.ts' },
        { pattern: 'parseConfig', context: 1, path: 'src/config' },
        { pattern: 'parseConfig', type: 'md' },
        { pattern: 'parseConfig', output_mode: 'count' },
      ]) {
        const r = await call('grep', input)
        assert.equal(r.isError, undefined, text(r))
        one.push(text(r))
      }
      outputs.push(one)
    }
    assert.deepEqual(outputs[0], outputs[1])
    const [plain, ci, withCtx, md, count] = outputs[0]
    assert.equal(plain, '4 matches in 3 files for /parseConfig\\(/\nREADME.md\n  1: call parseConfig( to parse\nsrc/cli/main.ts\n  1: const cfg = parseConfig(args.config)\nsrc/config/load.ts\n  2: export function parseConfig(raw: string) {\n  5: const x = parseConfig(fs.readFileSync("a", "utf8"))')
    assert.match(ci, /^4 matches in 2 files for \/parseconfig\/ \(glob \*\.ts, case-insensitive\)/)
    assert.match(ci, /  2: \/\/ PARSECONFIG shouting/)
    assert.equal(withCtx, '2 matches in 1 file for /parseConfig/ in src/config/\nsrc/config/load.ts\n  1- import fs from "fs"\n  2: export function parseConfig(raw: string) {\n  3-   return JSON.parse(raw)\n  4- }\n  5: const x = parseConfig(fs.readFileSync("a", "utf8"))')
    assert.match(md, /^1 match in 1 file for \/parseConfig\/ \(type md\)\nREADME\.md\n/)
    assert.match(count, /^4 matches in 3 files for \/parseConfig\/ {2}\(per file, most first\)\n {6}2  src\/config\/load\.ts\n/)
  })

  test('context groups are separated with --', async () => {
    for (const [, opts] of [BACKENDS[0], BACKENDS[2]]) {
      const { call, put } = setup(opts)
      put('a.txt', 'hit\nb\nc\nd\ne\nhit\n')
      assert.equal(text(await call('grep', { pattern: 'hit', context: 1 })), '2 matches in 1 file for /hit/\na.txt\n  1: hit\n  2- b\n  --\n  5- e\n  6: hit')
    }
  })

  test('files mode lists newest first', async () => {
    const { call, put } = setup()
    const a = put('a.txt', 'needle\n')
    const b = put('b.txt', 'needle\n')
    utimesSync(a, new Date(1_700_000_000_000), new Date(1_700_000_000_000))
    utimesSync(b, new Date(1_700_000_100_000), new Date(1_700_000_100_000))
    assert.equal(text(await call('grep', { pattern: 'needle', output_mode: 'files' })), '2 files match /needle/  (newest first)\nb.txt\na.txt')
  })

  test('overflow: per-directory summary, first 20, continue offset', async () => {
    for (const [, opts] of [BACKENDS[0], BACKENDS[2]]) {
      const { call, put } = setup(opts)
      put('legacy/a.ts', lines(120, () => '// TODO later'))
      put('api/b.ts', lines(30, () => '// TODO api'))
      const r = text(await call('grep', { pattern: 'TODO' }))
      const ls = r.split('\n')
      assert.equal(ls[0], '150 matches in 2 files for /TODO/ - too many to show; summary:')
      assert.equal(ls[1], '  legacy/  120 matches in 1 file')
      assert.equal(ls[2], '  api/      30 matches in 1 file')
      assert.equal(ls[3], 'First 20 matches:')
      assert.equal(ls[4], 'api/b.ts')
      assert.equal(ls.filter((l) => /^ {2}\d+: /.test(l)).length, 20)
      assert.equal(ls[ls.length - 1], '[continue: offset=20 · or narrow with path / glob / type / a more specific pattern]')
      const page = text(await call('grep', { pattern: 'TODO', offset: 140 }))
      assert.match(page, /^150 matches in 2 files for \/TODO\/ {2}\(showing 141-150\)\nlegacy\/a\.ts\n {2}111: /)
      const head = text(await call('grep', { pattern: 'TODO', head_limit: 5 }))
      assert.match(head, /\(showing 1-5\)/)
      assert.match(head, /\[\+145 more matches · continue: offset=5\]$/)
    }
  })

  test('no matches is data, not an error; ignored and binary files are skipped', async () => {
    for (const [, opts] of [BACKENDS[0], BACKENDS[2]]) {
      const { call, put } = setup(opts)
      corpus(put)
      const r = await call('grep', { pattern: 'parseConfg' })
      assert.equal(r.isError, undefined)
      assert.match(text(r), /^No matches for \/parseConfg\/ \(\d+ files searched; \.gitignored and binary files skipped\)\.\nNext: check the spelling, or try case_insensitive: true/)
      const all = text(await call('grep', { pattern: 'parseConfig', output_mode: 'files' }))
      assert.ok(!all.includes('blob.dat') && !all.includes('ignored/'), all)
      const withIgnored = text(await call('grep', { pattern: 'parseConfig', output_mode: 'files', include_ignored: true }))
      assert.ok(withIgnored.includes('ignored/x.ts'), withIgnored)
    }
  })

  test('invalid regex is an error with a fix', async () => {
    for (const [, opts] of [BACKENDS[0], BACKENDS[2]]) {
      const { call, put } = setup(opts)
      put('a.txt', 'x\n')
      const r = await call('grep', { pattern: 'parseConfig(' })
      assert.equal(r.isError, true)
      assert.match(text(r), /^Error: invalid regex \/parseConfig\(\/: .+\nNext: fix the pattern; escape regex metacharacters/)
    }
  })

  test('long matching lines are clipped around the match', async () => {
    const { call, put } = setup()
    put('min.js', 'a'.repeat(3000) + 'NEEDLE' + 'b'.repeat(3000) + '\n')
    const r = text(await call('grep', { pattern: 'NEEDLE' }))
    assert.match(r, /\n {2}1: \[2,900 chars\]…a{100}NEEDLEb+…\[\+\d,\d{3} chars\]$/)
  })
})

// ---------------------------------------------------------------- edit

describe('edit', () => {
  const SRC = 'function a() {\n  return 1\n}\n\nfunction b() {\n  return 2\n}\n'

  test('exact single edit: confirmation, numbered snippet, diff display, ledger updated', async () => {
    const { call, put, get, ledger, root } = setup()
    put('src/a.ts', SRC)
    const r = await call('edit', { path: 'src/a.ts', edits: [{ old_string: '  return 2', new_string: '  return 22' }] })
    assert.equal(r.isError, undefined, text(r))
    assert.equal(get('src/a.ts'), SRC.replace('return 2', 'return 22'))
    assert.equal(text(r), 'Edited src/a.ts (1 edit)\n@@ lines 2-7\n     2\t  return 1\n     3\t}\n     4\t\n     5\tfunction b() {\n     6\t  return 22\n     7\t}')
    assert.deepEqual(r.display && { ...r.display, diff: undefined }, { kind: 'diff', path: 'src/a.ts', diff: undefined, added: 1, removed: 1 })
    assert.match((r.display as { diff: string }).diff, /^--- a\/src\/a\.ts\n\+\+\+ b\/src\/a\.ts\n@@ -3,5 \+3,5 @@\n/)
    assert.match((r.display as { diff: string }).diff, /\n- {2}return 2\n\+ {2}return 22\n/)
    assert.equal(await ledger.check(join(root, 'src/a.ts')), null)
  })

  test('top-level old_string/new_string shape works; mixing shapes is an error', async () => {
    const { call, put, get } = setup()
    put('a.txt', 'alpha\n')
    const r = await call('edit', { path: 'a.txt', old_string: 'alpha', new_string: 'beta' })
    assert.equal(r.isError, undefined)
    assert.equal(get('a.txt'), 'beta\n')
    const bad = await call('edit', { path: 'a.txt', old_string: 'beta', new_string: 'x', edits: [{ old_string: 'b', new_string: 'c' }] })
    assert.equal(bad.isError, true)
    assert.match(text(bad), /^Error: pass either edits or a top-level old_string\/new_string, not both\./)
  })

  test('multiple edits apply in order; a failure leaves the file untouched', async () => {
    const { call, put, get } = setup()
    put('a.ts', SRC)
    const ok = await call('edit', {
      path: 'a.ts',
      edits: [
        { old_string: 'function a()', new_string: 'function alpha()' },
        { old_string: 'function alpha() {\n  return 1', new_string: 'function alpha() {\n  return 100' },
      ],
    })
    assert.equal(ok.isError, undefined, text(ok))
    assert.match(text(ok), /^Edited a\.ts \(2 edits\)/)
    assert.match(get('a.ts'), /function alpha\(\) \{\n {2}return 100/)
    const before = get('a.ts')
    const bad = await call('edit', {
      path: 'a.ts',
      edits: [
        { old_string: 'return 100', new_string: 'return 0' },
        { old_string: 'does not exist anywhere', new_string: 'x' },
      ],
    })
    assert.equal(bad.isError, true)
    assert.match(text(bad), /^Error: edit 2 of 2: old_string was not found in a\.ts\. No changes were made \(edits are all-or-nothing\)\./)
    assert.equal(get('a.ts'), before)
  })

  test('ambiguous matches list every line; replace_all changes them all', async () => {
    const { call, put, get } = setup()
    put('a.ts', SRC)
    const r = await call('edit', { path: 'a.ts', edits: [{ old_string: '}', new_string: '};' }] })
    assert.equal(r.isError, true)
    assert.equal(text(r), 'Error: old_string matches 2 places in a.ts (lines 3, 7). No changes were made.\nNext: include more surrounding lines in old_string to pick one, or set replace_all: true to change all 2.')
    const all = await call('edit', { path: 'a.ts', edits: [{ old_string: 'return', new_string: 'yield', replace_all: true }] })
    assert.match(text(all), /^Edited a\.ts \(1 edit, 2 replacements\)/)
    assert.equal(get('a.ts').match(/yield/g)?.length, 2)
  })

  test('no match shows the closest region and the difference', async () => {
    const { call, put } = setup()
    put('load.ts', 'import fs from "node:fs"\n\nexport function parseConfig(raw: string): Config {\n  const env = process.env\n  return env\n}\n')
    const r = await call('edit', { path: 'load.ts', edits: [{ old_string: 'export function parseConfig(raw: String): Config {\n  const env = process.env', new_string: 'x' }] })
    assert.equal(r.isError, true)
    const t = text(r)
    assert.match(t, /^Error: old_string was not found in load\.ts\. No changes were made\.\nClosest match, lines 3-4 \(\d+% similar\):\n {5}3\texport function parseConfig\(raw: string\): Config \{\n {5}4\t {2}const env = process\.env\n/)
    assert.match(t, /Difference \(line 3\): your old_string has ".*raw: String.*"; the file has ".*raw: string.*"\./)
    assert.match(t, /\nNext: copy the exact text above into old_string, or read lines 1-9 first\.$/)
  })

  test('nothing similar at all', async () => {
    const { call, put } = setup()
    put('a.txt', 'alpha\nbeta\n')
    const r = text(await call('edit', { path: 'a.txt', edits: [{ old_string: 'zzzz qqqq', new_string: 'x' }] }))
    assert.match(r, /Nothing in the file is close to it\.\nNext: read a\.txt/)
  })

  test('third consecutive failure escalates the advice', async () => {
    const { call, put } = setup()
    put('a.txt', 'alpha beta gamma\n')
    const bad = { path: 'a.txt', edits: [{ old_string: 'alpha beta gamna', new_string: 'x' }] }
    assert.doesNotMatch(text(await call('edit', bad)), /smaller, distinctive anchor/)
    assert.doesNotMatch(text(await call('edit', bad)), /smaller, distinctive anchor/)
    assert.match(text(await call('edit', bad)), /Next: read that region again and copy old_string from the output; use a smaller, distinctive anchor \(2-3 lines\)\./)
  })

  test('ladder rung: pasted cat -n line numbers are stripped and reported', async () => {
    const { call, put, get } = setup()
    put('a.ts', SRC)
    const r = await call('edit', { path: 'a.ts', edits: [{ old_string: '     5\tfunction b() {\n     6\t  return 2', new_string: '     5\tfunction b() {\n     6\t  return 3' }] })
    assert.equal(r.isError, undefined, text(r))
    assert.match(get('a.ts'), /function b\(\) \{\n {2}return 3\n/)
    assert.match(text(r), /\[note: old_string had line-number prefixes copied from read output; they were stripped \(from new_string too\)/)
  })

  test('ladder rung: trailing whitespace is ignored and reported', async () => {
    const { call, put, get } = setup()
    put('a.py', 'def f():   \n    return 1  \n')
    const r = await call('edit', { path: 'a.py', edits: [{ old_string: 'def f():\n    return 1', new_string: 'def f():\n    return 2' }] })
    assert.equal(r.isError, undefined, text(r))
    assert.equal(get('a.py'), 'def f():\n    return 2\n')
    assert.match(text(r), /\[note: matched after ignoring trailing whitespace \/ line endings\]/)
  })

  test('ladder rung: indentation-insensitive match re-indents new_string', async () => {
    const { call, put, get } = setup()
    put('a.go', 'func main() {\n\tif x {\n\t\tdo()\n\t}\n}\n')
    const r = await call('edit', { path: 'a.go', edits: [{ old_string: '  if x {\n    do()\n  }', new_string: '  if x {\n    do()\n    more()\n  }' }] })
    assert.equal(r.isError, undefined, text(r))
    assert.equal(get('a.go'), 'func main() {\n\tif x {\n\t\tdo()\n\t\tmore()\n\t}\n}\n')
    assert.match(text(r), /\[note: matched after ignoring indentation \(old_string had 2 spaces where the file has 1 tab\); new_string was re-indented to match\]/)
  })

  test('loose matches must be unique', async () => {
    const { call, put } = setup()
    put('a.txt', 'x = 1  \ny\nx = 1 \n')
    const r = await call('edit', { path: 'a.txt', edits: [{ old_string: 'x = 1\n', new_string: 'x = 2\n' }] })
    assert.equal(r.isError, true)
    assert.match(text(r), /after ignoring trailing whitespace it matches 2 places in a\.txt \(lines 1, 3\)/)
  })

  test('re-sending an applied edit reports "already applied", not an error', async () => {
    const { call, put, get } = setup()
    put('a.ts', SRC)
    const input = { path: 'a.ts', edits: [{ old_string: '  return 1', new_string: '  return 11' }] }
    assert.equal((await call('edit', input)).isError, undefined)
    const after1 = get('a.ts')
    const again = await call('edit', input)
    assert.equal(again.isError, undefined)
    assert.equal(text(again), 'No change: the edit already appears applied (new_string found at line 2). a.ts was left as it is.')
    assert.equal(get('a.ts'), after1)
    // new_string contains old_string: the exact match is inside the applied text
    const indent = { path: 'a.ts', edits: [{ old_string: 'return 2', new_string: 'return 2 // two' }] }
    await call('edit', indent)
    const after2 = get('a.ts')
    assert.match(text(await call('edit', indent)), /^No change: the edit already appears applied \(new_string found at line 6\)/)
    assert.equal(get('a.ts'), after2)
  })

  test('idempotency edge cases: re-indented re-sends, replace_all, deletions that keep a line', async () => {
    const { call, put, get } = setup()
    put('a.go', 'func main() {\n\tif x {\n\t\tdo()\n\t}\n}\n')
    const reindented = { path: 'a.go', edits: [{ old_string: '  if x {\n    do()\n  }', new_string: '  if x {\n    do()\n    more()\n  }' }] }
    assert.equal((await call('edit', reindented)).isError, undefined)
    const after1 = get('a.go')
    assert.match(text(await call('edit', reindented)), /^No change: the edit already appears applied \(new_string found at line 2\)/)
    assert.equal(get('a.go'), after1)
    // replace_all only touches occurrences that aren't already inside new_string
    put('b.ts', 'foo_bar()\nfoo()\nfoo()\n')
    const all = await call('edit', { path: 'b.ts', edits: [{ old_string: 'foo', new_string: 'foo_bar', replace_all: true }] })
    assert.match(text(all), /\(1 edit, 2 replacements\)/)
    assert.equal(get('b.ts'), 'foo_bar()\nfoo_bar()\nfoo_bar()\n')
    assert.match(text(await call('edit', { path: 'b.ts', edits: [{ old_string: 'foo', new_string: 'foo_bar', replace_all: true }] })), /^No change/)
    // a loose match that contains new_string is a real edit, not "already applied"
    put('c.py', 'def f():\n    x = 1  \n    y = 2\n')
    const del = await call('edit', { path: 'c.py', edits: [{ old_string: 'x = 1\n    y = 2', new_string: 'y = 2' }] })
    assert.equal(del.isError, undefined, text(del))
    assert.equal(get('c.py'), 'def f():\n    y = 2\n')
  })

  test('identical strings, empty old_string, missing file, directory are errors', async () => {
    const { call, put } = setup()
    put('a.txt', 'x\n')
    assert.match(text(await call('edit', { path: 'a.txt', edits: [{ old_string: 'x', new_string: 'x' }] })), /^Error: old_string and new_string are identical; nothing to change\./)
    assert.match(text(await call('edit', { path: 'a.txt', edits: [{ old_string: '', new_string: 'x' }] })), /^Error: old_string is empty/)
    const missing = await call('edit', { path: 'notes/later.md', edits: [{ old_string: 'a', new_string: 'b' }] })
    assert.equal(missing.isError, true)
    assert.match(text(missing), /^Error: notes\/later\.md does not exist\.\nNext: use write to create it\.$/)
    const typo = await call('edit', { path: 'b.txt', edits: [{ old_string: 'a', new_string: 'b' }] })
    assert.match(text(typo), /^Error: b\.txt does not exist\.\nDid you mean: a\.txt\nNext: edit that path, or use write to create b\.txt\.$/)
  })

  test('CRLF, BOM and the missing final newline are preserved', async () => {
    const { call, put, root } = setup()
    put('win.txt', '\uFEFFone\r\ntwo\r\nthree')
    const r = await call('edit', { path: 'win.txt', edits: [{ old_string: 'one\ntwo', new_string: 'one\nTWO\nand a half' }] })
    assert.equal(r.isError, undefined, text(r))
    const bytes = readFileSync(join(root, 'win.txt'))
    assert.deepEqual([...bytes.subarray(0, 3)], [0xef, 0xbb, 0xbf])
    assert.equal(bytes.subarray(3).toString('utf8'), 'one\r\nTWO\r\nand a half\r\nthree')
  })

  test('stale file: exact matches still apply with a notice; loose matches are refused', async () => {
    const { call, put, get, ledger, root } = setup()
    const p = put('a.ts', SRC)
    await call('read', { path: 'a.ts' })
    writeFileSync(p, SRC + '// added by the user\n')
    assert.equal((await ledger.check(p))?.kind, 'changed')
    const ok = await call('edit', { path: 'a.ts', edits: [{ old_string: '  return 1', new_string: '  return 10' }] })
    assert.equal(ok.isError, undefined)
    assert.match(text(ok), /\[note: a\.ts changed on disk since you last read it; your old_string still matched exactly, so the edit was applied/)
    assert.match(get('a.ts'), /added by the user/)
    // the edit counts as seeing the file again
    assert.equal(await ledger.check(p), null)
    writeFileSync(p, get('a.ts').replace('return 2', 'return 2 ') )
    const loose = await call('edit', { path: 'a.ts', edits: [{ old_string: '    return 2', new_string: '    return 3' }] })
    assert.equal(loose.isError, true)
    assert.match(text(loose), /only matches after ignoring indentation\), and a\.ts changed on disk since you last read it, so a loose match isn't safe\. No changes were made\.\nNext: read a\.ts again/)
    // a never-read file may still use the ladder
    put('fresh.ts', 'if (x) {\n\treturn\n}\n')
    const fresh = await call('edit', { path: 'fresh.ts', edits: [{ old_string: '    return', new_string: '    return 1' }] })
    assert.equal(fresh.isError, undefined, text(fresh))
    assert.equal(get('fresh.ts'), 'if (x) {\n\treturn 1\n}\n')
    assert.ok(root)
  })

  test('a json file the edit breaks gets a note', async () => {
    const { call, put } = setup()
    put('package.json', '{\n  "name": "x"\n}\n')
    const r = await call('edit', { path: 'package.json', edits: [{ old_string: '"name": "x"', new_string: '"name": "x",' }] })
    assert.match(text(r), /\[note: the file is no longer valid JSON/)
  })

  test('large replacements are summarized in the snippet', async () => {
    const { call, put } = setup()
    put('big.txt', 'start\nend\n')
    const r = text(await call('edit', { path: 'big.txt', edits: [{ old_string: 'start\n', new_string: lines(100) }] }))
    assert.match(r, /\[… \d+ lines …\]/)
    assert.ok(r.split('\n').length < 30)
  })
})

// ---------------------------------------------------------------- write

describe('write', () => {
  test('creates files and parent directories', async () => {
    const { call, get, ledger, root } = setup()
    const r = await call('write', { path: 'docs/notes/a.md', content: '# hi\n\ntext\n' })
    assert.equal(r.isError, undefined)
    assert.equal(text(r), 'Created docs/notes/a.md (3 lines)')
    assert.equal(get('docs/notes/a.md'), '# hi\n\ntext\n')
    assert.equal(r.display?.kind, 'diff')
    assert.match((r.display as { diff: string }).diff, /^--- \/dev\/null\n\+\+\+ b\/docs\/notes\/a\.md\n@@ -0,0 \+1,3 @@/)
    assert.equal(await ledger.check(join(root, 'docs/notes/a.md')), null)
  })

  test('refuses to clobber an unread file, allows it after reading', async () => {
    const { call, put, get } = setup()
    put('a.txt', 'precious\n')
    const r = await call('write', { path: 'a.txt', content: 'new\n' })
    assert.equal(r.isError, true)
    assert.equal(text(r), "Error: a.txt already exists and you haven't read it in this session, so overwriting it would discard content you haven't seen.\nNext: read a.txt first, then write it (or change part of it with edit).")
    assert.equal(get('a.txt'), 'precious\n')
    await call('read', { path: 'a.txt' })
    const ok = await call('write', { path: 'a.txt', content: 'new\nlines\n' })
    assert.equal(text(ok), 'Overwrote a.txt (2 lines, was 1; +2 −1)')
    assert.equal(get('a.txt'), 'new\nlines\n')
  })

  test('refuses when the file changed since it was read', async () => {
    const { call, put } = setup()
    const p = put('a.txt', 'v1\n')
    await call('read', { path: 'a.txt' })
    writeFileSync(p, 'v2 from the user\n')
    const r = await call('write', { path: 'a.txt', content: 'mine\n' })
    assert.equal(r.isError, true)
    assert.match(text(r), /^Error: a\.txt already exists and it changed on disk since you last read it.*\na\.txt changed on disk since you last read it \(now/)
  })

  test('empty files may be overwritten unread; identical content is a no-op', async () => {
    const { call, put, get } = setup()
    put('empty.txt', '')
    assert.equal(text(await call('write', { path: 'empty.txt', content: 'x\n' })), 'Overwrote empty.txt (1 line, was 0; +1 −0)')
    put('same.txt', 'same\n')
    assert.equal(text(await call('write', { path: 'same.txt', content: 'same\n' })), 'No change: same.txt already has exactly this content.')
    assert.equal(get('same.txt'), 'same\n')
  })

  test('keeps CRLF line endings when overwriting', async () => {
    const { call, put, root } = setup()
    put('win.txt', 'a\r\nb\r\n')
    await call('read', { path: 'win.txt' })
    const r = await call('write', { path: 'win.txt', content: 'x\ny\n' })
    assert.match(text(r), /\[note: kept the file's CRLF line endings\]/)
    assert.equal(readFileSync(join(root, 'win.txt'), 'utf8'), 'x\r\ny\r\n')
  })

  test('binary files and directories are refused', async () => {
    const { call, put, root } = setup()
    put('a.bin', Buffer.from([0, 1, 2, 3]))
    assert.match(text(await call('write', { path: 'a.bin', content: 'x' })), /^Error: a\.bin is an existing binary file/)
    mkdirSync(join(root, 'dir'))
    assert.match(text(await call('write', { path: 'dir', content: 'x' })), /^Error: dir is a directory\./)
  })
})

test('unifiedDiff regions and counts', () => {
  const d = unifiedDiff('f', 'a\nb\nc\nd\n', 'a\nB\nc\nd\ne\n')
  assert.equal(d.added, 2)
  assert.equal(d.removed, 1)
  assert.deepEqual(
    d.regions.map((r) => [r.start, r.count]),
    [
      [2, 1],
      [5, 1],
    ],
  )
})
