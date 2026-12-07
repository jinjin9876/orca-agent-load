// The contract between panel and worker; both look only here. A full command line is never put in any field.
import type { HookState } from './claudeHook'

/** state of the slot sharing tool */
export type SetupTools = 'missing' | 'manual' | 'current' | 'outdated' | 'modified' | 'partial' | 'newer' | 'unread'
export interface SetupState {
  tools: SetupTools
  hook: HookState | 'no-claude'
  /** not yet carried over to Orca's per-account settings copies, so it applies from the next session opened */
  later: boolean
  version: string | null
  /** there are tools from before install; removing restores them */
  restores: boolean
  /** removal stopped midway (tools is partial); pressing Remove again finishes */
  removing: boolean
}
export type SetupAction = 'install' | 'hook-on' | 'hook-off' | 'remove'
export interface SetupPlan {
  action: SetupAction
  /** what pressing does; empty means nothing changes (partial may only finish the record) */
  steps: string[]
  warnings: string[]
  /** checks that what was shown and what is pressed match; empty text means it could not be read */
  key: string
  restores: boolean
}
/** reason may be present even when ok is true (a tool kept because it was edited) */
export interface SetupResult {
  ok: boolean
  reason: string | null
  state: SetupState
}

export type ProcessKind = 'agent' | 'emulator' | 'simulator' | 'build' | 'test' | 'other'
/** bot chat, working agent, unattended run, not a bot (Orca, macOS, other apps), owner unknown */
export type Section = 'chat' | 'worker' | 'auto' | 'other' | 'unknown'
export type AgentState = 'working' | 'waiting' | 'done'
export type WaitReason =
  | 'WAIT_COUNT'
  | 'WAIT_LOAD'
  | 'WAIT_PROJ'
  | 'WAIT_QUICK'
  | 'WAIT_MEM'
  | 'WAIT_TURN'
  | 'HOLD_USAGE'

