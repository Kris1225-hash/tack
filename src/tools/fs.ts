// file tools: read, glob, grep, edit, write (research/03 §5.1-5.5) and the FileLedger
// they share. the implementations live in fs-*.ts next to this file.
import type { ToolSpec } from '../types.ts'
import { editTool, writeTool } from './fs-edit.ts'
import { readTool } from './fs-read.ts'
import { globTool, grepTool } from './fs-search.ts'
import type { FsToolOptions } from './fs-util.ts'

export { FileLedgerImpl } from './fs-ledger.ts'
export type { FsToolOptions } from './fs-util.ts'
export type { EditInput, EditItem, WriteInput } from './fs-edit.ts'
export type { ReadInput } from './fs-read.ts'
export type { GlobInput, GrepInput } from './fs-search.ts'

/**
 * the file tools, in this order: read, glob, grep, edit, write.
 * `opts` exists for tests and unusual machines (force the node fallbacks); the
 * env vars TACK_NO_RG / TACK_NO_FD / TACK_NO_GIT do the same at runtime
 */
export function fsTools(opts: FsToolOptions = {}): ToolSpec[] {
  return [readTool(opts), globTool(opts), grepTool(opts), editTool(), writeTool()]
}
