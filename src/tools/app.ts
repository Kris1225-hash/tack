// `app`: build, launch and drive the user's own mac and ios apps. builds go through xcodebuild
// (long ones become background jobs, like bash), ios apps run in a simulator via simctl, and
// the ui is read and driven through the accessibility api by a small swift helper, so the
// model works from text ([4] button "Save") and asks for screenshots only when layout matters.
import { execFile, execFileSync, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, openSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { basename, dirname, extname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { lineDelta, pageText, renderAx, type AxNode } from './ax.ts'
import { displayPath, isInside, resolvePath } from './paths.ts'
import type { ProcessManager } from './shell.ts'
import type { Classification, ToolContext, ToolResult, ToolSpec } from '../types.ts'

type Action = 'build' | 'launch' | 'snapshot' | 'tap' | 'type' | 'swipe' | 'press' | 'screenshot' | 'stop'

interface AppInput {
  action: Action
  platform?: 'ios' | 'macos'
  path?: string
  scheme?: string
  app?: string
  device?: string
  ref?: number
  text?: string
  key?: string
  direction?: 'up' | 'down' | 'left' | 'right'
  find?: string
}

const err = (what: string, next: string): ToolResult => ({ isError: true, content: `Error: ${what}\nNext: ${next}` })

function run(cmd: string, args: string[], opts: { timeout?: number; cwd?: string } = {}): Promise<{ code: number; out: string; errOut: string }> {
  return new Promise((resolve) => {
    execFile(cmd, args, { timeout: opts.timeout ?? 60_000, maxBuffer: 64 << 20, cwd: opts.cwd, encoding: 'utf8' }, (e, stdout, stderr) => {
      resolve({ code: e ? ((e as { code?: number }).code ?? 1) : 0, out: String(stdout ?? ''), errOut: String(stderr ?? '') })
    })
  })
}

const PERMISSION = 'tack needs the Accessibility permission to read or drive app UIs: System Settings → Privacy & Security → Accessibility → turn on the terminal tack runs in (then restart it)'

interface Running {
  platform: 'ios' | 'macos'
  app: string
  bundleId: string
  pid: number
  /** simulator udid + name (ios) */
  udid?: string
  device?: string
  /** stdout/stderr of a mac app we started */
  log?: string
}

export class AppSession {
  readonly root: string
  readonly dataDir: string
  readonly scratchDir: string
  readonly derived: string
  current: Running | null = null
  #helper: string | null = null
  #refs = new Map<number, { path: string; role: string; name: string }>()
  #lines: string[] = []

  constructor(opts: { root: string; dataDir: string; scratchDir: string }) {
    this.root = opts.root
    this.dataDir = opts.dataDir
    this.scratchDir = opts.scratchDir
    this.derived = join(opts.dataDir, 'xcode', createHash('sha256').update(opts.root).digest('hex').slice(0, 12))
  }

  /** compile the swift helper once per source version */
  async helper(): Promise<string> {
    if (this.#helper) return this.#helper
    const src = join(dirname(fileURLToPath(import.meta.url)), 'ax-helper.swift')
    const hash = createHash('sha256').update(readFileSync(src)).digest('hex').slice(0, 10)
    const bin = join(this.dataDir, 'bin', `tack-ax-${hash}`)
    if (!existsSync(bin)) {
      mkdirSync(dirname(bin), { recursive: true })
      const r = await run('xcrun', ['swiftc', '-O', '-o', bin, src], { timeout: 180_000 })
      if (r.code !== 0) throw new Error(`couldn't compile the accessibility helper: ${r.errOut.trim().split('\n').slice(-3).join(' | ')}`)
    }
    this.#helper = bin
    return bin
  }

  async ax(args: string[]): Promise<any> {
    const r = await run(await this.helper(), args, { timeout: 30_000 })
    let j: any
    try {
      j = JSON.parse(r.out.trim().split('\n').pop() ?? '')
    } catch {
      throw new Error(`the accessibility helper failed: ${(r.errOut || r.out).trim().slice(0, 300)}`)
    }
    if (j.error) throw new Error(j.error === 'no Accessibility permission' ? PERMISSION : j.error)
    return j
  }

  /** the process whose ui we read: the app itself on mac, the Simulator app for ios */
  async uiPid(): Promise<number> {
    const c = this.current!
    if (c.platform === 'macos') return c.pid
    const pid = await simHostPid()
    if (pid) return pid
    if (!(await simHostApp())) {
      throw new Error("tack can't find the app that shows simulator windows (Simulator.app, or DeviceHub.app from Xcode 27), and it reads an iOS app's ui through that window, so snapshot, tap, type and swipe can't reach iOS apps here. screenshot still works")
    }
    throw new Error("the simulator window isn't open (DeviceHub / Simulator isn't running), so the iOS ui can't be read: launch again")
  }

  /** AX json → AxNode, keeping only the device window for ios */
  async tree(): Promise<{ root: AxNode; complete: boolean }> {
    const j = await this.ax(['tree', String(await this.uiPid())])
    const conv = (n: any): AxNode => {
      const raw = String(n.role ?? 'AXUnknown').replace(/^AX/, '')
      let role = raw.toLowerCase()
      const sub = String(n.subrole ?? '')
      if (role === 'group' && !n.title && !n.desc) role = 'generic'
      if (role === 'statictext') role = 'statictext'
      if (sub === 'AXSecureTextField') role = 'securetextfield'
      if (sub === 'AXSwitch') role = 'switch'
      if (role === 'menubar' || role === 'menubaritem') role = 'ignored-menubar'
      const name = n.title ?? n.desc ?? (role === 'statictext' ? n.value : undefined) ?? n.id
      return {
        id: n.path,
        role,
        name,
        value: role === 'statictext' ? undefined : n.value,
        props: { disabled: n.disabled, focused: n.focused, selected: n.selected, checked: role === 'checkbox' || role === 'switch' ? n.value === '1' : undefined },
        handle: { path: n.path, frame: n.frame },
        children: (n.children ?? []).filter((c: any) => !/^AXMenuBar/.test(c.role ?? '')).map(conv),
      }
    }
    let root = conv(j.tree)
    if (this.current?.platform === 'ios') {
      // the Simulator window titled with the device name holds the app
      const win = root.children.find((c) => c.role === 'window' && (!this.current?.device || String(c.name ?? '').includes(this.current.device))) ?? root.children.find((c) => c.role === 'window')
      if (win) root = win
    }
    return { root, complete: !!j.complete }
  }

  async lines(): Promise<{ lines: string[]; complete: boolean }> {
    const { root, complete } = await this.tree()
    const seen = new Map<string, number>()
    this.#refs.clear()
    let next = 1
    const lines = renderAx(root, {
      ref: (n) => {
        const h = n.handle as { path: string }
        let r = seen.get(h.path)
        if (!r) {
          r = next++
          seen.set(h.path, r)
          this.#refs.set(r, { path: h.path, role: n.role, name: String(n.name ?? '') })
        }
        return r
      },
    })
    return { lines, complete }
  }

  ref(n: number | undefined): { path: string; role: string; name: string } | string {
    if (!this.current) return 'no app is running; launch one first'
    if (!n) return 'pass ref, a number from the latest snapshot'
    return this.#refs.get(n) ?? `there's no ref [${n}] in the latest snapshot`
  }

  get lastLines(): string[] {
    return this.#lines
  }
  set lastLines(l: string[]) {
    this.#lines = l
  }
}

// ---------------------------------------------------------------- xcode bits

/** what to build: a workspace, a project, or a swift package directory */
export function findProject(dir: string): { kind: 'workspace' | 'project' | 'package'; path: string } | null {
  if (/\.xcworkspace$/.test(dir)) return { kind: 'workspace', path: dir }
  if (/\.xcodeproj$/.test(dir)) return { kind: 'project', path: dir }
  if (basename(dir) === 'Package.swift') return { kind: 'package', path: dirname(dir) }
  let ents: string[] = []
  try {
    ents = readdirSync(dir)
  } catch {
    return null
  }
  const ws = ents.find((e) => e.endsWith('.xcworkspace'))
  if (ws) return { kind: 'workspace', path: join(dir, ws) }
  const proj = ents.find((e) => e.endsWith('.xcodeproj'))
  if (proj) return { kind: 'project', path: join(dir, proj) }
  if (ents.includes('Package.swift')) return { kind: 'package', path: dir }
  // one level down (App/, ios/)
  for (const e of ents) {
    if (e.startsWith('.') || e === 'node_modules') continue
    const p = join(dir, e)
    try {
      if (!statSync(p).isDirectory()) continue
      const sub = readdirSync(p)
      const x = sub.find((s) => s.endsWith('.xcworkspace')) ?? sub.find((s) => s.endsWith('.xcodeproj'))
      if (x) return { kind: x.endsWith('.xcworkspace') ? 'workspace' : 'project', path: join(p, x) }
    } catch {}
  }
  return null
}

/** newest .app the last build produced for a platform */
export function builtApp(derived: string, platform: 'ios' | 'macos'): string | null {
  const products = join(derived, 'Build', 'Products')
  let best: { path: string; mtime: number } | null = null
  try {
    for (const d of readdirSync(products)) {
      const sim = d.endsWith('-iphonesimulator')
      if (platform === 'ios' ? !sim : sim || d.endsWith('-iphoneos')) continue
      for (const a of readdirSync(join(products, d))) {
        if (!a.endsWith('.app')) continue
        const p = join(products, d, a)
        const m = statSync(p).mtimeMs
        if (!best || m > best.mtime) best = { path: p, mtime: m }
      }
    }
  } catch {}
  return best?.path ?? null
}

interface SimDevice {
  udid: string
  name: string
  state: string
  runtime: string
}

async function simDevices(): Promise<SimDevice[]> {
  const r = await run('xcrun', ['simctl', 'list', 'devices', 'available', '-j'])
  const j = JSON.parse(r.out) as { devices: Record<string, { udid: string; name: string; state: string }[]> }
  const out: SimDevice[] = []
  for (const [runtime, devs] of Object.entries(j.devices)) {
    const m = /SimRuntime\.iOS-(\d+)-(\d+)(-.+)?$/.exec(runtime)
    if (!m) continue
    // runtimes made for one device (iOS-27-2-iPhone19-4) hold unusual hardware: foldables, two displays
    for (const d of devs) out.push({ ...d, runtime: `iOS ${m[1]}.${m[2]}`, special: !!m[3] } as SimDevice)
  }
  return out
}

/** the simulator to use when none is named: a booted plain iPhone, else the newest plain iPhone Pro / iPhone */
export function pickDevice(devs: SimDevice[]): SimDevice | undefined {
  const plain = (d: SimDevice) => !(d as { special?: boolean }).special && /^iPhone \d+( Pro)?$/.test(d.name)
  const ver = (d: SimDevice) => d.runtime.replace(/^iOS /, '').split('.').map(Number)
  const newest = (a: SimDevice, b: SimDevice) => {
    const [x, y] = [ver(a), ver(b)]
    return y[0] - x[0] || y[1] - x[1] || Number(/\d+/.exec(b.name)?.[0] ?? 0) - Number(/\d+/.exec(a.name)?.[0] ?? 0) || Number(/Pro$/.test(b.name)) - Number(/Pro$/.test(a.name))
  }
  return devs.filter((d) => d.state === 'Booted' && plain(d)).sort(newest)[0] ?? devs.filter(plain).sort(newest)[0] ?? devs.filter((d) => /iPhone/.test(d.name)).sort(newest)[0]
}

/** the app that shows simulator windows: Simulator.app up to Xcode 26, DeviceHub.app (com.apple.dt.Devices) from Xcode 27 */
const SIM_HOSTS = [
  { process: 'DeviceHub', path: (dev: string) => join(dirname(dev), 'Applications', 'DeviceHub.app') },
  { process: 'Simulator', path: (dev: string) => join(dev, 'Applications', 'Simulator.app') },
]

async function simHostApp(): Promise<{ process: string; path: string } | null> {
  const dev = (await run('xcode-select', ['-p'])).out.trim()
  for (const h of SIM_HOSTS) if (existsSync(h.path(dev))) return { process: h.process, path: h.path(dev) }
  return null
}

/** the running simulator host's pid, or 0 */
async function simHostPid(): Promise<number> {
  for (const h of SIM_HOSTS) {
    const pid = Number((await run('pgrep', ['-x', h.process])).out.trim().split('\n')[0])
    if (pid) return pid
  }
  return 0
}

/** it lives inside Xcode, where launch services may not look, so it's opened by path */
async function openSimulator(udid: string): Promise<void> {
  const host = await simHostApp()
  if (!host) return
  await run('open', [host.path, '--args', '-CurrentDeviceUDID', udid])
  for (let i = 0; i < 40; i++) {
    if (await simHostPid()) return
    await new Promise((r) => setTimeout(r, 250))
  }
}

function bundleInfo(app: string): { id: string; exe: string } {
  const plist = existsSync(join(app, 'Contents', 'Info.plist')) ? join(app, 'Contents', 'Info.plist') : join(app, 'Info.plist')
  const get = (k: string) => execFileSync('plutil', ['-extract', k, 'raw', '-o', '-', plist], { encoding: 'utf8' }).trim()
  return { id: get('CFBundleIdentifier'), exe: get('CFBundleExecutable') }
}

const DIRS = { up: [0, -1], down: [0, 1], left: [-1, 0], right: [1, 0] } as const

export function appTool(session: AppSession, procs: ProcessManager): ToolSpec<AppInput> {
  const ours = (p: string) => isInside(session.root, p) || isInside(session.derived, p) || isInside(session.scratchDir, p)

  const report = async (full: boolean, find?: string, notes: string[] = []): Promise<ToolResult> => {
    // let the ui react before reading it
    await new Promise((r) => setTimeout(r, 400))
    const { lines, complete } = await session.lines()
    const prev = session.lastLines
    session.lastLines = lines
    const c = session.current!
    const head = `${c.bundleId} (${c.platform === 'ios' ? `${c.device}, ` : ''}pid ${c.pid})`
    if (!complete) notes.push('the ui tree is very large and was cut short; use find to search it')
    let body: string
    if (full || !prev.length) {
      const t = pageText(lines, { find })
      if (t.note) notes.push(t.note)
      body = t.text
    } else {
      const d = lineDelta(prev, lines)
      body = !d.added.length && !d.removed ? '(no visible change)' : `changed: +${d.added.length} lines, -${d.removed} lines\n${d.added.slice(0, 60).join('\n')}`
    }
    return { content: [head, body, ...notes.map((n) => `note: ${n}`)].join('\n') }
  }

  return {
    name: 'app',
    description: `Build and drive the user's own Mac and iOS apps.
- build {platform, scheme?, path?}: xcodebuild for the iOS simulator or macOS. Long builds move to the background like bash.
- launch {platform, app?, device?}: install and start the last build (or an .app path) in a simulator, booting it if needed, or on this Mac.
- snapshot {find?}: the running app's accessibility tree with refs: [4] button "Save". tap {ref} | type {text, ref?} | swipe {direction, ref?} | press {key}: returns what changed.
- screenshot (when layout matters), stop.
Reading or driving the UI needs the Accessibility permission for the terminal; simulator screenshots work without it.`,
    input_schema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['build', 'launch', 'snapshot', 'tap', 'type', 'swipe', 'press', 'screenshot', 'stop'] },
        platform: { type: 'string', enum: ['ios', 'macos'] },
        path: { type: 'string', description: 'project, workspace or package directory (default: found in the workspace)' },
        scheme: { type: 'string' },
        app: { type: 'string', description: 'an .app path (default: the last build)' },
        device: { type: 'string', description: 'simulator name or udid (default: a booted or the newest iPhone)' },
        ref: { type: 'integer' },
        text: { type: 'string' },
        key: { type: 'string' },
        direction: { type: 'string', enum: ['up', 'down', 'left', 'right'] },
        find: { type: 'string' },
      },
      required: ['action'],
      additionalProperties: false,
    },

    summarize(i) {
      if (i.action === 'build') return `app build ${i.platform ?? ''}${i.scheme ? ` ${i.scheme}` : ''}`
      if (i.action === 'launch') return `app launch ${i.platform ?? ''}${i.app ? ` ${basename(i.app)}` : ''}`
      if (i.action === 'type') return `app type ${JSON.stringify((i.text ?? '').slice(0, 30))}${i.ref ? ` [${i.ref}]` : ''}`
      if (i.ref) return `app ${i.action} [${i.ref}]`
      return `app ${i.action}${i.key ? ` ${i.key}` : ''}${i.direction ? ` ${i.direction}` : ''}`
    },

    classify(i, ctx): Classification {
      switch (i.action) {
        case 'snapshot':
        case 'screenshot':
          return { effect: 'read' }
        case 'build':
          return { effect: 'local', reason: 'runs xcodebuild (build phases and scripts run; output goes to tack\'s derived data)', exclusive: true }
        case 'launch': {
          if (!i.app) return { effect: 'local', reason: `launches the last ${i.platform ?? ''} build`, exclusive: true }
          const p = resolvePath(ctx.root, i.app)
          if (ours(p)) return { effect: 'local', reason: `launches ${displayPath(ctx.root, p)}`, exclusive: true }
          return { effect: 'process', reason: `launches ${p}, an app from outside the workspace`, exclusive: true }
        }
        default:
          // input only ever goes to the app this tool launched
          return session.current ? { effect: 'local', reason: `${i.action} in ${session.current.bundleId}`, exclusive: true } : { effect: 'read' }
      }
    },

    async run(i, ctx): Promise<ToolResult> {
      if (process.platform !== 'darwin') return err('the app tool needs macOS (xcodebuild, simctl, the accessibility api).', 'build and test with bash instead.')
      const platform = i.platform ?? session.current?.platform ?? 'ios'
      try {
        switch (i.action) {
          case 'build': {
            const where = i.path ? resolvePath(ctx.root, i.path) : ctx.root
            const proj = findProject(where)
            if (!proj) return err(`no .xcworkspace, .xcodeproj or Package.swift in ${displayPath(ctx.root, where)}.`, 'pass path to the project (or generate it first, e.g. xcodegen).')
            let scheme = i.scheme
            if (!scheme) {
              const listArgs = proj.kind === 'package' ? ['-list', '-json'] : ['-list', '-json', proj.kind === 'workspace' ? '-workspace' : '-project', proj.path]
              const r = await run('xcodebuild', listArgs, { cwd: proj.kind === 'package' ? proj.path : dirname(proj.path), timeout: 120_000 })
              try {
                const j = JSON.parse(r.out)
                const schemes: string[] = j.workspace?.schemes ?? j.project?.schemes ?? []
                scheme = schemes.find((s) => !/tests?$/i.test(s)) ?? schemes[0]
              } catch {}
              if (!scheme) return err("couldn't find a scheme to build.", 'pass scheme (xcodebuild -list shows them).')
            }
            const dest = platform === 'ios' ? 'generic/platform=iOS Simulator' : 'platform=macOS'
            const log = join(ctx.scratchDir, `xcodebuild-${Date.now()}.log`)
            const sel = proj.kind === 'workspace' ? `-workspace ${JSON.stringify(proj.path)}` : proj.kind === 'project' ? `-project ${JSON.stringify(proj.path)}` : ''
            const cwd = proj.kind === 'package' ? proj.path : dirname(proj.path)
            const command = [
              `xcodebuild ${sel} -scheme ${JSON.stringify(scheme)} -configuration Debug -destination ${JSON.stringify(dest)} -derivedDataPath ${JSON.stringify(session.derived)} build > ${JSON.stringify(log)} 2>&1`,
              `s=$?`,
              // errors with their locations, then the verdict; the full log stays on disk
              `grep -E ': (fatal )?error:|^error:|\\*\\* BUILD (SUCCEEDED|FAILED)' ${JSON.stringify(log)} | awk '!seen[$0]++' | head -60`,
              `echo "full log: ${log}"`,
              `exit $s`,
            ].join('; ')
            const res = await procs.bash({ command, cwd, timeout: 90 }, ctx)
            const app = res.meta?.exitCode === 0 ? builtApp(session.derived, platform) : null
            const extra = app ? `\nbuilt ${basename(app)}; launch {platform: "${platform}"} starts it.` : ''
            return { ...res, content: `${typeof res.content === 'string' ? res.content : ''}${extra}` }
          }

          case 'launch': {
            const app = i.app ? resolvePath(ctx.root, i.app) : builtApp(session.derived, platform)
            if (!app) return err(`no ${platform} build to launch yet.`, `build it first (app build {platform: "${platform}"}), or pass app as a path to an .app.`)
            if (!existsSync(app) || extname(app) !== '.app') return err(`${app} isn't an .app bundle.`, 'pass the path to a built .app.')
            const { id, exe } = bundleInfo(app)
            if (platform === 'macos') {
              if (session.current?.platform === 'macos') {
                try {
                  process.kill(session.current.pid)
                } catch {}
              }
              const log = join(ctx.scratchDir, `${basename(app, '.app')}-${Date.now()}.log`)
              const fd = openSync(log, 'a')
              const child = spawn(join(app, 'Contents', 'MacOS', exe), [], { detached: true, stdio: ['ignore', fd, fd], cwd: dirname(app) })
              child.unref()
              session.current = { platform, app, bundleId: id, pid: child.pid!, log }
              session.lastLines = []
              await new Promise((r) => setTimeout(r, 1500))
              if (child.exitCode !== null) return err(`${basename(app)} exited right away (status ${child.exitCode}).`, `read its output: ${log}`)
              return { content: `launched ${id} (pid ${child.pid}); its stdout/stderr go to ${log}.\nsnapshot reads its ui (needs the Accessibility permission); screenshot shows it.` }
            }
            const devs = await simDevices()
            const want = i.device?.toLowerCase()
            const dev = want ? devs.find((d) => d.udid.toLowerCase() === want || d.name.toLowerCase() === want) ?? devs.find((d) => d.name.toLowerCase().includes(want)) : pickDevice(devs)
            if (!dev) return err(want ? `no simulator matches "${i.device}".` : 'no iPhone simulators are installed.', `available: ${[...new Set(devs.map((d) => d.name))].slice(0, 12).join(', ') || 'none (install a runtime in Xcode → Settings → Components)'}.`)
            const steps: string[] = []
            if (dev.state !== 'Booted') {
              await run('xcrun', ['simctl', 'boot', dev.udid])
              const b = await run('xcrun', ['simctl', 'bootstatus', dev.udid, '-b'], { timeout: 180_000 })
              if (b.code !== 0) return err(`the simulator ${dev.name} didn't finish booting: ${(b.errOut || b.out).trim().slice(-300)}`, 'try again, or pick another device.')
              steps.push(`booted ${dev.name} (${dev.runtime})`)
            }
            await openSimulator(dev.udid)
            const inst = await run('xcrun', ['simctl', 'install', dev.udid, app], { timeout: 180_000 })
            if (inst.code !== 0) return err(`installing failed: ${(inst.errOut || inst.out).trim().slice(-400)}`, 'check the build was for the simulator (platform ios).')
            const l = await run('xcrun', ['simctl', 'launch', '--terminate-running-process', dev.udid, id])
            const pid = Number(/:\s*(\d+)/.exec(l.out)?.[1])
            if (l.code !== 0 || !pid) return err(`launching ${id} failed: ${(l.errOut || l.out).trim().slice(-400)}`, 'check the bundle id and that the app starts (its crash logs are in Console).')
            session.current = { platform, app, bundleId: id, pid, udid: dev.udid, device: dev.name }
            session.lastLines = []
            steps.push(`installed and launched ${id} (pid ${pid}) on ${dev.name}, ${dev.runtime}`)
            return { content: `${steps.join('; ')}.\nsnapshot reads its ui (needs the Accessibility permission); screenshot works either way.` }
          }

          case 'screenshot': {
            const c = session.current
            if (!c) return err('no app is running.', 'launch one first.')
            const file = join(ctx.scratchDir, `app-${Date.now()}.jpg`)
            if (c.platform === 'ios') {
              let r = await run('xcrun', ['simctl', 'io', c.udid!, 'screenshot', '--type=jpeg', file])
              // devices with two displays need one picked: the primary
              const primary = /--display=(\d+)\s+\S+ \(primary\)/.exec(r.errOut)?.[1]
              if (r.code !== 0 && primary) r = await run('xcrun', ['simctl', 'io', c.udid!, 'screenshot', `--display=${primary}`, '--type=jpeg', file])
              if (r.code !== 0) return err(`simctl couldn't take a screenshot: ${r.errOut.trim().slice(-300)}`, 'check the simulator is still booted.')
            } else {
              const w = await session.ax(['windows', String(c.pid)])
              const id = w.windows?.[0]?.id
              if (!id) return err(`${c.bundleId} has no window on screen.`, 'snapshot to see its state, or launch it again.')
              const r = await run('screencapture', ['-x', '-o', '-t', 'jpg', `-l${id}`, file])
              if (r.code !== 0 || !existsSync(file)) return err("screencapture couldn't capture the window (it needs the Screen Recording permission for the terminal: System Settings → Privacy & Security → Screen Recording).", 'use snapshot for the ui as text.')
            }
            // keep the image small: ~1400px on the long side is plenty to judge layout
            await run('sips', ['-Z', '1400', file])
            const data = readFileSync(file).toString('base64')
            return {
              content: [
                { type: 'text', text: `screenshot of ${c.bundleId}${c.device ? ` on ${c.device}` : ''} (saved to ${file})` },
                { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data } },
              ],
            }
          }

          case 'stop': {
            const c = session.current
            if (!c) return { content: 'Nothing is running.' }
            if (c.platform === 'ios') await run('xcrun', ['simctl', 'terminate', c.udid!, c.bundleId])
            else {
              try {
                process.kill(c.pid)
              } catch {}
            }
            session.current = null
            return { content: `stopped ${c.bundleId}.` }
          }

          case 'snapshot':
            if (!session.current) return err('no app is running.', 'launch one first.')
            return await report(true, i.find)

          case 'tap':
          case 'type':
          case 'swipe':
          case 'press': {
            if (!session.current) return err('no app is running.', 'launch one first.')
            const pid = await session.uiPid()
            if (i.action === 'press') {
              if (!i.key) return err('press needs key.', 'pass e.g. enter, escape, tab, up, or cmd+s.')
              const parts = i.key.toLowerCase().split('+')
              const key = parts.pop()!
              await session.ax(['key', String(pid), key, parts.join('+')])
              return await report(false)
            }
            if (i.action === 'type' && !i.ref) {
              if (!i.text) return err('type needs text.', 'pass text (and ref for the field to type into).')
              await session.ax(['type', String(pid), i.text])
              return await report(false)
            }
            const r = session.ref(i.ref)
            if (typeof r === 'string') {
              if (i.action === 'swipe' && !i.ref) {
                const { root } = await session.tree()
                const f = (root.handle as { frame?: number[] }).frame
                if (!f) return err("can't tell where the app's window is.", 'pass ref for the element to swipe on.')
                return await swipeIn(f, i.direction ?? 'up')
              }
              return err(r + '.', 'snapshot and use a ref from it.')
            }
            if (i.action === 'tap') {
              await session.ax(['press', String(pid), r.path])
              return await report(false)
            }
            if (i.action === 'type') {
              if (i.text === undefined) return err('type needs text.', 'pass text.')
              const set = await session.ax(['setvalue', String(pid), r.path, i.text])
              // some fields (swiftui, the simulator) ignore a value set from outside; type it instead
              if (!set.ok) await session.ax(['type', String(pid), i.text])
              return await report(false)
            }
            const { root } = await session.tree()
            const find = (n: AxNode): AxNode | null => ((n.handle as { path: string }).path === r.path ? n : n.children.map(find).find(Boolean) ?? null)
            const f = ((find(root)?.handle ?? {}) as { frame?: number[] }).frame
            if (!f) return err('that element has no position on screen.', 'swipe on its container instead.')
            return await swipeIn(f, i.direction ?? 'up')

            async function swipeIn(f: number[], dir: keyof typeof DIRS): Promise<ToolResult> {
              const [x, y, w, h] = f
              const cx = x + w / 2
              const cy = y + h / 2
              const [dx, dy] = DIRS[dir]
              // a swipe "up" moves the finger up (content scrolls down)
              await session.ax(['swipe', String(cx - (dx * w) / 3), String(cy - (dy * h) / 3), String(cx + (dx * w) / 3), String(cy + (dy * h) / 3)])
              return await report(false, undefined, ['swipes move the real mouse pointer briefly'])
            }
          }
        }
        return err(`unknown action ${i.action}.`, 'see the tool description.')
      } catch (e) {
        const m = (e as Error).message
        if (m === PERMISSION) return err(m + '.', 'ask the user to grant it; until then, screenshot (simulator) still works.')
        if (/screenshot still works/.test(m)) return err(m + '.', 'use screenshot to see the app.')
        return err(m, 'snapshot to see where things stand.')
      }
    },
  }
}
