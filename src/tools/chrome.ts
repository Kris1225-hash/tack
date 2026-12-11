// chrome for testing: find it, install it (`tack install-browser`), launch it with tack's own
// profile (never the user's chrome or its cookies), and talk to it over the devtools protocol.
import { spawn, execFileSync, type ChildProcess } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const VERSIONS_URL = 'https://googlechromelabs.github.io/chrome-for-testing/last-known-good-versions-with-downloads.json'

function platform(): string {
  if (process.platform === 'darwin') return process.arch === 'arm64' ? 'mac-arm64' : 'mac-x64'
  if (process.platform === 'linux') return 'linux64'
  return process.arch === 'x64' ? 'win64' : 'win32'
}

/** the executable inside an unpacked chrome-for-testing download */
function binaryIn(dir: string): string | null {
  const p = platform()
  const candidates = p.startsWith('mac')
    ? [join(dir, `chrome-${p}`, 'Google Chrome for Testing.app', 'Contents', 'MacOS', 'Google Chrome for Testing')]
    : p === 'linux64'
      ? [join(dir, 'chrome-linux64', 'chrome')]
      : [join(dir, `chrome-${p}`, 'chrome.exe')]
  return candidates.find((c) => existsSync(c)) ?? null
}

/** chrome for testing from tack's own install, or a configured path. never the user's everyday chrome */
export function findChrome(dataDir: string, configured?: string): string | null {
  if (configured) return existsSync(configured) ? configured : null
  const base = join(dataDir, 'browser')
  try {
    const current = readFileSync(join(base, 'current'), 'utf8').trim()
    if (current && existsSync(current)) return current
  } catch {}
  // puppeteer's cache holds the same chrome-for-testing builds
  const pup = join(process.env.HOME ?? '', '.cache', 'puppeteer', 'chrome')
  try {
    for (const d of readdirSync(pup).sort().reverse()) {
      const b = binaryIn(join(pup, d))
      if (b) return b
    }
  } catch {}
  return null
}

/** download the current stable chrome for testing into dataDir/browser. rate-capped, since it's ~150 MB */
export async function installChrome(dataDir: string, log: (s: string) => void, rate = '50M'): Promise<string> {
  const res = await fetch(VERSIONS_URL)
  if (!res.ok) throw new Error(`couldn't read the chrome-for-testing version list (${res.status})`)
  const data = (await res.json()) as { channels: Record<string, { version: string; downloads: { chrome?: { platform: string; url: string }[] } }> }
  const stable = data.channels.Stable
  const dl = stable?.downloads.chrome?.find((d) => d.platform === platform())
  if (!dl) throw new Error(`no chrome-for-testing build for ${platform()}`)
  const base = join(dataDir, 'browser')
  const dir = join(base, `chrome-${stable.version}`)
  const have = binaryIn(dir)
  if (have) {
    writeFileSync(join(base, 'current'), have + '\n')
    log(`chrome for testing ${stable.version} is already installed`)
    return have
  }
  mkdirSync(dir, { recursive: true })
  const zip = join(base, `chrome-${stable.version}.zip`)
  log(`downloading chrome for testing ${stable.version} (${platform()}) from ${new URL(dl.url).host}, capped at ${rate}/s…`)
  execFileSync('curl', ['-fL', '--limit-rate', rate, '--retry', '2', '-o', zip, dl.url], { stdio: ['ignore', 'ignore', 'inherit'] })
  log('unpacking…')
  try {
    if (process.platform === 'darwin') execFileSync('ditto', ['-x', '-k', zip, dir])
    else execFileSync('unzip', ['-q', '-o', zip, '-d', dir])
  } finally {
    rmSync(zip, { force: true })
  }
  const bin = binaryIn(dir)
  if (!bin) throw new Error(`unpacked ${zip}, but found no chrome binary in ${dir}`)
  writeFileSync(join(base, 'current'), bin + '\n')
  log(`installed: ${bin}`)
  return bin
}

/** a chrome devtools protocol connection (browser target, flattened sessions) */
export class Cdp {
  #ws: WebSocket
  #next = 1
  #pending = new Map<number, { resolve(v: any): void; reject(e: Error): void; method: string }>()
  #handlers = new Set<(method: string, params: any, sessionId?: string) => void>()
  closed: string | null = null

