// a tiny local stand-in for the messages api (sse), so the real cli can be driven end to end
// offline: point ANTHROPIC_BASE_URL at it. each request gets the next scripted reply.
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'

export type FakeReply =
  | { text: string; chunk?: number; stop?: string }
  | { status: number; body: unknown }
  | ((req: { body: any }) => FakeReply)

export interface FakeApi {
  url: string
  requests: any[]
  close(): Promise<void>
}

function sse(res: ServerResponse, event: string, data: unknown): void {
  res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`)
}

export async function startFakeApi(script: FakeReply[]): Promise<FakeApi> {
  const queue = [...script]
  const requests: any[] = []
  let n = 0
  const server: Server = createServer((req: IncomingMessage, res: ServerResponse) => {
    let raw = ''
    req.setEncoding('utf8')
    req.on('data', (c: string) => (raw += c))
    req.on('end', () => {
      let body: any = null
      try {
        body = JSON.parse(raw)
      } catch {
        /* not json */
      }
      requests.push(body)
      let next = queue.shift() ?? { text: 'ok' }
      while (typeof next === 'function') next = next({ body })
      const reply = next
      if ('status' in reply) {
        res.writeHead(reply.status, { 'content-type': 'application/json', 'request-id': `req_${n}` })
        res.end(JSON.stringify(reply.body))
        return
      }
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', 'request-id': `req_${n}` })
      const id = `msg_fake_${++n}`
      const model = body?.model ?? 'claude-haiku-5-5'
      sse(res, 'message_start', { type: 'message_start', message: { id, type: 'message', role: 'assistant', model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 10, output_tokens: 1 } } })
      sse(res, 'content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } })
      const chunk = reply.chunk ?? 100
      for (let i = 0; i < reply.text.length; i += chunk) {
        sse(res, 'content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: reply.text.slice(i, i + chunk) } })
      }
      sse(res, 'content_block_stop', { type: 'content_block_stop', index: 0 })
      sse(res, 'message_delta', { type: 'message_delta', delta: { stop_reason: reply.stop ?? 'end_turn', stop_sequence: null }, usage: { output_tokens: 5 } })
      sse(res, 'message_stop', { type: 'message_stop' })
      res.end()
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address() as AddressInfo
  return {
    url: `http://127.0.0.1:${port}`,
    requests,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections?.()
        server.close(() => resolve())
      }),
  }
}
