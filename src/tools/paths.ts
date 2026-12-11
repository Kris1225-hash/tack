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
