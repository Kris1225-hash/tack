import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, describe, test } from 'node:test'
import { DEFAULTS } from '../src/config.ts'
import { Capture, cleanLine } from '../src/tools/shell-output.ts'
import { ProcessManager, shellTools } from '../src/tools/shell.ts'
import type { BashInput, JobInput } from '../src/tools/shell.ts'
import type { Checkpointer, FileLedger, ToolContext, ToolResult, ToolSpec, UIBridge } from '../src/types.ts'

const ledger: FileLedger = { noteRead() {}, noteWrite() {}, noteDelete() {}, check: async () => null, externallyChanged: async () => [] }
const noCheckpoints: Checkpointer = {
  available: false,
  snapshot: async () => null,
  list: async () => [],
  restore: async () => ({ restored: [], removed: [] }),
  changesSince: async () => [],
  diff: async () => '',
}
const ui: UIBridge = { interactive: false, approve: async () => ({ kind: 'allow' }), ask: async () => null }

const managers: ProcessManager[] = []
after(async () => {
  await Promise.all(managers.map((m) => m.shutdown()))
})

function setup() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'tack-shell-')))
  const scratch = join(root, '.scratch')
  const reminders: string[] = []
  const pm = new ProcessManager({ root, scratchDir: scratch, remind: (t) => reminders.push(t), env: { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: process.env.HOME ?? root, FORCE_COLOR: '1' } })
  pm.notifyIntervalMs = 200
  pm.sendSettleMs = 300
  pm.killGraceMs = 1000
  managers.push(pm)
  const [bash, job] = shellTools(pm) as [ToolSpec<BashInput>, ToolSpec<JobInput>]
  const ctx = (opts: { agentId?: string; signal?: AbortSignal } = {}): ToolContext => ({
    root,
    cwd: root,
    signal: opts.signal ?? new AbortController().signal,
    toolUseId: 't1',
    agentId: opts.agentId ?? 'main',
    sessionId: 's',
    scratchDir: scratch,
    files: ledger,
    checkpoints: noCheckpoints,
    ui,
    plan: { get: () => [], set() {} },
    remind() {},
    emit() {},
    config: DEFAULTS,
  })
  const run = (input: BashInput, o?: Parameters<typeof ctx>[0]) => bash.run(input, ctx(o))
  const jobRun = (input: JobInput, o?: Parameters<typeof ctx>[0]) => job.run(input, ctx(o))
  return { root, scratch, pm, bash, job, ctx, run, jobRun, reminders }
}

const text = (r: ToolResult) => r.content as string

