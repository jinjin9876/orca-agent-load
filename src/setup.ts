// Installs, updates and removes the slot sharing tool in mac-load, and turns our one hook entry in the Claude settings on
// and off. The only place the plugin writes the mac-load tools and the Claude settings. Called only when a person presses in
// the panel. Removal is one fixed name at a time, never a whole folder. The code below defines the install file formats and
// order.
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { chmod, copyFile, link, lstat, mkdir, readdir, readFile, realpath, rename, stat, unlink, writeFile } from 'node:fs/promises'
import { hookState, withHook, withoutHook, type HookState } from './claudeHook'
import { PATHS } from './config'
import { t, type Lang } from './i18n/index'
import type { SetupAction, SetupPlan, SetupResult, SetupState, SetupTools as Tools } from './protocol'

/** Also the copy order: files check.sh calls come before check.sh. Undone in reverse. */
export const FILES = ['ticket.py', 'usage_gate.py', 'wait_report.py', 'autoscale.py', 'quick.py', 'check.sh', 'gate.sh', 'gate_hook.py'] as const
type Name = (typeof FILES)[number]

export type { SetupAction, SetupPlan, SetupResult, SetupState, Tools }
const ACTIONS: readonly string[] = ['install', 'hook-on', 'hook-off', 'remove']

type Hashes = Partial<Record<Name, string>>
/** one thing that existed before installing: content hash, mode and the backup folder it was put in */
interface Original { sha256: string; mode: number; backup: string }
export interface InstallRecord {
  version: 1
  state: 'installing' | 'done' | 'removing'
  plugin: string
  /** auto-queue should be turned on but has not been yet; becomes false once on or when a person changes it */
  hook: boolean
  /** what we wrote */
  files: Hashes
  /** what we meant to write, while copying */
  next?: Hashes
  /** once written, updates and resumes never change it */
  before: Partial<Record<Name, Original>>
}

const RECORD = 'install.json'
/** tools whose callers do not fail if removal takes them away */
const HARMLESS: readonly string[] = ['gate.sh', 'gate_hook.py', 'ticket.py'] satisfies Name[]
const LOCK = '.setup.lock'
const LOCK_STALE = 60_000
const VERSION = /^\d+\.\d+\.\d+$/
const SHA = /^[0-9a-f]{64}$/
const BACKUP = /^backup-\d{8}-\d{6}(-\d+)?$/

const sha = (data: Uint8Array | string) => createHash('sha256').update(data).digest('hex')
/** Error code, 'unknown' if none. Used for comparing and in the key calculation, so independent of language. */
const code = (error: unknown) => (error as { code?: string }).code ?? 'unknown'
/** Error code shown on screen; "unknown" in the language if none. */
const codeText = (error: unknown, lang: Lang) => (error as { code?: string }).code ?? t(lang, 'common.error.unknown')
const isName = (name: string): name is Name => (FILES as readonly string[]).includes(name)
const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value)

/** null if missing; other errors are passed on. */
const maybe = <T>(promise: Promise<T>): Promise<T | null> =>
  promise.catch((error: unknown) => {
    if (code(error) === 'ENOENT') return null
    throw error
  })

/** Both are { file name: sha256 }. Returns paths only for names in FILES whose two values match. */
export function filesToRemove(dir: string, installed: Record<string, string>, onDisk: Record<string, string>): string[] {
  return FILES.filter((name) => Object.hasOwn(installed, name) && Object.hasOwn(onDisk, name) && installed[name] === onDisk[name]).map((name) => `${dir}/${name}`)
}

const isHashes = (value: unknown): value is Hashes =>
  isObject(value) && Object.entries(value).every(([name, hash]) => isName(name) && typeof hash === 'string' && SHA.test(hash))

const isOriginal = (value: unknown): value is Original =>
  isObject(value) && typeof value.sha256 === 'string' && SHA.test(value.sha256) && typeof value.backup === 'string' && BACKUP.test(value.backup) &&
  Number.isInteger(value.mode) && (value.mode as number) >= 0 && (value.mode as number) <= 0o777