/** cpu in cores, memory in bytes, gpu in % (null if unread) */
export interface Usage {
  cpu: number
  memory: number
  gpu: number | null
}
/** one row grouping processes of the same kind and name */
export interface Item extends Usage {
  kind: ProcessKind
  name: string
  count: number
  /** start time of the earliest process (ms) */
  startedAt: number
  yielding: boolean
  guess: boolean
  /** this plugin paused or lowered the whole row; pause if both */
  held?: 'pause' | 'lower'
}
/** one unit shown when a bot row is expanded */
export interface Unit extends Usage {
  id: string
  section: Section
  name: string
  state: AgentState | null
  /** one line of what it is doing */
  doing: string | null
  items: Item[]
}
/** owner of a row: an Orca bot ('bot:<bot id>'), a project ('repo:<repository id>') or other ('etc') */
export type OwnerKey = `bot:${string}` | `repo:${string}` | 'etc'
/** Name and colour of one owner; the panel draws from this, not from config. */
export interface OwnerView {
  key: OwnerKey
  name: string
  kind: 'bot' | 'repo' | 'etc'
  /** colours readable on dark and light backgrounds (#rrggbb) */
  color: { dark: string; light: string }
  /** for a bot, the folder name under ~/.orca/bots; the check tool's settings.json (priority, focus) names bots by it */
  folder?: string
}
export interface Group extends Usage {
  /** owner (OwnerKey); a row pulled out of "other" is 'heavy:…' */
  id: string
  name: string
  units: Unit[]
}
export interface BotRef {
  /** owner (OwnerKey) */
  id: string
  name: string
}
/** A bot using a slot or heavy work. starting: it got a slot but its process is not visible yet; guess: the owner is guessed. */
export interface SlotUser extends BotRef {
  starting?: true
  guess?: true
}
/** heavy work without a slot: headless Godot, ffmpeg video jobs, Gradle and Kotlin daemons */
export type WorkKind = 'godot' | 'video' | 'daemon'
export interface HeavyWork {
  kind: WorkKind
  /** one per heavily using process; no maximum */
  users: SlotUser[]
}
export type SlotKind = 'emulator' | 'build' | 'quick'
/** Waiting order. current is the existing way without tickets: whoever checks first starts. */
export type Preset = 'current' | 'fifo' | 'short' | 'rotate' | 'priority' | 'focus'
/** values a person chooses in settings.json */
export interface Settings extends Record<SlotKind, number> {
  auto: boolean
  preset: Preset
  /** bot home folder names, first goes first */
  priority: string[]
  focus: string | null
}
export interface Schedule {
  /** when reading of this value started (ms), compared so a value read before a save does not override it */
  at: number
  settings: Settings
  /** why it cannot be changed; null if it can */
  locked: 'missing' | 'old-scripts' | 'newer' | 'unread' | null
  /** why it runs on defaults because the file is broken */
  problem: string | null
  /**
   * Is the check tool (check.sh) installed. If not, the panel hides the slot and order boxes and shows only how to turn it on.
   * Unreadable counts as installed.
   */
  installed: boolean
}
export interface Slot {
  /** test (screen tests) has a fixed limit that applies only when the Mac is busy, so it is not a setting (SlotKind) */
  kind: SlotKind | 'test'
  /** how many can be used now; smaller than set when lowered automatically */
  max: number
  /** the set number */
  set: number
  /** bots using slots; the length is the number used. Unknown owner has id 'etc'. null if unread. */
  users: SlotUser[] | null
}
export interface Waiting {
  bot: BotRef
  /** emulator, build, test, worker, headless, quick */
  kind: string
  reason: WaitReason
  since: number
  /** start order within the same kind (from 1); null for the current way or without a ticket */
  turn: number | null
  /** expected time (minutes), null if unknown */
  est: number | null
  /** moved forward after waiting over 30 minutes */
  boosted: boolean
}
export interface Progress {
  title: string
  done: number
  total: number
  unit: string
}
export interface Job {
  id: string
  /**
   * Group of a long process. id is the job id without progress, pids are counted in this row, alive includes those not counted yet
   * (too short or using little CPU). The panel uses it to recognise the same row (panel/rows.ts).
   */
  group?: { id: string; pids: readonly number[]; alive: readonly number[] }
  bot: BotRef
  type: Exclude<Section, 'other' | 'unknown'> | 'build' | 'test' | 'process'
  title: string
  state: AgentState
  /** when this state began (agents) or the start time (processes), ms */
  since: number
  /** for a process, the working agent or folder name that started it */
  under: string | null
  /** one line of the last message; not stored */
  last: string | null
  progress: Progress | null
  detail: JobDetail
}
/** Values shown when a job is expanded. Missing values are null and their lines are left out. */
export interface JobDetail {
  /** the last message (up to the 200 characters Orca gives), as received, ending with … if cut; not stored */
  text: string | null
  /** title of the assigned task */
  title: string | null
  /** home shortened to ~ */
  folder: string | null
  branch: string | null
  /** for an agent job the whole work folder, for a process job it and its children; null if no process was found */
  cpu: number | null
  memory: number | null
}
export type ControlAction = 'pause' | 'resume' | 'lower' | 'restore' | 'stop' | 'kill'
/** why it cannot be controlled; targets.ts decides the order and panel/controls.ts has the text */
export type Block = 'unread' | 'chat' | 'agent' | 'unowned' | 'guess' | 'shared' | 'tool' | 'shell' | 'queue' | 'mixed' | 'detached' | 'many'
/** one process row on screen; name is Item.name as is (before a count is appended) */
export interface ControlKey {
  /** Unit.id */
  unit: string
  kind: ProcessKind
  name: string
}
/** one line of the question box: a name only, no command line; depth 1 is something started */
export interface ControlRow {
  name: string
  count: number
  cpu: number
  startedAt: number
  depth: 0 | 1
}
export interface ControlView {
  key: ControlKey
  /** text made by the worker; the panel returns it without interpreting it */
  seen: string
  bot: BotRef
  unitName: string
  rows: ControlRow[]
  actions: ControlAction[]
  block: Block | null
  /** the worker that can be stopped; null if not exactly one */
  worker: { dispatch: string } | null
}
export type ControlReason = 'gone' | 'changed' | 'already' | 'denied' | 'blocked' | 'unsaved' | 'unsupported' | 'failed'
export interface ControlResult {
  done: boolean
  reason: ControlReason | null
  /** number of processes that remain because it did not go as intended */
  left: number
  view: ControlView | null
}
/** answer of stopping a worker; unknown means it could not be confirmed */
export type WorkerStop = 'stopped' | 'gone' | 'unknown' | 'failed'
/** a job this plugin paused or lowered */
export interface Held {
  id: string
  action: 'pause' | 'lower'
  bot: BotRef
  name: string
  key: ControlKey
  since: number
  memory: number
}
/** free disk space (data volume); low when below the threshold */
export interface DiskView {
  free: number
  total: number
  low: boolean
}
/**
 * This week's Claude usage. holds is the number of jobs held back this week because usage was high (null without the check
 * tool's log).
 */
export interface UsageView {
  percent: number
  /** reset time (ms) */
  resetsAt: number
  windowMinutes: number
  holds: number | null
}
/**
 * An emulator whose boot has not finished after 5 minutes while using over 1 core. key is for the row's badge, canStop for the
 * stop button of the warning line.
 */