async function waitFor<T>(fn: () => T | undefined | false, ms = 5000): Promise<T> {
  const until = Date.now() + ms
  for (;;) {
    const v = fn()
    if (v) return v
    if (Date.now() > until) throw new Error('timed out waiting')
    await new Promise((r) => setTimeout(r, 25))
  }
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

describe('bash output pipeline', () => {
  test('plain output with the exit trailer and meta', async () => {
    const { run } = setup()
    const r = await run({ command: 'echo hi' })
    assert.match(text(r), /^hi\n\[exit 0 · \d+\.\ds\]$/)
    assert.equal(r.isError, undefined)
    assert.deepEqual(r.meta, { command: 'echo hi', exitCode: 0 })
  })

  test('empty output is explicit', async () => {
    const { run } = setup()
    assert.match(text(await run({ command: 'true' })), /^\[no output · exit 0 · \d+\.\ds\]$/)
  })

  test('non-zero exit is data, not an error', async () => {
    const { run } = setup()
    const r = await run({ command: 'echo bad; exit 3' })
    assert.equal(r.isError, undefined)
    assert.match(text(r), /^bad\n\[exit 3 · /)
    assert.equal(r.meta?.exitCode, 3)
  })

  test('stdout and stderr are combined in order', async () => {
    const { run } = setup()
    assert.match(text(await run({ command: 'echo a; echo b >&2; echo c' })), /^a\nb\nc\n\[exit 0/)
  })

  test('ansi is stripped, \\r redraws collapse, color env is set', async () => {
    const { run } = setup()
    assert.match(text(await run({ command: `printf '\\033[31mred\\033[0m plain\\n'` })), /^red plain\n/)
    assert.match(text(await run({ command: `printf 'p 10%%\\rp 50%%\\rp 100%%\\n'` })), /^p 100%\n/)
    assert.match(text(await run({ command: 'echo "$NO_COLOR $TERM $PAGER $GIT_TERMINAL_PROMPT $TACK ${FORCE_COLOR:-none}"' })), /^1 dumb cat 0 1 none\n/)
  })

  test('runs of identical lines collapse', async () => {
    const { run } = setup()
    const out = text(await run({ command: 'echo start; for i in $(seq 1 300); do echo same; done; echo end' }))
    assert.match(out, /^start\nsame {2}\[repeated 300×\]\nend\n\[exit 0/)
  })

  test('long lines are clipped at 2000 chars', async () => {
    const { run } = setup()
    const out = text(await run({ command: `printf '%03000d\\n' 0` }))
    assert.match(out, /^0{2000}…\[\+1000 chars\]\n\[exit 0/)
  })

  test('big output keeps head + tail and spills the rest to a file', async () => {
    const { run, root } = setup()
    const out = text(await run({ command: 'seq 1 100000' }))
    assert.ok(out.startsWith('1\n2\n3\n'))
    assert.match(out, /\n100000\n\[exit 0/)
    const m = /… \[omitted ([\d,]+) lines \(([\d.]+ KB)\) · full output: (\S+) · read or grep it\] …/.exec(out)
    assert.ok(m, out.slice(0, 200))
    assert.ok(Buffer.byteLength(out) < 40 * 1024)
    const spill = join(root, m[3])
    assert.ok(existsSync(spill), `spill file ${spill}`)
    const lines = readFileSync(spill, 'utf8').trimEnd().split('\n')
    assert.equal(lines.length, 100000)
    assert.equal(lines[99999], '100000')
  })

  test('Capture unit: cleanLine + lastLines', () => {
    assert.equal(cleanLine('\x1b[1;32mok\x1b[0m'), 'ok')
    assert.equal(cleanLine('a\rbb\r'), 'bb')
    assert.equal(cleanLine('ab\bc'), 'ac')
    const cap = new Capture({ spill: { kind: 'existing', path: '/x' }, display: (p) => p })
    cap.push(['1', '2', '2', '2', '3'])
    assert.deepEqual(cap.lastLines(2), ['2  [repeated 3×]', '3'])
    assert.equal(cap.finish(), '1\n2  [repeated 3×]\n3')
  })
})

describe('bash cwd and env', () => {
  test('a successful cd inside the workspace carries over, per agent', async () => {
    const { run, root } = setup()
    const r = await run({ command: 'mkdir -p sub/dir && cd sub/dir' })
    assert.match(text(r), /\[no output · exit 0 · [\d.]+s · cwd is now sub\/dir\]/)
    const p = await run({ command: 'pwd' })
    assert.equal(text(p).split('\n')[0], join(root, 'sub/dir'))
    assert.match(text(p), /· cwd sub\/dir\]$/)
    // another agent still starts at the root
    assert.equal(text(await run({ command: 'pwd' }, { agentId: 'sub-1' })).split('\n')[0], root)
  })

  test('a failed command or a cd outside the workspace does not move the cwd', async () => {
    const { run, root } = setup()
    mkdirSync(join(root, 'a'))
    await run({ command: 'cd a && false' })
    assert.equal(text(await run({ command: 'pwd' })).split('\n')[0], root)
    const out = text(await run({ command: 'cd /' }))
    assert.match(out, /cd to \/ not kept \(outside the workspace\)/)
    assert.equal(text(await run({ command: 'pwd' })).split('\n')[0], root)
  })

  test('stdin is closed, so reads fail fast', async () => {
    const { run } = setup()
    const t0 = Date.now()
    assert.match(text(await run({ command: 'read x; echo "got:$x"; cat' })), /^got:\n\[exit 0/)
    assert.ok(Date.now() - t0 < 3000)
  })

  test('bash syntax errors come back as plain output without tack internals', async () => {
    const { run } = setup()
    const r = await run({ command: 'echo a; if then' })
    assert.equal(r.isError, undefined)
    assert.match(text(r), /syntax error near unexpected token/)
    assert.doesNotMatch(text(r), /trap|exec 2>&1/)
    assert.match(text(r), /\[exit 2 · /)
  })

  test('env vars do not carry over', async () => {
    const { run } = setup()
    await run({ command: 'export FOO=1' })
    assert.match(text(await run({ command: 'echo ${FOO:-unset}' })), /^unset\n/)
  })

  test('cwd param resolves against the root and does not persist', async () => {
    const { run, root } = setup()
    mkdirSync(join(root, 'x/y'), { recursive: true })
    mkdirSync(join(root, 'z'))
    await run({ command: 'cd z' })
    const r = await run({ command: 'pwd', cwd: 'x/y' })
    assert.equal(text(r).split('\n')[0], join(root, 'x/y'))
    assert.match(text(r), /· cwd x\/y\]$/)
    assert.equal(text(await run({ command: 'pwd' })).split('\n')[0], join(root, 'z'))
    const bad = await run({ command: 'pwd', cwd: 'nope' })
    assert.equal(bad.isError, true)
    assert.match(text(bad), /^Error: cwd nope doesn't exist\.\nNext: /)
  })

  test('classify uses the agent cwd and the shared classifier', async () => {
    const { bash, job, ctx, run } = setup()
    assert.equal((await bash.classify({ command: 'git status' }, ctx())).effect, 'read')
    assert.equal((await bash.classify({ command: 'git push' }, ctx())).effect, 'outward')
    await run({ command: 'mkdir -p deep && cd deep' })
    const c = await bash.classify({ command: 'rm -rf ../../outside' }, ctx())
    assert.equal(c.effect, 'destructive')
    assert.equal((await job.classify({ action: 'list' }, ctx())).effect, 'read')
    assert.equal((await job.classify({ action: 'kill', id: 1 }, ctx())).effect, 'process')
  })
})

describe('timeouts, jobs and reminders', () => {
  test('a command past its timeout moves to the background and reports its exit', async () => {
    const { run, reminders } = setup()
    const r = await run({ command: 'echo start; sleep 1.5; echo end', timeout: 1 })
    assert.match(text(r), /^Still running after 1\.0s — moved to background as job 1 \(pid \d+\)\. Output so far \(last 1 lines\):\nstart\nYou'll be told when it exits/)
    assert.equal(r.meta?.exitCode, null)
    const note = await waitFor(() => reminders.find((t) => t.includes('finished')))
    assert.match(note, /^job 1 \(echo start; sleep 1\.5; echo end\) finished:\nstart\nend\n\[exit 0 · job 1 · ran [\d.]+s\]$/)
  })

  test('background job with ready_pattern, output, list and kill', async () => {
    const { run, jobRun, reminders } = setup()
    const r = await run({ command: 'echo booting; sleep 0.2; echo "listening on 3000"; sleep 30', background: true, ready_pattern: 'listening on' })
    assert.match(text(r), /^Started job 1 \(pid \d+\): echo booting/)
    assert.match(text(r), /You'll be told when output matches ready_pattern and when it exits/)
    const ready = await waitFor(() => reminders.find((t) => t.includes('is ready')))
    assert.match(ready, /ready_pattern \/listening on\/ matched after/)
    assert.match(ready, /booting\nlistening on 3000/)
    const out = text(await jobRun({ action: 'output', id: 1 }))
    assert.match(out, /^job 1 \(running [\d.]+s\) · new output since last look: 2 lines\nbooting\nlistening on 3000$/)
    assert.match(text(await jobRun({ action: 'output', id: 1 })), /no new output since last look/)
    assert.match(text(await jobRun({ action: 'list' })), /1 job \(1 running\)\n {2}job 1 {2}running .*last: listening on 3000/)
    const k = await jobRun({ action: 'kill', id: 1 })
    assert.match(text(k), /^Killed job 1 \(SIGTERM; exited after/)
    assert.match(text(await jobRun({ action: 'kill', id: 1 })), /already stopped/)
    await new Promise((res) => setTimeout(res, 100))
    assert.equal(reminders.filter((t) => t.includes('finished')).length, 0, 'no exit reminder for a job you killed')
  })

  test('job wait returns on exit and suppresses the exit reminder', async () => {
    const { run, jobRun, reminders } = setup()
    await run({ command: 'sleep 0.3; echo done', background: true })
    const w = await jobRun({ action: 'wait', id: 1, timeout: 5 })
    assert.match(text(w), /^job 1 has finished\.\ndone\n\[exit 0 · job 1 · ran [\d.]+s\]$/)
    await new Promise((res) => setTimeout(res, 100))
    assert.equal(reminders.length, 0)
  })

  test('job wait on a pattern, and on a timeout', async () => {
    const { run, jobRun } = setup()
    await run({ command: 'for i in 1 2 3 4; do echo tick $i; sleep 0.15; done; sleep 30', background: true })
    const m = await jobRun({ action: 'wait', id: 1, pattern: 'tick 2', timeout: 5 })
    assert.match(text(m), /^job 1: \/tick 2\/ matched after [\d.]+s of waiting: tick 2\ntick 1\ntick 2/)
    const t = await jobRun({ action: 'wait', id: 1, timeout: 1 })
    assert.match(text(t), /^job 1 is still running after waiting 1\.\ds \(running [\d.]+s total\)\.\ntick 3\ntick 4$/)
    await jobRun({ action: 'kill', id: 1 })
  })

  test('job send writes to stdin of background jobs only', async () => {
    const { run, jobRun } = setup()
    await run({ command: 'while read l; do echo "got $l"; done', background: true })
    const s = await jobRun({ action: 'send', id: 1, input: 'hello\n' })
    assert.match(text(s), /^Sent 6 chars to job 1\.\ngot hello$/)
    await run({ command: 'sleep 30', timeout: 1 })
    const bad = await jobRun({ action: 'send', id: 2, input: 'x' })
    assert.equal(bad.isError, true)
    assert.match(text(bad), /^Error: job 2 can't take input.*\nNext: restart it with bash background: true/)
  })

  test('notify_pattern batches matching lines into reminders', async () => {
    const { run, reminders } = setup()
    await run({ command: 'echo ok; echo "ERROR one"; echo fine; echo "ERROR two"; sleep 30', background: true, notify_pattern: 'ERROR' })
    const n = await waitFor(() => reminders.find((t) => t.includes('notify_pattern')))
    assert.match(n, /^job 1 \(.*\): 2 new lines matched notify_pattern \/ERROR\/:\nERROR one\nERROR two$/)
  })

  test('duplicate background command, unknown ids, missing ids, job limit', async () => {
    const { run, jobRun, pm } = setup()
    await run({ command: 'sleep 30', background: true })
    const dup = await run({ command: 'sleep 30', background: true })
    assert.equal(dup.isError, undefined)
    assert.match(text(dup), /^Job 1 is already running this exact command \(started \d+s ago, pid \d+\)\. Not starting a second copy\./)
    const unknown = await jobRun({ action: 'output', id: 99 })
    assert.equal(unknown.isError, true)
    assert.match(text(unknown), /^Error: no job 99\. Current jobs: 1\.\nNext: job list\.$/)
    assert.match(text(await jobRun({ action: 'kill' })), /^Error: job kill needs an id/)
    for (let i = 2; i <= 8; i++) await run({ command: `sleep 30 # ${i}`, background: true })
    const full = await run({ command: 'sleep 30 # 9', background: true })
    assert.equal(full.isError, true)
    assert.match(text(full), /^Error: 8 jobs are already running \(1, 2, 3, 4, 5, 6, 7, 8\); the limit is 8\.\nNext: kill one/)
    await pm.shutdown()
  })

  test('job list with no jobs is explicit', async () => {
    const { jobRun } = setup()
    assert.match(text(await jobRun({ action: 'list' })), /^No jobs\./)
  })
})

describe('abort and shutdown', () => {
  test('abort kills the foreground process group and returns output so far', async () => {
    const { run, root } = setup()
    const ac = new AbortController()
    const pidFile = join(root, 'pid')
    setTimeout(() => ac.abort(), 400)
    const r = await run({ command: `echo started; sleep 30 & echo $! > ${pidFile}; wait` }, { signal: ac.signal })
    assert.match(text(r), /^started\n\[interrupted by the user after [\d.]+s\]$/)
    assert.equal(r.meta?.exitCode, null)
    const pid = Number(readFileSync(pidFile, 'utf8'))
    await waitFor(() => !alive(pid), 2000)
  })

  test('shutdown kills every job and leftover process; idempotent', async () => {
    const { run, root, pm } = setup()
    await run({ command: `sleep 30 & echo $! > ${join(root, 'p1')}; wait`, background: true })
    await run({ command: `sleep 31 & echo $! > ${join(root, 'p2')}; wait`, background: true })
    const linger = await run({ command: `sleep 32 & echo $! > ${join(root, 'p3')}` })
    assert.match(text(linger), /left background processes running/)
    const pids = await waitFor(() => {
      const files = ['p1', 'p2', 'p3'].map((f) => join(root, f))
      return files.every((f) => existsSync(f) && readFileSync(f, 'utf8').trim()) && files.map((f) => Number(readFileSync(f, 'utf8')))
    })
    for (const p of pids) assert.ok(alive(p))
    await pm.shutdown()
    await pm.shutdown()
    for (const p of pids) assert.equal(alive(p), false, `pid ${p} still alive`)
    const after = await run({ command: 'echo hi' })
    assert.equal(after.isError, true)
  })

  test('invalid regexes are input errors, nothing starts', async () => {
    const { run, jobRun } = setup()
    const r = await run({ command: 'sleep 30', background: true, ready_pattern: '(' })
    assert.equal(r.isError, true)
    assert.match(text(r), /^Error: ready_pattern is not a valid regex/)
    assert.match(text(await jobRun({ action: 'list' })), /^No jobs/)
  })
})

describe('runaway output', () => {
  test('the spill file stops at the cap instead of filling the disk', async () => {
    const { Capture, SPILL_CAP_BYTES } = await import('../src/tools/shell-output.ts')
    const { mkdtempSync, statSync, readFileSync } = await import('node:fs')
    const { tmpdir } = await import('node:os')
    const { join } = await import('node:path')
    const file = join(mkdtempSync(join(tmpdir(), 'tack-cap-')), 'out.log')
    const cap = new Capture({ spill: { kind: 'write', path: () => file }, display: (p: string) => p })
    const line = 'x'.repeat(1023)
    const lines = Array.from({ length: 1024 }, () => line) // 1 MB per push
    for (let i = 0; i < SPILL_CAP_BYTES / (1024 * 1024) + 8; i++) cap.push(lines.map((l, j) => `${i}-${j}-${l}`))
    ;(cap as unknown as { finish?: () => void }).finish?.()
    const size = statSync(file).size
    assert.ok(size <= SPILL_CAP_BYTES + 4096, `spill is ${size} bytes`)
    assert.equal(cap.spillCapped, true)
    assert.match(readFileSync(file, 'utf8').slice(-200), /log capped at 64 MB/)
  })
})

describe('bash + checkpoint coverage', () => {
  test("rm of a gitignored file asks (undo can't restore it); tracked files and node_modules stay local", async () => {
    const { ShadowGitCheckpointer } = await import('../src/checkpoints.ts')
    const { writeFileSync } = await import('node:fs')
    const { execFileSync } = await import('node:child_process')
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'tack-cov-')))
    execFileSync('git', ['init', '-q'], { cwd: root })
    writeFileSync(join(root, '.gitignore'), '.env\nnode_modules/\n')
    writeFileSync(join(root, '.env'), 'SECRET=1\n')
    writeFileSync(join(root, 'notes.txt'), 'hi\n')
    mkdirSync(join(root, 'node_modules', 'x'), { recursive: true })
    writeFileSync(join(root, 'node_modules', 'x', 'i.js'), '1\n')
    const cp = new ShadowGitCheckpointer(root, join(root, '..', `cp-${Date.now()}`))
    await cp.init()
    await cp.snapshot('t', 1)
    const pm = new ProcessManager({ root, scratchDir: join(root, '..', `s-${Date.now()}`), remind: () => {}, env: { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: root } })
    const [bash] = shellTools(pm)
    const ctx = { root, cwd: root, agentId: 'main', checkpoints: cp } as never
    const env = await bash.classify({ command: 'rm .env' }, ctx)
    assert.equal(env.effect, 'process', JSON.stringify(env))
    assert.match(env.reason ?? '', /undo can't restore/)
    assert.equal((await bash.classify({ command: 'rm notes.txt' }, ctx)).effect, 'local')
    assert.equal((await bash.classify({ command: 'rm -rf node_modules' }, ctx)).effect, 'local')
    await pm.shutdown()
  })
})

describe('files seen through bash count as seen', () => {
  test('cat via bash lets a later write go through; head is a partial view; cat > copy is not a view', async () => {
    const { FileLedgerImpl } = await import('../src/tools/fs.ts')
    const { writeFileSync } = await import('node:fs')
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'tack-seen-')))
    writeFileSync(join(root, 'stats.py'), 'def mean(xs):\n    return sum(xs) / len(xs)\n')
    writeFileSync(join(root, 'notes.md'), 'a\nb\nc\n')
    writeFileSync(join(root, 'other.txt'), 'x\n')
    const files = new FileLedgerImpl(root)
    const pm = new ProcessManager({ root, scratchDir: join(root, '.s'), remind: () => {}, env: { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: root } })
    const [bash] = shellTools(pm)
    const ctx = { root, cwd: root, agentId: 'main', files, signal: new AbortController().signal, scratchDir: join(root, '.s'), emit: () => {} } as never
    assert.equal((await files.check(join(root, 'stats.py')))?.kind, 'never_read')
    await bash.run({ command: 'ls -la; cat stats.py 2>&1' }, ctx)
    assert.equal(await files.check(join(root, 'stats.py')), null, 'cat counts as seen')
    await bash.run({ command: 'head -2 notes.md' }, ctx)
    assert.equal(await files.check(join(root, 'notes.md')), null)
    assert.equal(files.wasPartial(join(root, 'notes.md')), true)
    await bash.run({ command: 'cat other.txt > copy.txt' }, ctx)
    assert.equal((await files.check(join(root, 'other.txt')))?.kind, 'never_read', 'a copy is not a view')
    await pm.shutdown()
  })
})

describe('man pages and usage-error hints', async () => {
  const { shellHint } = await import('../src/tools/shell.ts')
  test('a usage error points at the real flags (BSD-aware on macOS)', () => {
    const h = shellHint('stat -c %s f', 'stat: illegal option -- c\nusage: stat [-FLnq] [-f format]', 1, null)
    if (process.platform === 'darwin') assert.match(h ?? '', /man stat.*BSD stat has no --help/)
    else assert.match(h ?? '', /stat --help/)
    assert.match(shellHint('cargo frob', "error: unrecognized subcommand 'frob'\n\nUsage: cargo [OPTIONS]", 1, null) ?? '', /cargo --help/)
    assert.equal(shellHint('false', '', 1, null), null)
    assert.equal(shellHint('ls', 'stat: illegal option', 0, null), null, 'success never gets a hint')
  })
  test('a cut-off man page says to grep the saved copy', () => {
    assert.match(shellHint('man git-rebase', 'GIT-REBASE(1)…', 0, 'scratch/bash-1.log') ?? '', /grep -n -- '-x' scratch\/bash-1.log/)
    assert.equal(shellHint('man ls', 'LS(1)…', 0, null), null, 'not cut: nothing to say')
  })
})
