// Pure functions that add and remove our one hook entry in the Claude settings text (~/.claude/settings.json). No file reads
// or writes.
import { t, type Lang } from './i18n/index'

export type HookState = 'on' | 'off' | 'changed' | 'disabled' | 'unreadable'
type Result = { text: string } | { problem: string }

/** The exit code is 0 even if the tool file is missing or broken. A 2 would block every Bash command. */
export const HOOK_COMMAND =
  'f="$HOME/.orca/bots/_shared/mac-load/gate_hook.py"; [ ! -f "$f" ] || /usr/bin/python3 -I -S "$f" 2>/dev/null; exit 0'
const MARK = '/mac-load/gate_hook.py'
const group = () => ({ matcher: 'Bash', hooks: [{ type: 'command', command: HOOK_COMMAND, timeout: 10 }] })
const INDENTS = [2, 4, '\t'] as const

type Obj = { [key: string]: unknown }
const isObject = (value: unknown): value is Obj => typeof value === 'object' && value !== null && !Array.isArray(value)
const isOurs = (hook: unknown) => isObject(hook) && typeof hook.command === 'string' && hook.command.includes(MARK)
const hooksIn = (entry: unknown): unknown[] => (isObject(entry) && Array.isArray(entry.hooks) ? entry.hooks : [])

/** The parsed settings, or null if the fields we touch have another shape. */
function parse(text: string): { root: Obj; groups: unknown[] } | null {
  let root: unknown
  try {
    root = JSON.parse(text)
  } catch {
    return null
  }
  if (!isObject(root)) return null
  if (root.hooks === undefined) return { root, groups: [] }
  if (!isObject(root.hooks)) return null
  const groups = root.hooks.PreToolUse
  if (groups === undefined) return { root, groups: [] }
  return Array.isArray(groups) ? { root, groups } : null
}

/** Is there exactly one of our hooks with its text and tool unchanged. 'none' means there is none. */
function installed(groups: unknown[]): 'none' | 'exact' | 'other' {
  const ours = groups.flatMap((entry) => hooksIn(entry).filter(isOurs).map((hook) => ({ entry: entry as Obj, hook: hook as Obj })))
  if (!ours.length) return 'none'
  const [{ entry, hook }] = ours
  return ours.length === 1 && entry.matcher === 'Bash' && hook.type === 'command' && hook.command === HOOK_COMMAND ? 'exact' : 'other'
}

export function hookState(text: string | null): HookState {
  if (text === null) return 'off'
  const read = parse(text)
  if (!read) return 'unreadable'
  if (read.root.disableAllHooks === true) return 'disabled'
  const found = installed(read.groups)
  return found === 'none' ? 'off' : found === 'exact' ? 'on' : 'changed'
}

/**
 * Returns the style only if rewriting this text with 2-space, 4-space or tab indentation gives identical bytes.
 * Comments, duplicate keys and hand-aligned layouts match none of them, so such files are not modified.
 */
function shapeOf(text: string, root: Obj): ((value: Obj) => string) | null {
  for (const indent of INDENTS) {
    const written = JSON.stringify(root, null, indent)
    for (const end of ['\n', '']) {
      if (text === written + end) return (value) => JSON.stringify(value, null, indent) + end
    }
  }
  return null
}

/** The groups with only our hook removed. A group that becomes empty is removed too. */
function without(groups: unknown[]): unknown[] {
  return groups.flatMap((entry) => {
    const hooks = hooksIn(entry)
    if (!hooks.some(isOurs)) return [entry]
    const others = hooks.filter((hook) => !isOurs(hook))
    return others.length ? [{ ...(entry as Obj), hooks: others }] : []
  })
}

/** Text saying why nothing was changed. lang is chosen by the caller (the request). */
const UNREADABLE = (lang: Lang) => t(lang, 'setup.panel.words.hookUnreadable')
const OWN_SHAPE = (lang: Lang) => t(lang, 'err.hook.shape')

export function withHook(text: string | null, lang: Lang): Result {
  if (text === null) return { text: JSON.stringify({ hooks: { PreToolUse: [group()] } }, null, 2) + '\n' }
  const read = parse(text)
  if (!read) return { problem: UNREADABLE(lang) }
  const found = installed(read.groups)
  if (found === 'exact') return { text }
  const write = shapeOf(text, read.root)
  if (!write) return { problem: OWN_SHAPE(lang) }
  // When repairing, change values without deleting keys: delete and re-create would reorder the user's settings.
  const hooks = (read.root.hooks ??= {}) as Obj
  hooks.PreToolUse = [...(found === 'other' ? without(read.groups) : read.groups), group()]
  return { text: write(read.root) }
}

export function withoutHook(text: string, lang: Lang): Result {
  const read = parse(text)
  if (!read) return { problem: UNREADABLE(lang) }
  if (installed(read.groups) === 'none') return { text }
  const write = shapeOf(text, read.root)
  if (!write) return { problem: OWN_SHAPE(lang) }
  // only remove keys that became empty because of this
  const hooks = read.root.hooks as Obj
  const left = without(read.groups)
  if (left.length) hooks.PreToolUse = left
  else delete hooks.PreToolUse
  if (!Object.keys(hooks).length) delete read.root.hooks
  return { text: write(read.root) }
}
