// a tiny stdio mcp server for test/mcp.test.ts. modes (argv[2]):
//   (none)  normal server with a handful of tools, listed two per page
//   crash   writes to stderr and exits before speaking mcp
import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js'

if (process.argv[2] === 'crash') {
  process.stderr.write('fixture: missing config file /nope.json\n')
  process.exit(3)
}

// 1x1 transparent png
const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg=='

const TOOLS = [
  {
    name: 'read_note',
    description: 'Read a note by id.',
    inputSchema: {
      $schema: 'http://json-schema.org/draft-07/schema#',
      type: 'object',
      properties: { id: { type: 'string', description: 'note id' }, $schema: { type: 'string' } },
      required: ['id'],
    },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'write.note!',
    description: 'Write a note.',
    inputSchema: { type: 'object', properties: { id: { type: 'string' }, text: { type: 'string' }, fail: { type: 'boolean' } }, required: ['id', 'text'] },
  },
  {
    name: 'stats',
    description: 'Structured-only output.',
    inputSchema: { type: 'object', properties: {} },
    annotations: { openWorldHint: true },
  },
  {
    name: 'picture',
    description: 'Returns an image and a resource link.',
    inputSchema: { type: 'object', properties: {} },
    annotations: { destructiveHint: true },
  },
  {
    name: 'whereami',
    description: '',
    inputSchema: { type: 'object', properties: {} },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'slow',
    description: 'Takes forever unless cancelled.',
    inputSchema: { type: 'object', properties: { ms: { type: 'number' } } },
    annotations: { readOnlyHint: true },
  },
]

const server = new Server({ name: 'fixture', version: '1.0.0' }, { capabilities: { tools: {} } })

server.setRequestHandler(ListToolsRequestSchema, async (req) => {
  const start = req.params?.cursor ? Number(req.params.cursor) : 0
  const page = TOOLS.slice(start, start + 2)
  const next = start + 2 < TOOLS.length ? String(start + 2) : undefined
  return { tools: page, ...(next ? { nextCursor: next } : {}) }
})

server.setRequestHandler(CallToolRequestSchema, async (req, extra) => {
  const args = (req.params.arguments ?? {}) as Record<string, unknown>
  switch (req.params.name) {
    case 'read_note':
      return { content: [{ type: 'text', text: `\x1b[31mnote ${String(args.id)}\x1b[0m: hello` }] }
    case 'write.note!':
      if (args.fail) return { isError: true, content: [{ type: 'text', text: `cannot write ${String(args.id)}: disk full` }] }
      return { content: [{ type: 'text', text: `wrote ${String(args.id)}` }] }
    case 'stats':
      return { content: [], structuredContent: { notes: 3, words: 120 } }
    case 'picture':
      return {
        content: [
          { type: 'text', text: 'here it is' },
          { type: 'image', data: PNG, mimeType: 'image/png' },
          { type: 'resource_link', uri: 'file:///notes/a.md', name: 'a.md', mimeType: 'text/markdown' },
          { type: 'resource', resource: { uri: 'file:///notes/b.md', mimeType: 'text/markdown', text: '# b' } },
        ],
      }
    case 'whereami':
      return { content: [{ type: 'text', text: JSON.stringify({ cwd: process.cwd(), var: process.env.FIXTURE_VAR ?? null }) }] }
    case 'slow':
      await new Promise<void>((resolve) => {
        const t = setTimeout(resolve, Number(args.ms ?? 60_000))
        extra.signal.addEventListener('abort', () => {
          clearTimeout(t)
          resolve()
        })
      })
      return { content: [{ type: 'text', text: 'done' }] }
    default:
      return { isError: true, content: [{ type: 'text', text: `unknown tool ${req.params.name}` }] }
  }
})

await server.connect(new StdioServerTransport())
