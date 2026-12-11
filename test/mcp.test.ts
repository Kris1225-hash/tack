import assert from 'node:assert/strict'
import { mkdtempSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, describe, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { classifyMcp, cleanSchema, connectMcp, convertResult, mcpToolName, type McpConnection } from '../src/mcp.ts'
import type { ToolContext, ToolSpec } from '../src/types.ts'

const FIXTURE = fileURLToPath(new URL('./fixtures/mcp-server.ts', import.meta.url))
const NODE = process.execPath
const fixture = (extra: object = {}) => ({ command: NODE, args: ['--no-warnings', FIXTURE], ...extra })

function ctx(signal = new AbortController().signal): ToolContext {
  return { signal } as unknown as ToolContext
}
const byName = (tools: ToolSpec[], name: string) => {
  const t = tools.find((x) => x.name === name)
  assert.ok(t, `missing tool ${name}; have ${tools.map((x) => x.name).join(', ')}`)
  return t
}

describe('mcp helpers', () => {
  test('tool names are sanitized, capped at 64 and deduped', () => {
    const taken = new Set<string>()
    assert.equal(mcpToolName('my server', 'write.note!', taken), 'mcp__my_server__write_note_')
    assert.equal(mcpToolName('my server', 'write?note!', taken), 'mcp__my_server__write_note__2')
    const long = mcpToolName('s', 'x'.repeat(100), taken)
    assert.equal(long.length, 64)
    const long2 = mcpToolName('s', 'x'.repeat(100), taken)
    assert.equal(long2.length, 64)
    assert.ok(long2.endsWith('_2'))
    assert.notEqual(long, long2)
    assert.match(mcpToolName('ü', 'ñ', taken), /^[a-zA-Z0-9_-]+$/)
  })

  test('cleanSchema drops $schema keywords but keeps a property named $schema', () => {
    const out = cleanSchema({ $schema: 'x', type: 'object', properties: { $schema: { type: 'string', $schema: 'y' }, a: { type: 'array', items: { $schema: 'z', type: 'string' } } } }) as Record<string, any>
    assert.equal(out.$schema, undefined)
    assert.deepEqual(out.properties.$schema, { type: 'string' })
    assert.deepEqual(out.properties.a.items, { type: 'string' })
  })

  test('classification follows annotations', () => {
    assert.equal(classifyMcp('s', { name: 't', annotations: { readOnlyHint: true } }).effect, 'read')
    assert.equal(classifyMcp('s', { name: 't', annotations: { destructiveHint: true } }).effect, 'destructive')
    assert.equal(classifyMcp('s', { name: 't', annotations: { readOnlyHint: true, destructiveHint: true } }).effect, 'destructive')
    assert.equal(classifyMcp('s', { name: 't', annotations: { openWorldHint: true } }).effect, 'outward')
    const unknown = classifyMcp('s', { name: 't' })
    assert.equal(unknown.effect, 'outward')
    assert.equal(unknown.reason, 'mcp tool s/t (external effects unknown)')
  })

  test('convertResult: empty and error results are never blank', () => {
    const empty = convertResult('s', 't', { content: [] })
    assert.equal(empty.content, '[mcp s/t returned no content]')
    const err = convertResult('s', 't', { content: [{ type: 'text', text: 'boom' }], isError: true })
    assert.equal(err.isError, true)
    assert.equal(err.content, '[mcp s/t reported an error]\nboom')
    const weird = convertResult('s', 't', { content: [{ type: 'audio', data: 'AAAA', mimeType: 'audio/wav' }, { type: 'mystery', x: 1 }] })
    assert.match(String(weird.content), /\[audio \(audio\/wav\) not shown/)
    assert.match(String(weird.content), /"type":"mystery"/)
  })
})

describe('connectMcp against the fixture server', () => {
  let conn: McpConnection
  let root: string

  before(async () => {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'tack-mcp-')))
    conn = await connectMcp(
      {
        notes: fixture({ env: { FIXTURE_VAR: 'hello-env' } }),
        eagerone: fixture({ eager: true }),
        broken: { command: join(root, 'no-such-binary') },
        crashy: fixture({ args: ['--no-warnings', FIXTURE, 'crash'] }),
        hangs: { command: NODE, args: ['-e', 'setInterval(() => {}, 1e9)'] },
      },
      { root, startupTimeoutMs: 4000 },
    )
  })
  after(async () => {
    await conn?.close()
  })

  test('lists every page of tools from healthy servers, in config order', () => {
    const names = conn.tools.map((t) => t.name)
    assert.deepEqual(names, [
      'mcp__notes__read_note',
      'mcp__notes__write_note_',
      'mcp__notes__stats',
      'mcp__notes__picture',
      'mcp__notes__whereami',
      'mcp__notes__slow',
      'mcp__eagerone__read_note',
      'mcp__eagerone__write_note_',
      'mcp__eagerone__stats',
      'mcp__eagerone__picture',
      'mcp__eagerone__whereami',
      'mcp__eagerone__slow',
    ])
  })

  test('failures become error strings, including startup timeouts and stderr', () => {
    assert.equal(conn.errors.length, 3, conn.errors.join('\n'))
    const broken = conn.errors.find((e) => e.startsWith('mcp server "broken" failed to start: '))
    assert.ok(broken)
    assert.match(broken, /command not found|ENOENT/)
    const crashy = conn.errors.find((e) => e.startsWith('mcp server "crashy" failed to start: '))
    assert.ok(crashy)
    assert.match(crashy, /missing config file/)
    const hangs = conn.errors.find((e) => e.startsWith('mcp server "hangs" failed to start: '))
    assert.ok(hangs)
    assert.match(hangs, /timed out after 4s/)
  })

  test('descriptions, schemas, deferral and classification', async () => {
    const read = byName(conn.tools, 'mcp__notes__read_note')
    assert.equal(read.description, '[mcp: notes] Read a note by id.')
    assert.equal((read.input_schema as Record<string, unknown>).$schema, undefined)
    assert.deepEqual(read.input_schema.required, ['id'])
    assert.ok(read.input_schema.properties?.$schema, 'a property named $schema survives')
    assert.equal(read.deferLoading, true)
    assert.equal(byName(conn.tools, 'mcp__eagerone__read_note').deferLoading, false)
    assert.equal((await read.classify({ id: 'a' }, ctx())).effect, 'read')
    const write = byName(conn.tools, 'mcp__notes__write_note_')
    const wc = await write.classify({ id: 'a', text: 'b' }, ctx())
    assert.equal(wc.effect, 'outward')
    assert.equal(wc.reason, 'mcp tool notes/write.note! (external effects unknown)')
    assert.equal((await byName(conn.tools, 'mcp__notes__picture').classify({}, ctx())).effect, 'destructive')
    assert.equal((await byName(conn.tools, 'mcp__notes__stats').classify({}, ctx())).effect, 'outward')
    assert.match(byName(conn.tools, 'mcp__notes__whereami').description, /^\[mcp: notes\] /)
  })

  test('calls tools: text (ansi stripped), errors, structured content, images', async () => {
    const r1 = await byName(conn.tools, 'mcp__notes__read_note').run({ id: 'n1' }, ctx())
    assert.equal(r1.content, 'note n1: hello')
    assert.equal(r1.isError, undefined)

    const r2 = await byName(conn.tools, 'mcp__notes__write_note_').run({ id: 'n2', text: 'x' }, ctx())
    assert.equal(r2.content, 'wrote n2')
    const r3 = await byName(conn.tools, 'mcp__notes__write_note_').run({ id: 'n2', text: 'x', fail: true }, ctx())
    assert.equal(r3.isError, true)
    assert.match(String(r3.content), /disk full/)

    const r4 = await byName(conn.tools, 'mcp__notes__stats').run({}, ctx())
    assert.deepEqual(JSON.parse(String(r4.content)), { notes: 3, words: 120 })

    const r5 = await byName(conn.tools, 'mcp__notes__picture').run({}, ctx())
    assert.ok(Array.isArray(r5.content))
    const blocks = r5.content as Array<{ type: string; text?: string; source?: { media_type: string } }>
    assert.deepEqual(blocks.map((b) => b.type), ['text', 'image', 'text', 'text'])
    assert.equal(blocks[1].source?.media_type, 'image/png')
    assert.match(blocks[2].text!, /file:\/\/\/notes\/a\.md/)
    assert.match(blocks[3].text!, /\[resource file:\/\/\/notes\/b\.md · text\/markdown\]\n# b/)
  })

  test('env is merged over process.env and cwd defaults to the root', async () => {
    const r = await byName(conn.tools, 'mcp__notes__whereami').run({}, ctx())
    const got = JSON.parse(String(r.content)) as { cwd: string; var: string }
    assert.equal(got.var, 'hello-env')
    assert.equal(realpathSync(got.cwd), root)
  })

  test('ctx.signal cancels a call in flight', async () => {
    const ac = new AbortController()
    const p = byName(conn.tools, 'mcp__notes__slow').run({ ms: 30_000 }, ctx(ac.signal))
    setTimeout(() => ac.abort(), 100)
    const r = await p
    assert.equal(r.isError, true)
    assert.match(String(r.content), /^Error: .*interrupted/)
  })

  test('close is idempotent and later calls fail cleanly', async () => {
    await conn.close()
    await conn.close()
    const r = await byName(conn.tools, 'mcp__notes__read_note').run({ id: 'x' }, ctx())
    assert.equal(r.isError, true)
    assert.match(String(r.content), /^Error: /)
    assert.match(String(r.content), /\nNext: /)
  })
})

test('connectMcp with no servers is a no-op', async () => {
  const c = await connectMcp({}, { root: tmpdir() })
  assert.deepEqual(c.tools, [])
  assert.deepEqual(c.errors, [])
  await c.close()
})
