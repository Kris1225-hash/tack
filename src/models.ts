// which models this credential can use, and which of them run in fast mode.
// the models api lists what the key can see; fast mode isn't in its capabilities, so it's
// probed with a 1-token request per candidate (a 400 costs nothing, a success ~1 token).
// results are cached per credential fingerprint (a hash, never the key itself) for a day.
import Anthropic from '@anthropic-ai/sdk'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'

export interface ModelEntry {
  id: string
  displayName: string
  contextWindow: number | null
  maxOutput: number | null
  lifecycle: string
  /** true = fast mode works for this credential, false = it doesn't, null = not probed / unknown */
  fast: boolean | null
}

export interface ModelCatalog {
  fingerprint: string
  at: number
  models: ModelEntry[]
}

/** models documented to offer fast mode (opus 5 is a research preview behind a beta + access) */
const FAST_CANDIDATES = /^claude-(opus-5-5|fable-5-2|mythos-5-2|opus-5)$/
const FAST_BETA: Record<string, string> = { 'claude-opus-5': 'fast-mode-2026-02-01' }

export function credentialFingerprint(client: Anthropic): string {
  const c = client as unknown as { apiKey?: string | null; authToken?: string | null; baseURL?: string }
  const secret = c.apiKey ?? c.authToken ?? process.env.ANTHROPIC_PROFILE ?? 'default-profile'
  return createHash('sha256').update(`${c.baseURL ?? ''}\n${secret}`).digest('hex').slice(0, 16)
}

/** "api key" when the client authenticates with an api key, else the kind of credential */
export function credentialKind(client: Anthropic): 'api_key' | 'oauth' | 'other' {
  const c = client as unknown as { apiKey?: string | null; authToken?: string | null }
  if (c.apiKey) return 'api_key'
  if (c.authToken) return 'oauth'
  return 'other'
}

async function probeFast(client: Anthropic, model: string): Promise<boolean | null> {
  const beta = FAST_BETA[model]
  const params = { model, max_tokens: 1, speed: 'fast', messages: [{ role: 'user', content: 'hi' }] }
  try {
    const res = beta
      ? await client.beta.messages.create({ ...params, betas: [beta] } as never, { maxRetries: 0, timeout: 20_000 })
      : await client.messages.create(params as never, { maxRetries: 0, timeout: 20_000 })
    const speed = (res as { usage?: { speed?: string } }).usage?.speed
    return speed === undefined ? true : speed === 'fast'
  } catch (err) {
    if (err instanceof Anthropic.APIError && [400, 403, 404].includes(err.status ?? 0)) return false
    // no access shows up as a 429 with a zero limit ("rate limit of 0 fast mode input tokens")
    if (err instanceof Anthropic.RateLimitError && /rate limit of 0\b/i.test(err.message)) return false
    return null // network trouble, rate limits: don't record a verdict
  }
}

export async function discoverModels(
  client: Anthropic,
  opts: { cacheFile: string; ttlMs?: number; probeFast?: boolean; refresh?: boolean },
): Promise<ModelCatalog> {
  const fingerprint = credentialFingerprint(client)
  const ttl = opts.ttlMs ?? 24 * 3600_000
  if (!opts.refresh && existsSync(opts.cacheFile)) {
    try {
      const cached = JSON.parse(readFileSync(opts.cacheFile, 'utf8')) as ModelCatalog
      if (cached.fingerprint === fingerprint && Date.now() - cached.at < ttl && cached.models?.length) return cached
    } catch {
      /* rebuild */
    }
  }
  const models: ModelEntry[] = []
  for await (const m of client.models.list()) {
    const info = m as unknown as { id: string; display_name?: string; max_input_tokens?: number; max_tokens?: number; lifecycle?: string }
    if (info.lifecycle === 'retired') continue
    models.push({
      id: info.id,
      displayName: info.display_name ?? info.id,
      contextWindow: info.max_input_tokens ?? null,
      maxOutput: info.max_tokens ?? null,
      lifecycle: info.lifecycle ?? 'active',
      fast: FAST_CANDIDATES.test(info.id) ? null : false,
    })
  }
  if (opts.probeFast !== false) {
    await Promise.all(models.filter((m) => m.fast === null).map(async (m) => (m.fast = await probeFast(client, m.id))))
  }
  const catalog: ModelCatalog = { fingerprint, at: Date.now(), models }
  try {
    mkdirSync(dirname(opts.cacheFile), { recursive: true })
    writeFileSync(opts.cacheFile, JSON.stringify(catalog, null, 2), { mode: 0o600 })
  } catch {
    /* a cache, not a requirement */
  }
  return catalog
}

/** for pickers: by family (most capable first), newest version first within a family; deprecated last */
export function sortModels(models: ModelEntry[]): ModelEntry[] {
  const family = (id: string) => (/mythos/.test(id) ? 0 : /fable/.test(id) ? 1 : /opus/.test(id) ? 2 : /sonnet/.test(id) ? 3 : /haiku/.test(id) ? 4 : 5)
  // "claude-opus-5-5" -> 5.5, "claude-opus-4-5-20251101" -> 4.5, "claude-opus-5" -> 5
  const version = (id: string) => {
    const m = /-(\d+)(?:-(\d{1,2}))?(?:-\d{8})?$/.exec(id)
    return m ? Number(m[1]) + (m[2] ? Number(m[2]) / 100 : 0) : 0
  }
  return [...models].sort((a, b) => {
    if ((a.lifecycle === 'deprecated') !== (b.lifecycle === 'deprecated')) return a.lifecycle === 'deprecated' ? 1 : -1
    return family(a.id) - family(b.id) || version(b.id) - version(a.id) || a.id.localeCompare(b.id)
  })
}
