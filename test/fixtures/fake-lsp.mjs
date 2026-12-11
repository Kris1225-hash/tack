// a tiny language server for tests: speaks just enough LSP. a line containing "BAD" is an
// error, `def NAME` lines are definitions, and every other mention of a defined name is a
// reference. it also asks the client for configuration and an applyEdit (which must be refused).
let buf = Buffer.alloc(0)
const docs = new Map()
const send = (msg) => {
  const body = Buffer.from(JSON.stringify({ jsonrpc: '2.0', ...msg }))
  process.stdout.write(`Content-Length: ${body.length}\r\n\r\n`)
  process.stdout.write(body)
}
let nextId = 1000
const pending = new Map()
const ask = (method, params) =>
  new Promise((resolve) => {
    const id = nextId++
    pending.set(id, resolve)
    send({ id, method, params })
  })

function diagnose(uri) {
  const lines = docs.get(uri).split('\n')
  const diagnostics = []
  lines.forEach((l, i) => {
    const c = l.indexOf('BAD')
    if (c >= 0) diagnostics.push({ range: { start: { line: i, character: c }, end: { line: i, character: c + 3 } }, severity: 1, message: 'BAD is not allowed here', source: 'fake' })
    const w = l.indexOf('WARN')
    if (w >= 0) diagnostics.push({ range: { start: { line: i, character: w }, end: { line: i, character: w + 4 } }, severity: 2, message: 'a warning\nwith a second line', source: 'fake' })
    if (l.includes('HINT')) diagnostics.push({ range: { start: { line: i, character: 0 }, end: { line: i, character: 1 } }, severity: 4, message: 'a hint' })
  })
  // a little later, like a real server
  setTimeout(() => send({ method: 'textDocument/publishDiagnostics', params: { uri, diagnostics } }), 30)
}

function at(uri, pos) {
  const line = docs.get(uri).split('\n')[pos.line] ?? ''
  const m = /[A-Za-z_]\w*/g
  let x
  while ((x = m.exec(line))) if (pos.character >= x.index && pos.character <= x.index + x[0].length) return x[0]
  return null
}

function where(name) {
  const out = []
  for (const [uri, text] of docs) {
    text.split('\n').forEach((l, i) => {
      const re = new RegExp(`\\b${name}\\b`, 'g')
      let x
      while ((x = re.exec(l))) out.push({ uri, range: { start: { line: i, character: x.index }, end: { line: i, character: x.index + name.length } }, def: l.startsWith(`def ${name}`) })
    })
  }
  return out
}

async function handle(msg) {
  if (msg.id !== undefined && !msg.method) {
    pending.get(msg.id)?.(msg.result ?? msg.error)
    pending.delete(msg.id)
    return
  }
  const { id, method, params } = msg
  switch (method) {
    case 'initialize': {
      const cfg = await ask('workspace/configuration', { items: [{ section: 'fake' }] })
      const edit = await ask('workspace/applyEdit', { edit: { changes: {} } })
      process.stderr.write(`config=${JSON.stringify(cfg)} applied=${JSON.stringify(edit)}\n`)
      globalThis.handshake = { cfg, edit }
      return send({ id, result: { capabilities: { textDocumentSync: 1, hoverProvider: true, definitionProvider: true, referencesProvider: true } } })
    }
    case 'textDocument/didOpen':
      docs.set(params.textDocument.uri, params.textDocument.text)
      return diagnose(params.textDocument.uri)
    case 'textDocument/didChange':
      docs.set(params.textDocument.uri, params.contentChanges[0].text)
      return diagnose(params.textDocument.uri)
    case 'textDocument/hover': {
      const name = at(params.textDocument.uri, params.position)
      if (name === 'handshake') return send({ id, result: { contents: { kind: 'plaintext', value: JSON.stringify(globalThis.handshake) } } })
      return send({ id, result: name ? { contents: { kind: 'markdown', value: '```go\nfunc ' + name + '() int\n```\n\ndocs for ' + name } } : null })
    }
    case 'textDocument/definition': {
      const name = at(params.textDocument.uri, params.position)
      const d = name ? where(name).filter((r) => r.def) : []
      return send({ id, result: d.map(({ uri, range }) => ({ uri, range })) })
    }
    case 'textDocument/references': {
      const name = at(params.textDocument.uri, params.position)
      return send({ id, result: name ? where(name).map(({ uri, range }) => ({ uri, range })) : [] })
    }
    case 'shutdown':
      return send({ id, result: null })
    case 'exit':
      return process.exit(0)
    default:
      if (id !== undefined) send({ id, result: null })
  }
}

process.stdin.on('data', (d) => {
  buf = Buffer.concat([buf, d])
  for (;;) {
    const sep = buf.indexOf('\r\n\r\n')
    if (sep < 0) return
    const len = Number(/content-length:\s*(\d+)/i.exec(buf.subarray(0, sep).toString())[1])
    if (buf.length < sep + 4 + len) return
    const body = buf.subarray(sep + 4, sep + 4 + len).toString()
    buf = buf.subarray(sep + 4 + len)
    void handle(JSON.parse(body))
  }
})