  private constructor(ws: WebSocket) {
    this.#ws = ws
    ws.addEventListener('message', (ev) => {
      let msg: any
      try {
        msg = JSON.parse(String(ev.data))
      } catch {
        return
      }
      if (msg.id !== undefined) {
        const p = this.#pending.get(msg.id)
        if (!p) return
        this.#pending.delete(msg.id)
        if (msg.error) p.reject(new Error(`${p.method}: ${msg.error.message}`))
        else p.resolve(msg.result)
      } else if (msg.method) {
        for (const h of this.#handlers) h(msg.method, msg.params, msg.sessionId)
      }
    })
    ws.addEventListener('close', () => {
      this.closed = 'the browser connection closed'
      for (const p of this.#pending.values()) p.reject(new Error(this.closed))
      this.#pending.clear()
    })
  }

  static connect(url: string): Promise<Cdp> {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(url)
      ws.addEventListener('open', () => resolve(new Cdp(ws)), { once: true })
      ws.addEventListener('error', () => reject(new Error(`couldn't connect to chrome at ${url}`)), { once: true })
    })
  }

  send(method: string, params: Record<string, unknown> = {}, sessionId?: string, timeoutMs = 30_000): Promise<any> {
    if (this.closed) return Promise.reject(new Error(this.closed))
    const id = this.#next++
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => {
        this.#pending.delete(id)
        reject(new Error(`${method} timed out after ${Math.round(timeoutMs / 1000)}s`))
      }, timeoutMs)
      this.#pending.set(id, {
        method,
        resolve: (v) => (clearTimeout(t), resolve(v)),
        reject: (e) => (clearTimeout(t), reject(e)),
      })
      this.#ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }))
    })
  }

  on(h: (method: string, params: any, sessionId?: string) => void): () => void {
    this.#handlers.add(h)
    return () => this.#handlers.delete(h)
  }

  /** resolves with the first matching event's params, or null on timeout */
  waitFor(method: string, sessionId: string | undefined, timeoutMs: number, pred: (p: any) => boolean = () => true): Promise<any | null> {
    return new Promise((resolve) => {
      const off = this.on((m, p, s) => {
        if (m === method && (!sessionId || s === sessionId) && pred(p)) {
          off()
          clearTimeout(t)
          resolve(p)
        }
      })
      const t = setTimeout(() => {
        off()
        resolve(null)
      }, timeoutMs)
    })
  }

  close(): void {
    try {
      this.#ws.close()
    } catch {}
  }
}

export interface LaunchedChrome {
  proc: ChildProcess
  cdp: Cdp
}

/** start chrome on its own profile with devtools on a free port, and connect */
export async function launchChrome(bin: string, profileDir: string, opts: { headless: boolean }): Promise<LaunchedChrome> {
  mkdirSync(profileDir, { recursive: true })
  const portFile = join(profileDir, 'DevToolsActivePort')
  rmSync(portFile, { force: true })
  const args = [
    `--user-data-dir=${profileDir}`,
    '--remote-debugging-port=0',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-sync',
    '--disable-extensions',
    '--disable-background-networking',
    '--disable-component-update',
    '--disable-default-apps',
    '--disable-features=Translate,MediaRouter,OptimizationHints',
    // keep chrome away from the macOS keychain and the user's password stores
    '--password-store=basic',
    '--use-mock-keychain',
    '--window-size=1280,900',
    ...(opts.headless ? ['--headless=new', '--hide-scrollbars', '--mute-audio'] : []),
    'about:blank',
  ]
  const proc = spawn(bin, args, { stdio: ['ignore', 'ignore', 'pipe'], detached: false })
  let stderr = ''
  proc.stderr!.on('data', (d: Buffer) => (stderr = (stderr + d.toString()).slice(-3000)))
  const deadline = Date.now() + 20_000
  let ws: string | null = null
  while (Date.now() < deadline) {
    if (proc.exitCode !== null) throw new Error(`chrome exited at startup (${proc.exitCode}): ${stderr.trim().split('\n').slice(-3).join(' | ')}`)
    try {
      const [port, path] = readFileSync(portFile, 'utf8').trim().split('\n')
      if (port && path) {
        ws = `ws://127.0.0.1:${port}${path}`
        break
      }
    } catch {}
    await new Promise((r) => setTimeout(r, 100))
  }
  if (!ws) {
    proc.kill('SIGKILL')
    throw new Error(`chrome didn't open its devtools port within 20s: ${stderr.trim().split('\n').slice(-3).join(' | ')}`)
  }
  const cdp = await Cdp.connect(ws)
  return { proc, cdp }
}