/** The install record. If any field is odd the whole thing is not used: this text says what gets removed and restored. */
export function parseRecord(text: string): InstallRecord | null {
  let value: unknown
  try {
    value = JSON.parse(text)
  } catch {
    return null
  }
  if (!isObject(value) || value.version !== 1 || !['installing', 'done', 'removing'].includes(value.state as string)) return null
  if (typeof value.plugin !== 'string' || !VERSION.test(value.plugin) || typeof value.hook !== 'boolean') return null
  if (!isHashes(value.files) || (value.next !== undefined && !isHashes(value.next))) return null
  if (!isObject(value.before) || !Object.entries(value.before).every(([name, one]) => isName(name) && isOriginal(one))) return null
  return value as unknown as InstallRecord
}

function compare(a: string, b: string): number {
  const [x, y] = [a, b].map((v) => v.split('.').map(Number))
  return x[0] - y[0] || x[1] - y[1] || x[2] - y[2]
}

interface OnDisk { sha: string; mode: number; link: boolean }
type Disk = Partial<Record<Name, OnDisk>>
interface Source { sha: string; data: Uint8Array }
interface Snapshot {
  disk: Disk
  source: Record<Name, Source>
  recordText: string | null
  record: InstallRecord | null | 'broken'
}

/** A null version means the plugin version could not be read, so the install cannot be compared. */
function toolsOf(snap: Snapshot, version: string | null): Tools {
  const { disk, source, record } = snap
  if (record === 'broken') return 'unread'
  if (!record) return FILES.some((n) => disk[n]) ? 'manual' : 'missing'
  if (version === null) return 'unread'
  if (compare(record.plugin, version) > 0) return 'newer'
  if (record.state !== 'done' || (Object.keys(record.files) as Name[]).some((n) => !disk[n])) return 'partial'
  if (FILES.some((n) => disk[n] && disk[n].sha !== record.files[n] && disk[n].sha !== source[n].sha)) return 'modified'
  return FILES.every((n) => disk[n]?.sha === source[n].sha && disk[n].mode & 0o100) ? 'current' : 'outdated'
}

/** what we wrote, or meant to write, under that name */
const ours = (record: InstallRecord, name: Name): string[] => [record.files[name], record.next?.[name]].filter((x): x is string => !!x)

/**
 * What is first put into the backup folder when installing; used by both the confirmation and the install.
 * originals are what existed before: present now, never written or meant to be written by us, and not already recorded.
 */
function keeping(disk: Disk, source: Record<Name, Source>, record: InstallRecord | null) {
  const originals = FILES.filter((n) => disk[n] && !(record && (record.before[n] || record.files[n] || record.next?.[n] === disk[n].sha)))
  const toKeep = FILES.filter((n) => disk[n] && (originals.includes(n) || disk[n].sha !== source[n].sha))
  return { originals, toKeep }
}

/** What to do per name when removing. Files edited by hand (and links) are kept. */
function removalPlan(dir: string, record: InstallRecord, disk: Disk) {
  const restore: Name[] = []
  const chmodOnly: Name[] = []
  const kept: Name[] = []
  const created: Record<string, string> = {}
  const onDisk: Record<string, string> = {}
  for (const name of FILES) {
    const now = disk[name]
    const original = record.before[name]
    if (now?.link) {
      kept.push(name)
    } else if (original) {
      if (now?.sha === original.sha256) {
        if (now.mode !== original.mode) chmodOnly.push(name)
      } else if (!now || ours(record, name).includes(now.sha)) restore.push(name)
      else kept.push(name)
    } else if (now) {
      onDisk[name] = now.sha
      const mine = ours(record, name)
      if (mine.includes(now.sha)) created[name] = now.sha
      else if (mine.length) kept.push(name)
    }
  }
  return { restore, chmodOnly, kept, remove: filesToRemove(dir, created, onDisk) }
}

// Refusal text, built in the request's language at each call (one setup object serves several requests).
const MINE_CHANGED = (lang: Lang) => t(lang, 'setup.refuse.changed')
const BUSY = (lang: Lang) => t(lang, 'setup.refuse.busy')
const NO_TOOLS = (lang: Lang) => t(lang, 'setup.refuse.noDevTools')
const NEWER = (lang: Lang) => t(lang, 'setup.refuse.newer')
const BAD_RECORD = (lang: Lang) => t(lang, 'setup.refuse.badRecord')
const LINKED = (lang: Lang) => t(lang, 'setup.refuse.linked')
const NO_VERSION = (lang: Lang) => t(lang, 'setup.refuse.noVersion')

