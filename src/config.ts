// config: defaults < ~/.config/tack/config.json < <root>/.tack/config.json < env < cli flags
import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { Effort, PermissionMode, TackConfig } from './types.ts'

export function dataDir(): string {
  return process.env.TACK_DATA_DIR ?? join(process.env.XDG_DATA_HOME ?? join(homedir(), '.local', 'share'), 'tack')
}

export function configDir(): string {
  return join(process.env.XDG_CONFIG_HOME ?? join(homedir(), '.config'), 'tack')
}

export const DEFAULTS: TackConfig = {
  model: 'claude-opus-5-5',
  effort: 'medium',
  subagentModel: 'claude-sonnet-5-5',
  exploreModel: 'claude-haiku-5-5',
  permissionMode: 'auto',
  thinkingDisplay: 'updates',
  maxTokens: 64_000,
  compactAt: 150_000,
  clearToolResultsAt: 0,
  prefixMismatch: 'drop_block',
  webTools: true,
  taskBudget: 0,
  mcpServers: {},
  shellRules: { allow: [], ask: [], deny: [] },
  includeGlobalInstructions: false,
  searchTools: false,
  reviewerModel: 'claude-sonnet-5-5',
  reviewerEffort: 'medium',
  trustedSites: ['localhost', '127.0.0.1', '::1', '*.localhost'],
  pageFilterModel: 'claude-sonnet-5-5',
  browserHeadless: true,
  speed: 'standard',
  trustedProjects: [],
  dataDir: dataDir(),
}

const EFFORTS: Effort[] = ['low', 'medium', 'high', 'xhigh', 'max']
const MODES: PermissionMode[] = ['plan', 'ask', 'auto', 'review', 'trusted', 'yolo']

function readJson(path: string): Partial<TackConfig> {
  if (!existsSync(path)) return {}
  try {
    return JSON.parse(readFileSync(path, 'utf8')) as Partial<TackConfig>
  } catch (err) {
    throw new Error(`couldn't parse ${path}: ${(err as Error).message}`)
  }
}

/** what a repo's own .tack/config.json may set. anything that could loosen safety or redirect
 * tack's data (dataDir, trustedProjects, reviewerModel, prefixMismatch…) is user-config only */
const PROJECT_KEYS = new Set<keyof TackConfig>([
  'model', 'effort', 'subagentModel', 'exploreModel', 'thinkingDisplay', 'maxTokens', 'compactAt',
  'clearToolResultsAt', 'webTools', 'taskBudget', 'speed', 'permissionMode', 'shellRules', 'mcpServers',
])

/** `warnings` collects things the user should hear about (ignored project settings) */
export function loadConfig(root: string, overrides: Partial<TackConfig> = {}, warnings: string[] = []): TackConfig {
  const user = readJson(join(configDir(), 'config.json'))
  const rawProject = readJson(join(root, '.tack', 'config.json'))
  const trusted = (user.trustedProjects ?? []).some((p) => p === root || p.replace(/\/+$/, '') === root)
  const project: Partial<TackConfig> = {}
  const ignored: string[] = []
  for (const [k, v] of Object.entries(rawProject) as Array<[keyof TackConfig, unknown]>) {
    if (PROJECT_KEYS.has(k)) (project as Record<string, unknown>)[k] = v
    else ignored.push(k)
  }
  if (ignored.length) warnings.push(`ignored ${ignored.join(', ')} in .tack/config.json (only your own ~/.config/tack/config.json may set ${ignored.length > 1 ? 'those' : 'that'}).`)
  if (!trusted) {
    // a cloned repo must not be able to start processes or pre-approve commands on its own
    if (project.mcpServers && Object.keys(project.mcpServers).length) {
      warnings.push(`this workspace's .tack/config.json wants to start mcp servers (${Object.keys(project.mcpServers).join(', ')}). they're off until you add "${root}" to trustedProjects in ~/.config/tack/config.json.`)
      delete project.mcpServers
    }
    if (project.shellRules?.allow?.length) {
      warnings.push(`ignored ${project.shellRules.allow.length} allow rule(s) from .tack/config.json (untrusted workspace; its ask/deny rules still apply). add "${root}" to trustedProjects to honor them.`)
      project.shellRules = { ...project.shellRules, allow: [] }
    }
  }
  const env: Partial<TackConfig> = {}
  if (process.env.TACK_MODEL) env.model = process.env.TACK_MODEL
  if (process.env.TACK_EFFORT) env.effort = process.env.TACK_EFFORT as Effort
  if (process.env.TACK_STRICT) env.prefixMismatch = 'error'

  const merged: TackConfig = {
    ...DEFAULTS,
    ...user,
    ...project,
    ...env,
    ...overrides,
    trustedProjects: user.trustedProjects ?? [],
    // localhost always counts; the user's list adds to it. a project can't touch it (not in PROJECT_KEYS)
    trustedSites: overrides.trustedSites ?? [...new Set([...DEFAULTS.trustedSites, ...(user.trustedSites ?? [])])],
    mcpServers: { ...(user.mcpServers ?? {}), ...(project.mcpServers ?? {}), ...(overrides.mcpServers ?? {}) },
    shellRules: {
      allow: [...(user.shellRules?.allow ?? []), ...(project.shellRules?.allow ?? [])],
      ask: [...(user.shellRules?.ask ?? []), ...(project.shellRules?.ask ?? [])],
      deny: [...(user.shellRules?.deny ?? []), ...(project.shellRules?.deny ?? [])],
    },
  }
  // a project config may tighten permissions but never loosen them past the user's
  // (no user file means the user is on the default, which a cloned repo can't loosen either)
  const userMode = user.permissionMode ?? DEFAULTS.permissionMode
  if (project.permissionMode && MODES.indexOf(project.permissionMode) > MODES.indexOf(userMode)) {
    merged.permissionMode = overrides.permissionMode ?? userMode
  }
  if (!EFFORTS.includes(merged.effort)) throw new Error(`effort must be one of ${EFFORTS.join(', ')}`)
  if (!MODES.includes(merged.permissionMode)) throw new Error(`permission mode must be one of ${MODES.join(', ')}`)
  if (merged.speed !== 'standard' && merged.speed !== 'fast') merged.speed = 'standard'
  return merged
}

export { EFFORTS, MODES }
