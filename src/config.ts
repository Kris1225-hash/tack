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
  effort: 'high',
  subagentModel: 'claude-sonnet-5-5',
  exploreModel: 'claude-haiku-5-5',
  permissionMode: 'auto',
  thinkingDisplay: 'updates',
  maxTokens: 64_000,
  compactAt: 250_000,
  clearToolResultsAt: 0,
  prefixMismatch: 'drop_block',
  webTools: true,
  taskBudget: 0,
  mcpServers: {},
  shellRules: { allow: [], ask: [], deny: [] },
  includeGlobalInstructions: true,
  dataDir: dataDir(),
}

const EFFORTS: Effort[] = ['low', 'medium', 'high', 'xhigh', 'max']
const MODES: PermissionMode[] = ['plan', 'ask', 'auto', 'trusted', 'yolo']

function readJson(path: string): Partial<TackConfig> {
  if (!existsSync(path)) return {}
  try {
    return JSON.parse(readFileSync(path, 'utf8')) as Partial<TackConfig>
  } catch (err) {
    throw new Error(`couldn't parse ${path}: ${(err as Error).message}`)
  }
}

export function loadConfig(root: string, overrides: Partial<TackConfig> = {}): TackConfig {
  const user = readJson(join(configDir(), 'config.json'))
  const project = readJson(join(root, '.tack', 'config.json'))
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
    mcpServers: { ...(user.mcpServers ?? {}), ...(project.mcpServers ?? {}), ...(overrides.mcpServers ?? {}) },
    shellRules: {
      allow: [...(user.shellRules?.allow ?? []), ...(project.shellRules?.allow ?? [])],
      ask: [...(user.shellRules?.ask ?? []), ...(project.shellRules?.ask ?? [])],
      deny: [...(user.shellRules?.deny ?? []), ...(project.shellRules?.deny ?? [])],
    },
  }
  // a project config may tighten permissions but never loosen them past the user's
  if (project.permissionMode && user.permissionMode && MODES.indexOf(project.permissionMode) > MODES.indexOf(user.permissionMode)) {
    merged.permissionMode = overrides.permissionMode ?? user.permissionMode
  }
  if (!EFFORTS.includes(merged.effort)) throw new Error(`effort must be one of ${EFFORTS.join(', ')}`)
  if (!MODES.includes(merged.permissionMode)) throw new Error(`permission mode must be one of ${MODES.join(', ')}`)
  return merged
}

export { EFFORTS, MODES }
