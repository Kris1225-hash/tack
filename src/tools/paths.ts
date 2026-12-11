// one coordinate system for everything the model sees (research/03 §4.1): paths are
// shown workspace-relative inside the workspace, ~/... under home, absolute otherwise.
// relative inputs always resolve against the workspace root, never a shell's cwd.
import { homedir } from 'node:os'
import { isAbsolute, relative, resolve, sep } from 'node:path'

/** resolve a model-supplied path (relative to root, ~/..., or absolute) to an absolute path */
export function resolvePath(root: string, p: string): string {
  const trimmed = p.trim()
  if (trimmed === '~') return homedir()
  if (trimmed.startsWith('~/')) return resolve(homedir(), trimmed.slice(2))
  return isAbsolute(trimmed) ? resolve(trimmed) : resolve(root, trimmed)
}

/** true when abs is root itself or inside it (lexically; realpath first if symlinks matter) */
export function isInside(root: string, abs: string): boolean {
  const rel = relative(root, abs)
  return rel === '' || (!rel.startsWith('..' + sep) && rel !== '..' && !isAbsolute(rel))
}

/** how a path is shown to the model and the user */
export function displayPath(root: string, abs: string): string {
  if (isInside(root, abs)) return relative(root, abs) || '.'
  const home = homedir()
  if (isInside(home, abs)) return '~/' + relative(home, abs)
  return abs
}

/** files under $HOME that hold credentials, relative to home. directories end in `/` (everything inside counts) */
const CREDENTIAL_FILES = [
  '.aws/credentials', '.aws/sso/cache/', '.aws/cli/cache/', '.netrc', '.git-credentials', '.npmrc', '.pypirc', '.docker/config.json',
  '.kube/config', '.config/gh/hosts.yml', '.config/hub', '.gnupg/', 'Library/Keychains/', '.password-store/', '.config/gcloud/',
  '.azure/', '.terraform.d/credentials.tfrc.json', '.cargo/credentials', '.cargo/credentials.toml', '.gem/credentials', '.config/op/',
  '.vault-token', '.boto', '.s3cfg', '.pgpass', '.my.cnf', '.config/anthropic/', '.config/openai/',
]
/** credential directories whose *listing* is harmless but whose contents aren't */
export const CREDENTIAL_DIRS = ['.ssh', '.gnupg', '.aws', '.password-store', 'Library/Keychains', '.config/gcloud', '.azure', '.config/op']

/**
 * a short label when abs is a credential file (ssh private keys, cloud and registry tokens,
 * keychains), else null. reading one into the transcript is how secrets leave the machine,
 * so tools treat it as more than a plain read. public keys, known_hosts and ssh config are fine
 */
export function credentialPath(abs: string, opts: { dirs?: boolean } = {}): string | null {
  const home = homedir()
  if (!isInside(home, abs) || abs === home) return null
  const rel = relative(home, abs).split(sep).join('/')
  const lower = rel.toLowerCase() // macOS paths are case-insensitive
  if (opts.dirs && CREDENTIAL_DIRS.some((d) => lower === d.toLowerCase())) return `~/${rel}`
  if (lower.startsWith('.ssh/')) {
    const name = lower.slice(5)
    if (name.endsWith('.pub') || name.startsWith('known_hosts') || name === 'config' || name === 'authorized_keys' || name.startsWith('config.d/')) return null
    return `~/${rel}`
  }
  for (const f of CREDENTIAL_FILES) {
    const l = f.toLowerCase()
    if (l.endsWith('/') ? lower.startsWith(l) || lower === l.slice(0, -1) : lower === l) return `~/${rel}`
  }
  return null
}