/** Why auto-queue cannot be turned on; used by both the confirmation and the press. */
function cannotTurnOn(tools: Tools, lang: Lang): string | null {
  if (tools === 'newer') return NEWER(lang)
  if (tools === 'unread') return t(lang, 'setup.refuse.hookUnread')
  return tools === 'current' || tools === 'outdated' || tools === 'modified' ? null : t(lang, 'setup.refuse.needTools')
}

export function createSetup(o: {
  home: string
  /** the scheduler folder inside the plugin */
  source: string
  version: string
  now: () => number
  python?: string
  /** only for tests that interfere midway */
  at?: (point: string) => Promise<void> | void
}) {
  // The record reads x.y.z only. Writing a suffix (-dev) as is would make us unable to read our own record.
  const version = o.version.match(/^\d+\.\d+\.\d+/)?.[0] ?? null
  const dir = `${o.home}/${PATHS.macLoad}`
  const claude = `${o.home}/.claude`
  const settings = `${claude}/settings.json`
  const python = o.python ?? '/usr/bin/python3'
  const at = async (point: string) => void (await o.at?.(point))
  let serial = 0
  const temporary = (path: string) => `${path}.${process.pid}.${++serial}.tmp`
  const stamp = () => {
    const d = new Date(o.now())
    const two = (n: number) => String(n).padStart(2, '0')
    return `${d.getFullYear()}${two(d.getMonth() + 1)}${two(d.getDate())}-${two(d.getHours())}${two(d.getMinutes())}${two(d.getSeconds())}`
  }

  async function onDisk(name: Name): Promise<OnDisk | undefined> {
    const path = `${dir}/${name}`
    const info = await maybe(lstat(path))
    if (!info) return undefined
    if (!info.isSymbolicLink()) return { sha: sha(await readFile(path)), mode: info.mode & 0o777, link: false }
    const data = await maybe(readFile(path))
    return { sha: data ? sha(data) : '', mode: 0, link: true }
  }

  async function snapshot(): Promise<Snapshot> {
    const disk: Disk = {}
    const source = {} as Record<Name, Source>
    for (const name of FILES) {
      const data = await readFile(`${o.source}/${name}`)
      source[name] = { sha: sha(data), data }
      const found = await onDisk(name)
      if (found) disk[name] = found
    }
    const recordText = await maybe(readFile(`${dir}/${RECORD}`, 'utf8'))
    return { disk, source, recordText, record: recordText === null ? null : (parseRecord(recordText) ?? 'broken') }
  }

  /** text of the Claude settings; null if there is no file */
  const settingsText = () => maybe(readFile(settings, 'utf8'))

  async function hookNow(): Promise<SetupState['hook']> {
    try {
      if (!(await maybe(stat(claude)))) return 'no-claude'
      return hookState(await settingsText())
    } catch {
      return 'unreadable'
    }
  }

  /** Orca's per-account copies of the settings are only read. True if any copy differs from ours. */
  async function laterIn(hook: SetupState['hook']): Promise<boolean> {
    if (hook === 'no-claude' || hook === 'unreadable') return false
    const profiles = `${o.home}/Library/Application Support/orca/claude-profiles`
    const main = await realpath(settings).catch(() => null)
    for (const name of await readdir(profiles).catch(() => [] as string[])) {
      try {
        const real = await realpath(`${profiles}/${name}/home/settings.json`)
        if (real !== main && hookState(await readFile(real, 'utf8')) !== hook) return true
      } catch {
        // skip accounts with no copy or an unreadable one
      }
    }
    return false
  }

  async function read(): Promise<SetupState> {
    const hook = await hookNow()
    const later = await laterIn(hook)
    try {
      const snap = await snapshot()
      const tools = toolsOf(snap, version)
      const record = snap.record === 'broken' ? null : snap.record
      const restores = record ? Object.keys(record.before).length > 0 : tools === 'manual'
      return { tools, hook, later, version: record?.plugin ?? null, restores, removing: record?.state === 'removing' }
    } catch {
      return { tools: 'unread', hook, later, version: null, restores: false, removing: false }
    }
  }

  /**
   * What the settings would become by adding or removing our entry now; null if nothing changes.
   * Used by both the confirmation and the write, so what is shown and what is done agree.
   */
  async function change(on: boolean, lang: Lang): Promise<{ target: string; text: string | null; next: string } | { problem: string } | null> {
    if (!(await maybe(stat(claude)))) return on ? { problem: t(lang, 'setup.panel.words.noClaude') } : null
    // On some Macs the settings file is a link elsewhere. Renaming onto the link would break it.
    let target = settings
    const there = await maybe(lstat(settings))
    if (there) {
      const real = await realpath(settings).catch(() => null)
      if (real === null) return { problem: t(lang, 'setup.refuse.settingsLink') }
      target = real
    }
    const raw = there ? await readFile(target) : null
    const text = there ? await readFile(target, 'utf8') : null
    if (text === null && !on) return null
    // bytes that cannot be decoded as text would be lost on rewriting
    if (text !== null && sha(text) !== sha(raw!)) return { problem: t(lang, 'setup.refuse.settingsChars') }
    const result = on ? withHook(text, lang) : withoutHook(text!, lang)
    if ('problem' in result) return !on && !text!.includes('gate_hook') ? null : { problem: result.problem }
    return result.text === text ? null : { target, text, next: result.text }
  }

  const preview = (on: boolean, lang: Lang) => change(on, lang).catch((error: unknown) => ({ problem: t(lang, 'setup.refuse.settingsRead', { code: codeText(error, lang) }) }))

  /** Reads everything to be restored. If any is missing or changed, returns which. */
  async function kept(record: InstallRecord): Promise<{ backups: Partial<Record<Name, Uint8Array>> } | { bad: string }> {
    const backups: Partial<Record<Name, Uint8Array>> = {}
    for (const [name, original] of Object.entries(record.before) as [Name, Original][]) {
      const path = `${dir}/${original.backup}/${name}`
      // A read error (permissions and so on) also means not intact. Throwing would break the confirmation so it could never be
      // pressed.
      const data = await lstat(path).then((info) => (info.isSymbolicLink() ? null : readFile(path))).catch(() => null)
      if (!data || sha(data) !== original.sha256) return { bad: `${original.backup}/${name}` }
      backups[name] = data
    }
    return { backups }
  }

  /** the key that checks what was shown and what is pressed are the same */
  async function keyOf(action: string): Promise<string> {
    const snap = await snapshot()
    const tools = FILES.map((n) => [snap.source[n].sha, snap.disk[n]?.sha ?? null, snap.disk[n]?.mode ?? null])
    const text = await settingsText().catch((error: unknown) => ({ unreadable: code(error) }))
    // Whether Claude Code exists decides whether settings are written; the settings text alone cannot show a missing folder.
    const there = await maybe(stat(claude)).then((info) => !!info, (error: unknown) => code(error))
    return sha(JSON.stringify([action, version, tools, snap.recordText, text, there]))
  }

  async function plan(action: SetupAction, lang: Lang): Promise<SetupPlan> {
    try {
      return await planned(action, lang)
    } catch {
      return { action, steps: [], warnings: [t(lang, 'setup.panel.words.unread')], key: '', restores: false }
    }
  }

  async function planned(action: SetupAction, lang: Lang): Promise<SetupPlan> {
    const key = await keyOf(action)
    const state = await read()
    const steps: string[] = []
    const warnings: string[] = []
    // with no settings yet there is no earlier file to keep
    const addHook = (await settingsText().catch(() => '')) === null
      ? t(lang, 'setup.plan.hookNew')
      : t(lang, 'setup.plan.hookAdd')
    const takeHook = t(lang, 'setup.plan.hookTake')
    const snap = await snapshot()
    const record = snap.record === 'broken' ? null : snap.record
    /** when pressing would be refused */
    const refused = (reason: string): SetupPlan => ({ action, steps: [], warnings: [reason], key, restores: false })
    // refuse in the same order as the press (run)
    if (!version) return refused(NO_VERSION(lang))
    const hostslot = async () => {
      if ((await settingsText().catch(() => null))?.includes('hostslot')) {
        warnings.push(t(lang, 'setup.warn.hostslot'))
      }
    }

    if (action === 'install') {
      if (state.tools === 'newer') return refused(NEWER(lang))
      if (snap.record === 'broken') return refused(BAD_RECORD(lang))
      if (state.tools !== 'current' && FILES.some((n) => snap.disk[n]?.link)) return refused(LINKED(lang))
      // if all is already right, install leaves the tools alone and only turns on the pending auto-queue
      const writes = state.tools !== 'current'
      if (writes && state.removing) steps.push(t(lang, 'setup.plan.resume'))
      const changed = FILES.filter((n) => snap.disk[n]?.sha !== snap.source[n].sha)
      if (changed.length) steps.push(t(lang, 'setup.plan.copy', { dir: PATHS.macLoad, files: changed.join(', ') }))
      if (writes && keeping(snap.disk, snap.source, record).toKeep.length) steps.push(t(lang, 'setup.plan.backup'))
      const locked = FILES.filter((n) => !changed.includes(n) && snap.disk[n] && !(snap.disk[n].mode & 0o100))
      if (writes && locked.length) steps.push(t(lang, 'setup.plan.chmod', { files: locked.join(', ') }))
      // turn on only on first install or while "should turn on" is pending
      const pending = state.tools === 'missing' || state.tools === 'manual' || !!record?.hook
      if (pending && state.hook !== 'no-claude') {
        const next = await preview(true, lang)
        if (next && 'problem' in next) warnings.push(t(lang, 'setup.warn.hookNotOn', { problem: next.problem }))
        else if (next) steps.push(addHook)
      } else if (!pending && state.hook === 'off' && record && state.tools !== 'current') {
        warnings.push(t(lang, 'setup.warn.hookStaysOff'))
      }
      // Everything copied, only the record unfinished. With nothing to do the panel shows no button.
      if (state.tools === 'partial' && !steps.length) steps.push(t(lang, 'setup.plan.finish'))
      if (state.tools === 'manual') warnings.push(t(lang, 'setup.warn.keepManual'))
      if (state.tools === 'modified') warnings.push(t(lang, 'setup.warn.keepModified'))
      await hostslot()
    } else if (action === 'hook-on' || action === 'hook-off') {
      const why = action === 'hook-on' ? cannotTurnOn(state.tools, lang) : null
      if (why) return refused(why)
      const next = await preview(action === 'hook-on', lang)
      if (next && 'problem' in next) return refused(next.problem)
      if (next) steps.push(action === 'hook-on' ? addHook : takeHook)
      if (action === 'hook-on') await hostslot()
    } else if (action === 'remove') {
      if (state.tools === 'newer') return refused(NEWER(lang))
      const off = await preview(false, lang)
      if (off && 'problem' in off) return refused(t(lang, 'setup.refuse.hookOff', { problem: off.problem }))
      if (off) steps.push(takeHook)
      if (!record) {
        warnings.push(t(lang, off ? 'setup.warn.noRecordOff' : 'setup.warn.noRecord'))
        return { action, steps, warnings, key, restores: false }
      }
      if ('bad' in (await kept(record))) {
        warnings.push(t(lang, off ? 'setup.warn.noBackupOff' : 'setup.warn.noBackup'))
        return { action, steps, warnings, key, restores: false }
      }
      const todo = removalPlan(dir, record, snap.disk)
      const back = [...todo.restore, ...todo.chmodOnly]
      if (Object.keys(record.before).length) steps.push(back.length ? t(lang, 'setup.plan.restoreList', { files: back.join(', ') }) : t(lang, 'setup.plan.restore'))
      if (todo.remove.length) steps.push(t(lang, 'setup.plan.removeNew', { files: todo.remove.map((p) => p.slice(dir.length + 1)).join(', ') }))
      if (todo.kept.length) warnings.push(t(lang, 'setup.warn.keptEdited', { files: todo.kept.join(', ') }))
      steps.push(t(lang, 'setup.plan.keepRest'))
      // What existed before installing is restored so its callers keep working; removing what was newly created would break
      // callers. Those that do not fail without it are left out: without gate.sh and gate_hook.py commands just start
      // (`gate.sh … && exit 75`, and the settings entry calls only if the file exists), and ticket.py is called only inside other
      // tools, which skip it if missing.
      const called = todo.remove.map((p) => p.slice(dir.length + 1)).filter((name) => !HARMLESS.includes(name))
      if (called.length) warnings.push(t(lang, 'setup.warn.callers', { files: called.join(', ') }))
      return { action, steps, warnings, key, restores: Object.keys(record.before).length > 0 }
    }
    return { action, steps, warnings, key, restores: state.restores }
  }

  // ── Writing ──

  /** Write fully beside it, then rename. A file a running bash is reading is never overwritten. */
  async function put(path: string, data: Uint8Array | string, mode: number): Promise<void> {
    const temp = temporary(path)
    try {
      await writeFile(temp, data, { flag: 'wx', mode: 0o600 })
      await chmod(temp, mode)
      await at(`written:${path.slice(path.lastIndexOf('/') + 1)}`)
      await rename(temp, path)
    } finally {
      await unlink(temp).catch(() => {})
    }
  }

  const saveRecord = (record: InstallRecord) => put(`${dir}/${RECORD}`, JSON.stringify(record, null, 2) + '\n', 0o644)

  /** Adds or removes our entry. The reason if it could not; null if done or nothing to do. */
  async function setHook(on: boolean, lang: Lang): Promise<string | null> {
    for (let attempt = 0; attempt < 3; attempt++) {
      const wanted = await change(on, lang)
      if (wanted === null) return null
      if ('problem' in wanted) return wanted.problem
      const { target, text, next } = wanted
      const mode = text === null ? 0o600 : (await stat(target)).mode & 0o777
      if (text !== null) {
        const base = `${target}.bak-${stamp()}`
        for (let n = 1; ; n++) {
          try {
            await copyFile(target, `${base}${n > 1 ? `-${n}` : ''}-mac-load`, 1)
            break
          } catch (error) {
            if (code(error) !== 'EEXIST' || n >= 100) throw error
          }
        }
      }
      const temp = temporary(target)
      try {
        await writeFile(temp, next, { flag: 'wx', mode: 0o600 })
        await chmod(temp, mode)
        await at('settings:before-rename')
        // Read again right before replacing. If someone else changed it, redo from that text.
        if ((await maybe(readFile(target, 'utf8'))) !== text) continue
        if (text === null) await link(temp, target) // if it appeared meanwhile, fail rather than overwrite
        else await rename(temp, target)
      } finally {
        await unlink(temp).catch(() => {})
      }
      const now = hookState(await settingsText())
      if (on ? now === 'on' || now === 'disabled' : now === 'off' || now === 'disabled') return null
      return t(lang, 'setup.result.hookUnverified')
    }
    // mismatched all three times
    return t(lang, 'setup.result.hookRaced')
  }

  /** is what is at the name the same as seen before */
  async function unchanged(name: Name, seen: OnDisk | undefined): Promise<boolean> {
    const found = await onDisk(name)
    return found?.sha === seen?.sha && found?.link === seen?.link
  }

  type Done = { ok: boolean; reason: string | null }
  const no = (reason: string): Done => ({ ok: false, reason })
  const yes: Done = { ok: true, reason: null }

  async function newBackup(): Promise<string> {
    const base = `backup-${stamp()}`
    for (let n = 1; ; n++) {
      const name = n > 1 ? `${base}-${n}` : base
      try {
        await mkdir(`${dir}/${name}`)
        return name
      } catch (error) {
        if (code(error) !== 'EEXIST' || n >= 100) throw error
      }
    }
  }

  /** Turn on if still pending. Cleared from the record only after turning on: if cut off before, resuming turns it on. */
  async function finishHook(record: InstallRecord, lang: Lang): Promise<Done> {
    if (!record.hook) return yes
    if (await maybe(stat(claude))) {
      const problem = await setHook(true, lang).catch((error: unknown) => t(lang, 'setup.result.hookWriteFailed', { code: codeText(error, lang) }))
      if (problem) return no(t(lang, 'setup.result.hookNotOn', { problem }))
    }
    await saveRecord({ ...record, hook: false })
    return yes
  }

  async function install(lang: Lang): Promise<Done> {
    const { disk, source, record } = await snapshot()
    if (record === 'broken') return no(BAD_RECORD(lang))
    const tools = toolsOf({ disk, source, record, recordText: null }, version!)
    if (tools === 'newer') return no(NEWER(lang))
    if (tools === 'current') return finishHook(record!, lang)
    if (FILES.some((n) => disk[n]?.link)) return no(LINKED(lang))

    const { originals, toKeep } = keeping(disk, source, record)
    const before = { ...record?.before }
    if (toKeep.length) {
      const backup = await newBackup()
      for (const name of toKeep) {
        await copyFile(`${dir}/${name}`, `${dir}/${backup}/${name}`, 1)
        if (sha(await readFile(`${dir}/${backup}/${name}`)) !== disk[name]!.sha) return no(t(lang, 'setup.result.backupFailed'))
      }
      for (const name of originals) before[name] = { sha256: disk[name]!.sha, mode: disk[name]!.mode, backup }
    }
    // Auto-queue is turned on only at the first install; resuming and updating follow the record.
    const hook = record ? record.hook : true
    const files: Hashes = { ...record?.files }
    const next = {} as Hashes
    for (const name of FILES) {
      const now = disk[name]
      if (record && now && ours(record, name).includes(now.sha)) files[name] = now.sha
      next[name] = source[name].sha
    }
    await saveRecord({ version: 1, state: 'installing', plugin: version!, hook, files, next, before })
    await at('plan:install')
    for (const name of FILES) {
      const now = disk[name]
      // If a person edited it after the backup, do not overwrite. Pressing again backs up the edit too.
      if (!(await unchanged(name, now))) return no(t(lang, 'setup.result.toolsChanged'))
      if (now?.sha === source[name].sha) {
        if (!(now.mode & 0o100)) await chmod(`${dir}/${name}`, 0o755)
        continue
      }
      await put(`${dir}/${name}`, source[name].data, 0o755)
      await at(`copied:${name}`)
    }
    for (const name of FILES) {
      if ((await onDisk(name))?.sha !== source[name].sha) return no(t(lang, 'setup.result.verifyFailed'))
    }
    const done: InstallRecord = { version: 1, state: 'done', plugin: version!, hook, files: next, before }
    await saveRecord(done)
    return finishHook(done, lang)
  }

  async function remove(lang: Lang): Promise<Done> {
    const first = (await snapshot()).record
    if (first && first !== 'broken' && compare(first.plugin, version!) > 0) return no(NEWER(lang))
    // Turn auto-queue off first. If that fails, do not touch the tools.
    const had = await settingsText().catch(() => null)
    const problem = await setHook(false, lang).catch((error: unknown) => t(lang, 'setup.result.hookWriteFailed', { code: codeText(error, lang) }))
    if (problem) return no(t(lang, 'setup.result.hookOffFailed', { problem }))
    // say it was turned off only if the settings really changed
    const off = had !== (await settingsText().catch(() => null))
    // it may have changed while turning off, so judge from this fresh read
    const { disk, record } = await snapshot()
    if (record === 'broken') return no(off ? t(lang, 'setup.result.badRecordOff') : BAD_RECORD(lang))
    if (!record) return no(t(lang, off ? 'setup.result.noRecordOff' : 'setup.result.noRecord'))

    // if anything to restore is not intact, remove and restore nothing
    const saved = await kept(record)
    if ('bad' in saved) return no(t(lang, off ? 'setup.result.backupBadOff' : 'setup.result.backupBad', { name: saved.bad }))
    const { backups } = saved

    const todo = removalPlan(dir, record, disk)
    await saveRecord({ ...record, state: 'removing', hook: false })
    const removing = new Set(todo.remove)
    await at('plan:remove')
    // reverse of install: check.sh is restored before what it calls
    for (const name of [...FILES].reverse()) {
      const path = `${dir}/${name}`
      if (!todo.restore.includes(name) && !todo.chmodOnly.includes(name) && !removing.has(path)) continue
      // If a person edited it after the judgement, keep it. If they removed it nothing can be lost, so restore the original.
      const gone = !(await onDisk(name))
      if (!gone && !(await unchanged(name, disk[name]))) {
        todo.kept.push(name)
        continue
      }
      if (gone && !record.before[name]) continue
      if (gone || todo.restore.includes(name)) await put(path, backups[name]!, record.before[name]!.mode)
      else if (todo.chmodOnly.includes(name)) await chmod(path, record.before[name]!.mode)
      else await unlink(path)
      await at(`undone:${name}`)
    }
    await unlink(`${dir}/${RECORD}`)
    if (!todo.kept.length) return yes
    const folders = [...new Set(todo.kept.flatMap((name) => record.before[name]?.backup ?? []))]
    const files = todo.kept.join(', ')
    return { ok: true, reason: folders.length ? t(lang, 'setup.result.keptEditedBackup', { files, folders: folders.join(', ') }) : t(lang, 'setup.result.keptEdited', { files }) }
  }

  async function turnHook(on: boolean, lang: Lang): Promise<Done> {
    if (on) {
      const why = cannotTurnOn(toolsOf(await snapshot(), version!), lang)
      if (why) return no(why)
    }
    const problem = await setHook(on, lang)
    if (problem) return no(problem)
    const { record } = await snapshot()
    if (record && record !== 'broken' && record.hook) await saveRecord({ ...record, hook: false })
    return yes
  }

  /** Runs inside a lock; null if another window holds it. A lock older than 60 seconds counts as stalled and only it is removed. */
  async function locked<T>(work: () => Promise<T>): Promise<T | null> {
    await mkdir(dir, { recursive: true })
    const path = `${dir}/${LOCK}`
    const token = `${process.pid} ${o.now()} ${Math.random()}`
    const take = () => writeFile(path, token, { flag: 'wx' }).then(() => true, (error: unknown) => {
      if (code(error) === 'EEXIST') return false
      throw error
    })
    if (!(await take())) {
      const fresh = async (file: string) => {
        const info = await maybe(stat(file))
        return !!info && o.now() - info.mtimeMs <= LOCK_STALE
      }
      if (await fresh(path)) return null
      await at('lock:stale')
      // Removing right away could remove a lock someone else just created. Move it to my own name first, then check it really is old.
      const aside = temporary(path)
      if ((await maybe(rename(path, aside).then(() => true))) !== null) {
        const theirs = await fresh(aside)
        if (theirs) await link(aside, path).catch(() => {})
        await unlink(aside)
        if (theirs) return null
      }
      if (!(await take())) return null
    }
    try {
      return await work()
    } finally {
      if ((await readFile(path, 'utf8').catch(() => null)) === token) await unlink(path).catch(() => {})
    }
  }

  const pythonWorks = () =>
    new Promise<boolean>((resolve) => {
      execFile(python, ['-c', 'import sys; sys.exit(0)'], { timeout: 20_000, maxBuffer: 1 << 16, env: { PATH: '/usr/bin:/bin', HOME: o.home } }, (error) => resolve(!error))
    })

  async function run(action: SetupAction, key: string, lang: Lang): Promise<SetupResult> {
    const answer = async (done: Done): Promise<SetupResult> => ({ ...done, state: await read() })
    if (!ACTIONS.includes(action)) return answer(no(t(lang, 'setup.result.unknownAction')))
    if (!version) return answer(no(NO_VERSION(lang)))
    try {
      // on a Mac without the developer tools, stop before writing anything
      if ((action === 'install' || action === 'hook-on') && !(await pythonWorks())) return answer(no(NO_TOOLS(lang)))
      const done = await locked(async () => {
        if ((await keyOf(action)) !== key) return no(MINE_CHANGED(lang))
        if (action === 'install') return install(lang)
        if (action === 'remove') return remove(lang)
        return turnHook(action === 'hook-on', lang)
      })
      return answer(done ?? no(BUSY(lang)))
    } catch (error) {
      return answer(no(t(lang, 'setup.result.failed', { code: codeText(error, lang) })))
    }
  }

  return { read, plan, run }
}