export interface StuckView {
  serial: string
  minutes: number
  cpu: number
  key: ControlKey | null
  /** the row holds just this emulator and it can be stopped; an old worker does not send it and the panel then shows no button */
  canStop?: boolean
}
export interface ReadError {
  /** human name of the value, e.g. 'GPU' */
  source: string
  message: string
}
export interface Snapshot {
  at: number
  /**
   * The worker's process.platform. Unless 'darwin' (macOS) it is an empty snapshot with nothing read. An old worker does not send
   * it and the panel assumes 'darwin'.
   */
  platform: string
  /** number of projects (repositories) Orca knows; 0 if unread, with the reason in errors */
  repos: number
  cores: number
  /** used is the whole Mac as counted by the kernel; unassigned is what could not be given to processes (kernel, short-lived ones) */
  cpu: { used: number; unassigned: number; busy: boolean } | null
  memory: { total: number; used: number } | null
  /** whole-Mac GPU usage (%) */
  gpu: number | null
  groups: Group[]
  /** names and colours of all bots, projects on screen and "other" */
  owners: OwnerView[]
  slots: Slot[]
  /** null if unread */
  heavyWork: HeavyWork[] | null
  schedule: Schedule
  /** is there a wait log file and was it read */
  hasWaitLog: boolean
  /** time (ms) of the first wait log line (one with a project name); null if none or unread. An old worker does not send it. */
  waitLogSince: number | null
  waiting: Waiting[]
  jobs: Job[]
  /** state of the slot sharing tool and auto-queue; may be the same value for 10 seconds */
  setup: SetupState
  /** jobs this plugin paused or lowered */
  held: Held[]
  /** jobs that quit while paused; included only once, in the snapshot that noticed */
  ended: Held[]
  errors: ReadError[]
  /** free disk space; null if unread (reason in errors). An old worker does not send it. */
  disk?: DiskView | null
  /** weekly Claude usage; null and the box hidden if unread or no Claude. An old worker does not send it. */
  usage?: UsageView | null
  /** emulators stuck while booting; an old worker does not send it */
  stuck?: StuckView[]
}
export interface WaitSummary {
  bot: BotRef
  count: number
  totalMinutes: number
  maxMinutes: number
}

/** period of the record line graph (not requested when the panel chose "while the panel was open") */
export type HistoryRange = '1h' | '24h' | '7d'
/** One point of a line: [time (ms), CPU cores, memory MB, GPU %]. null is a break (Mac asleep or Orca off). */
export type HistoryPoint = [t: number, cpu: number, mem: number | null, gpu: number | null] | null

declare module 'orca' {
  /**
   * Every request input carries lang (the panel's language), used for worker-written text (refusals, errors, confirmation steps).
   * If missing or unknown the worker uses langResolved from storage, then English (an old panel left open with a new worker
   * causes no error).
   */
  interface PluginRequests {
    /** fresh: the user pressed refresh; read everything again without cached values */
    'snapshot.get': { input: { fresh?: boolean; lang?: string }; output: Snapshot }
    /**
     * the values to change and the earlier values the screen saw; if they differ from the file, nothing is written and the current
     * values are returned
     */
    'settings.set': { input: { patch: Partial<Settings>; was: Partial<Settings>; lang?: string }; output: { saved: boolean; reason: string | null; schedule: Schedule } }
    'waits.get': { input: { days: 1 | 3 | 7; lang?: string }; output: WaitSummary[] }
    /** what pressing would change; read only */
    'setup.plan': { input: { action: SetupAction; lang?: string }; output: SetupPlan }
    /** key is the one setup.plan gave; if things changed meanwhile, nothing is done */
    'setup.run': { input: { action: SetupAction; key: string; lang?: string }; output: SetupResult }
    /** reads one row afresh and says what can be done */
    'control.look': { input: { key: ControlKey; lang?: string }; output: ControlView }
    /** seen is what the screen saw (ControlView.seen); if it differs from now, nothing is done */
    'control.run': { input: { key: ControlKey; action: ControlAction; seen: string; lang?: string }; output: ControlResult }
    /** "Resume" in the notice at the top (restore for lowered ones) */
    'control.resume': { input: { id: string; lang?: string }; output: ControlResult }
    /**
     * unit is Unit.id, dispatch comes from ControlView.worker, agent is the row name; if the folder's worker or row differs now,
     * nothing is done
     */
    'worker.stop': { input: { unit: string; dispatch: string; agent: string; lang?: string }; output: { state: WorkerStop } }
    /** the record the worker kept even while the panel was closed; an unknown range is 1 hour */
    'history.get': { input: { range?: string; lang?: string }; output: { range: HistoryRange; points: HistoryPoint[] } }
  }
}
