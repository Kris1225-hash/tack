// what does every request cost? builds the real first request (fake model), then asks
// count_tokens. usage: node scripts/measure-tokens.ts <workspace> <scratch data dir>  (needs a key)
import Anthropic from '@anthropic-ai/sdk'
import { createRuntime } from '../src/runtime.ts'
import { FakeClient, msg, text } from '../test/helpers/fake-client.ts'
const ws = process.argv[2]
const fake = new FakeClient([msg([text('ok')])])
const ui: any = { interactive: false, approve: async () => ({ kind: 'deny' }), ask: async () => null }
const rt = await createRuntime({ cwd: ws, ui, client: fake as never, overrides: { dataDir: process.argv[3] }, noMcp: true })
await rt.send('hi')
await rt.close()
const req: any = fake.requests[0]
const client = new Anthropic()
const count = async (label: string, tools: unknown[], msgs: unknown[]) => {
  const r = await client.beta.messages.countTokens({ model: 'claude-opus-5-5', system: req.system, tools: tools as never, messages: msgs as never, betas: req.betas } as never)
  console.log(label.padEnd(44), r.input_tokens)
}
const hi = [{ role: 'user', content: 'hi' }]
const names = (req.tools as any[]).map((t) => `${t.name}${t.defer_loading ? '*' : ''}`)
console.log('tools:', names.join(' '))
const without = (xs: string[]) => req.tools.filter((t: any) => !xs.includes(t.name))
await count('system only', [], hi)
await count('all tools', req.tools, hi)
await count('all tools minus browser/app/code', without(['browser', 'app', 'code']), hi)
await count('all tools + preamble (real first request)', req.tools, req.messages)
await count('minus code only', without(['code']), hi)
await count('minus browser+app only', without(['browser', 'app']), hi)
