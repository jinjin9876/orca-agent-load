// Finds the owner (bot, work folder) of each process and groups them into bot rows.
import { AUTO_SUFFIX, ETC, HEAVY, PATHS, SPARED, WORK_CPU } from './config'
import { locate, repoByRemote, type DiscoveredRepo, type Discovery, type RemoteInfo } from './discover'
import { t, type Lang, type Vars } from './i18n/index'
import { cleanName, repoNameOf } from './names'
import type { AgentState, BotRef, Group, HeavyWork, Item, Job, JobDetail, OwnerKey, ProcessKind, Section, Unit, Usage, WorkKind } from './protocol'
import { HEADLESS_BROWSER, oneLine, scriptName, type AgentRow, type Proc, type ProgressFile, type Worktree } from './read'
import { simulatorProject, type LogRow } from './waits'

export interface Place {
  /** unit key: top path of the work folder */
  id: string
  /** the project name the check scripts write (repository name, spaces as _); null for a bot folder */
  project: string | null
  /** owner of this folder: the bot if there is one, else the project */
  owner: OwnerKey
  /** The bot owner: inside a bot folder, a work folder a bot created, or a project the user linked to a bot. Controls require it. */
  bot: OwnerKey | null
  section: Exclude<Section, 'other' | 'unknown'>
  name: string
}

export interface World {
  /** language for text (names, reasons unread); the request's language */
  lang: Lang
  /** ms */
  now: number
  home: string
  procs: readonly Proc[]
  cwds: ReadonlyMap<number, string>
  cpu: ReadonlyMap<number, number>
  /** cpu minus the share of ended children; used to pick long-running jobs */
  own: ReadonlyMap<number, number>
  /** null if unreadable */
  gpu: ReadonlyMap<number, number> | null
  worktrees: readonly Worktree[]
  /** the "project name → bot folder name" the user wrote in plugin storage */
  projectBots: Readonly<Record<string, string>>
  /** bots and repositories Orca knows (work folders from the same moment as worktrees) */
  discovery: Discovery
  /** folders Orca does not know → repository found by git remote; folders are process working folders as is */
  remotes: ReadonlyMap<string, RemoteInfo>
  simulators: ReadonlyMap<string, string>
  log: readonly LogRow[]
  progress: readonly ProgressFile[]
  /** CPU (cores) not attributed to any process */
  unassigned: number
}

export interface Owned {
  proc: Proc
  kind: ProcessKind
  label: string
  /** Gradle and Kotlin daemons (reused by the next build). Known by kind, not by label: labels differ per language. */
  daemon: boolean
  place: Place | null
  guess: boolean
}

export const AGENT = /^(?:\S*\/)?(?:node \S*\/)?(claude|codex)(?= |$)/
const APP = /^\/(?:Applications|System|Library|Users)\/.*?([^/]+)\.app\//
const ORCA_APP = /^\/Applications\/Orca\.app\//
/**
 * The front process that asked for a build. gradlew and gradle made by Gradle 9 start with -jar and no main class name.
 * Only the jar right after -jar counts (not another jar or a path given as an argument after options).
 */
export const GRADLE_RUN = /GradleWrapperMain|org\.gradle\.launcher\.GradleMain| -jar (?:(?! --?[A-Za-z]|\.jar )[^"])*\/(?:gradle-wrapper|gradle-(?:gradle|gui)-cli-main-[\w.-]+)\.jar(?= |$)/
const SIM_UDID = /^\S*launchd_sim .*\/Devices\/([0-9A-F-]{36})\//

// The two functions below match build_pids and emu_pids of check.sh. Only the executable position is checked, so a grep or
// shell that merely names it in arguments is not counted.
// Gradle is an executable named java matching GRADLE_RUN (gradle_pids of check.sh). Daemons do not match GRADLE_RUN.
export function isBuildSlot(p: Proc): boolean {
  return (p.name === 'java' && GRADLE_RUN.test(p.command)) || p.name === 'xcodebuild' || /^[^ ]*godot[^ ]* .*--export/i.test(p.command)
}
export function isEmulatorSlot(p: Proc): boolean {
  return /^[^ ]*qemu-system/.test(p.command)
}
/** MAX_TEST of check.sh; neither automatic adjustment nor settings change it. */
export const TEST_MAX = 4
/**
 * Exactly test_pids of check.sh: the executable name (ucomm, 16 characters) is a browser and there is no --type= (helper
 * process). Shells or greps that just name it are not counted. Must equal what the check script enforces: change it together
 * with check.sh.
 */
export function isTestSlot(p: Proc): boolean {
  return /^(chrome-headless-|Google Chrome fo|headless_shell)/.test(p.name) && !p.command.includes('--type=')
}

const DAEMON_MAIN = /(?:^| )org\.(?:gradle\.launcher\.daemon\.bootstrap\.GradleDaemon|jetbrains\.kotlin\.daemon\.KotlinCompileDaemon)(?: |$)/
/** Kinds of heavy work without a slot. The executable name is checked first, so a shell or grep naming it in arguments is not one. */
export function workKind(p: Proc): WorkKind | null {
  // exports are counted under build slots
  if (/^godot/i.test(p.name) && / --headless(?: |$)/.test(p.command) && !p.command.includes(' --export')) return 'godot'
  if (/^ffmpeg(?:$|-)/.test(p.name)) return 'video'
  if (p.name === 'java' && DAEMON_MAIN.test(p.command)) return 'daemon'
  return null
}

/** Runs without a person, like claude -p. Orca chats pass --input-format to keep receiving messages. */
function isHeadless(p: Proc): boolean {
  const [head, name] = p.command.match(AGENT) ?? []
  if (!head || p.command.includes('--input-format')) return false
  const args = p.command.slice(head.length).trim().split(' ')
  if (name === 'codex') return args[0] === 'exec'
  // Look only at option positions so a -p inside the instructions (such as mkdir -p) does not match: skip each option and its
  // one value.
  for (let i = 0; args[i]?.startsWith('-'); i++) {
    if (args[i] === '-p' || args[i] === '--print') return true
    const flagOnly = /^--(?:dangerously-skip-permissions|verbose|continue|ide)$|^-c$|=/.test(args[i])
    if (!flagOnly && args[i + 1] && !args[i + 1].startsWith('-')) i++
  }
  return false
}

/**
 * Kind and name to show (text in lang) and whether it is a daemon. Only fixed pieces (emulator name) are taken from the
 * command line.
 */
function classify(p: Proc, lang: Lang): [ProcessKind, string, boolean] {
  const agent = p.command.match(AGENT)
  if (agent) return ['agent', agent[1], false]
  if (p.name.startsWith('qemu-system')) {
    const avd = p.command.match(/ (?:-avd |@)([\w.-]+)/)?.[1]
    return ['emulator', avd ? t(lang, 'controls.name.emulatorNamed', { name: avd.replaceAll('_', ' ') }) : t(lang, 'controls.name.emulatorAndroid'), false]
  }
  if (p.name === 'java') {
    if (GRADLE_RUN.test(p.command)) return ['build', t(lang, 'controls.name.gradleBuild'), false]
    if (p.command.includes('GradleDaemon')) return ['build', t(lang, 'controls.name.gradleDaemon'), true]
    if (/KotlinCompileDaemon|kotlin-daemon/.test(p.command)) return ['build', t(lang, 'controls.name.kotlinDaemon'), true]
  }
  if (p.name === 'xcodebuild') return ['build', t(lang, 'controls.name.xcodebuild'), false]
  if (/^godot/i.test(p.name) && p.command.includes('--export')) return ['build', t(lang, 'controls.name.godotExport'), false]
  if (HEADLESS_BROWSER.test(p.name)) return ['test', t(lang, 'controls.name.headlessChrome'), false]
  // claude's executable name is its version number, so a tool calling itself by another name shows as e.g. '2.1.333'.
  if (ORCA_APP.test(p.command)) return ['other', 'Orca', false]
  return ['other', /^\d+(\.\d+)+$/.test(p.name) ? t(lang, 'controls.name.claudeTool') : (scriptName(p.command) ?? p.name), false]
}

/**
 * The name the check script writes in the log (column-splitting characters as _, up to 80). Same as clean_chars in
 * scheduler/check.sh.
 */
const plain = cleanName
const baseName = (path: string): string => path.slice(path.lastIndexOf('/') + 1)

export function createPlaces(w: Pick<World, 'home' | 'worktrees' | 'projectBots' | 'lang' | 'discovery' | 'remotes'>) {
  const d = w.discovery
  const under = (path: string, root: string) => path === root || path.startsWith(root + '/')
  const botsDir = `${w.home}/${PATHS.bots}`
  const names = new Map<OwnerKey, string>([
    ...d.bots.map((b): [OwnerKey, string] => [`bot:${b.id}`, b.name]),
    ...d.repos.map((r): [OwnerKey, string] => [`repo:${r.id}`, r.name]),
    [ETC.id, t(w.lang, ETC.nameKey)]
  ])
  const ownerName = (key: OwnerKey): string => names.get(key) ?? key

  /** the user's "project → bot", looked up by repository name or folder name */
  function tableBot(repo: DiscoveredRepo): OwnerKey | null {
    for (const name of new Set([plain(repo.name), repo.name, baseName(repo.path), plain(baseName(repo.path)), plain(repoNameOf(repo.path))])) {
      const folder = w.projectBots[name]
      const bot = typeof folder === 'string' ? d.bots.find((b) => b.folder === folder) : undefined
      if (bot) return `bot:${bot.id}`
    }
    return null
  }

  function placeOf(cwd: string | undefined): Place | null {
    if (!cwd) return null
    const found = locate(cwd, d, w.home)
    if (found?.folder != null) {
      return { id: found.path, project: null, owner: found.owner, bot: found.owner, section: 'chat', name: ownerName(found.owner) }
    }
    // Neither a work folder nor a repository: see whether it is a folder with the same remote as a known repository (a separate
    // clone for unattended runs).
    const remote = found ? undefined : w.remotes.get(cwd)
    const repo = found ? found.repo : remote ? repoByRemote(d, remote.remote) : null
    const auto = !found && repo !== null
    if (!found && !repo) return null
    const bot = found?.bot ?? (repo ? tableBot(repo) : null)
    const owner: OwnerKey | null = bot ?? (repo ? `repo:${repo.id}` : null)
    if (!owner) return null
    const root = found?.path ?? remote!.root
    const tree = w.worktrees.filter((t) => under(cwd, t.path)).sort((a, b) => b.path.length - a.path.length)[0]
    return {
      id: auto ? root : (tree?.path ?? root),
      project: repo ? (cleanName(repoNameOf(repo.path)) || plain(repo.name)) : null,
      owner,
      bot,
      section: auto ? 'auto' : 'worker',
      name: auto ? baseName(root) : (tree?.displayName ?? repo?.name ?? ownerName(owner))
    }
  }

  /**
   * The project name the check scripts (resolve_proj in check.sh, project_of_dir in ticket.py) write from this folder, found in
   * the same order: 1. a bot folder has no name (null). 2. under a repository Orca knows or its work folder, the name from the
   * repository path (in place of git's common folder name). 3. else <X> of $HOME/work/<X>/… or $HOME/orca/workspaces/<X>/…
   * (-auto stays). 4. else null. The last folder name is never used.
   */
  function folderOf(cwd: string | undefined): string | null {
    if (!cwd) return null
    const dir = cwd.replace(/\/+$/, '')
    const home = w.home.replace(/\/+$/, '')
    if (dir.startsWith(`${home}/${PATHS.bots}/`) && dir.length > home.length + PATHS.bots.length + 2) return null
    const repo = locate(dir, d, w.home)?.repo
    if (repo) return cleanName(repoNameOf(repo.path)) || null
    for (const root of [PATHS.workspaces, PATHS.projects]) {
      const prefix = `${home}/${root}/`
      if (dir.startsWith(prefix)) return cleanName(dir.slice(prefix.length).split('/')[0]) || null
    }
    return null
  }

  /** project column of history.log: project name, 'bot:<folder>', or '-' if no name */
  function placeOfLog(project: string): Place | null {
    if (project.startsWith('bot:')) return placeOf(`${botsDir}/${project.slice(4)}`)
    if (project === '-') return null
    const base = project.endsWith(AUTO_SUFFIX) ? project.slice(0, -AUTO_SUFFIX.length) : project
    const repo = d.repos.find((r) => plain(r.name) === base || baseName(r.path) === base || plain(baseName(r.path)) === base || plain(repoNameOf(r.path)) === base)
    const place = repo ? placeOf(repo.path) : null
    if (!repo || !place) return null
    return base === project ? place : { ...place, id: `${repo.path}${AUTO_SUFFIX}`, section: 'auto', name: project }
  }

  const refOf = (place: Place | null): BotRef =>
    place ? { id: place.owner, name: ownerName(place.owner) } : { id: ETC.id, name: t(w.lang, 'now.about.unknown') }

  return { placeOf, placeOfLog, folderOf, refOf, ownerName }
}

export type Places = ReturnType<typeof createPlaces>

/** Decides kind and owner of each process, in this order. */
export function findOwners(w: World, places: Places): Map<number, Owned> {
  const byPid = new Map(w.procs.map((p) => [p.pid, p]))
  const placeCache = new Map<number, Place | null>()
  const placeAt = (pid: number) => {
    if (!placeCache.has(pid)) placeCache.set(pid, places.placeOf(w.cwds.get(pid)))
    return placeCache.get(pid) ?? null
  }
  const chainOf = (p: Proc) => {
    const chain = [p]
    for (let up = byPid.get(p.ppid); up && chain.length < 64 && !chain.includes(up); up = byPid.get(up.ppid)) chain.push(up)
    return chain
  }

  const out = new Map<number, Owned>()
  for (const p of w.procs) {
    const chain = chainOf(p)
    const spots = chain.map((c) => placeAt(c.pid))
    const first = spots.find((s) => s?.bot) ?? spots.find(Boolean) ?? null
    // If the agent that started it belongs to the same bot, group it under that agent (a build a worker started in another folder
    // is the worker's too).
    const at = chain.findIndex((c, i) => AGENT.test(c.command) && spots[i] && spots[i].owner === first?.owner)
    let place = at >= 0 ? spots[at] : first
    if (place && at >= 0 && place.section !== 'auto' && isHeadless(chain[at])) {
      place = { ...place, id: place.id + '#auto', section: 'auto' }
    }

    const sim = chain.find((c) => SIM_UDID.test(c.command))
    let kind: ProcessKind
    let label: string
    let daemon = false
    if (sim) {
      kind = 'simulator'
      label = t(w.lang, 'controls.name.simulatorNamed', { name: w.simulators.get(sim.command.match(SIM_UDID)![1]) ?? 'iOS' })
    } else {
      ;[kind, label, daemon] = classify(p, w.lang)
      // what a build, emulator or screen test started joins that row
      for (let i = 1; kind === 'other' && i < chain.length; i++) {
        const [k, l, d] = classify(chain[i], w.lang)
        if (k === 'agent') break
        if (k !== 'other') [kind, label, daemon] = [k, l, d]
      }
    }
    // Apps that are not a bot's are grouped under one app name including helper processes.
    if (kind === 'other' && !place) label = p.command.match(APP)?.[1] ?? label
    out.set(p.pid, { proc: p, kind, label, daemon, place, guess: false })
  }

  // From here on are guesses for what the working folder could not place.
  const owned = [...out.values()]
  const agentPlaces = owned.filter((o) => o.kind === 'agent' && o.place).map((o) => o.place!)
  /** if exactly one place has an agent working on the project, that place; else the project folder */
  const placeForProject = (project: string): Place | null => {
    const found = new Map(agentPlaces.filter((s) => s.project === project).map((s) => [s.id, s]))
    return found.size === 1 ? [...found.values()][0] : places.placeOfLog(project)
  }
  const running = new Map(
    owned.filter((o) => o.place?.project && GRADLE_RUN.test(o.proc.command) && o.kind === 'build').map((o) => [o.place!.id, o.place!])
  )
  const gradleProjects = new Set([...running.values()].map((s) => s.project!))
  const simPlaces = new Map<string, Place | null>()
  for (const o of owned) {
    if (o.place) continue
    if (o.kind === 'simulator') {
      const root = chainOf(o.proc).find((c) => SIM_UDID.test(c.command))!
      const udid = root.command.match(SIM_UDID)![1]
      if (!simPlaces.has(udid)) {
        const project = simulatorProject(w.log, w.now / 1000 - root.age)
        simPlaces.set(udid, project ? placeForProject(project) : null)
      }
      o.place = simPlaces.get(udid) ?? null
    } else if (o.kind === 'build' && o.daemon && gradleProjects.size === 1) {
      o.place = running.size === 1 ? [...running.values()][0] : placeForProject([...gradleProjects][0])
    }
    o.guess = o.place !== null
  }
  return out
}

const STATES: Record<string, AgentState> = { working: 'working', blocked: 'waiting', waiting: 'waiting', done: 'done' }
const DAY = 86_400_000

/** Representative agent of a unit: working, then waiting for a reply, then finished; ties to the most recent */
function mainAgent(agents: readonly AgentRow[]): AgentRow | null {
  const rank = (a: AgentRow) => ['working', 'waiting', 'done'].indexOf(STATES[a.state] ?? 'done')
  return [...agents].sort((a, b) => rank(a) - rank(b) || b.stateStartedAt - a.stateStartedAt)[0] ?? null
}
/** What it does: a task title differing from the unit name, else the last message */
function doingOf(agent: AgentRow, name: string): string | null {
  const title = agent.taskTitle ?? agent.conversationName
  return title && title !== name && title !== 'main' ? oneLine(title) : oneLine(agent.lastAssistantMessage)
}

const ZERO = { cpu: 0, memory: 0 }
function add(to: Usage, from: Usage): void {
  to.cpu += from.cpu
  to.memory += from.memory
  if (from.gpu !== null) to.gpu = (to.gpu ?? 0) + from.gpu
}

/** Miscellaneous processes: keep the few that use noticeably much and fold the rest into one row. */
const KEEP_OTHERS = 6
type Row = Item & { yieldCpu: number }
function foldOthers(items: Row[], lang: Lang): Row[] {
  const weight = (i: Item) => i.cpu + (i.gpu ?? 0) / 10 + i.memory / 4e9
  items.sort((a, b) => weight(b) - weight(a))
  const others = items.filter((i) => i.kind === 'other')
  const seen = others.filter((i) => i.cpu >= 0.05 || i.memory >= 50e6 || (i.gpu ?? 0) >= 0.5)
  // Heavy ones are not folded even past six, so they can be pulled into their own row.
  const heavy = (i: Row) => i.cpu >= HEAVY.cpu / 2 || i.memory >= HEAVY.memory / 2 || (i.gpu ?? 0) >= HEAVY.gpu / 2
  const big = seen.filter((i, at) => at < KEEP_OTHERS || heavy(i))
  // Paused or lowered rows must show even if nearly idle, so they can be restored.
  big.push(...others.filter((i) => i.held && !big.includes(i)))
  const rest = others.filter((i) => !big.includes(i))
  if (rest.length < 2) return items
  const fold: Row = { ...rest[0], ...ZERO, gpu: rest[0].gpu === null ? null : 0, count: 0, yieldCpu: 0, name: '' }
  for (const i of rest) {
    add(fold, i)
    fold.count += i.count
    fold.yieldCpu += i.yieldCpu
    fold.startedAt = Math.min(fold.startedAt, i.startedAt)
  }
  fold.name = t(lang, 'common.fold', { n: fold.count })
  return [...items.filter((i) => !rest.includes(i)), fold]
}

/** One unit on screen: [key, section, name]. The same key is used when choosing a row to control. */
export function unitKey(place: Place | null, kind: ProcessKind, p: Proc, lang: Lang): [string, Section, string] {
  if (place) return [place.id, place.section, place.name]
  if (kind !== 'other' && kind !== 'agent') return ['unknown', 'unknown', t(lang, 'now.about.unknown')]
  if (ORCA_APP.test(p.command)) return ['orca', 'other', 'Orca']
  if (/^\/(System|usr|sbin|bin|Library\/Apple)\//.test(p.command)) return ['mac', 'other', t(lang, 'now.about.mac')]
  return ['apps', 'other', t(lang, 'now.unit.apps')]
}

/**
 * Background processes shared by several or used by others too. Even under some job, never handled together with it.
 * Gradle and Kotlin daemons are reused by the next build; netsimd is shared by several emulators.
 */
export function isSpared(p: Proc): boolean {
  if (SPARED.includes(p.name)) return true
  return p.name === 'java' && !GRADLE_RUN.test(p.command) && /GradleDaemon|KotlinCompileDaemon|kotlin-daemon/.test(p.command)
}

/** stopped by a signal, or lowered; only what this plugin did is in held */
export type HeldPids = ReadonlyMap<number, 'pause' | 'lower'>
/**
 * State of several processes as a whole; those not handled together and ended ones are not looked at.
 * pause: all recorded and stopped. lower: all at PRI 4 or below, each recorded or started by a recorded one. Both → pause.
 */
export function heldState(procs: readonly Proc[], held: HeldPids, byPid: ReadonlyMap<number, Proc>): 'pause' | 'lower' | null {
  const live = procs.filter((p) => !p.zombie && !isSpared(p))
  if (!held.size || !live.length) return null
  if (live.every((p) => held.get(p.pid) === 'pause' && p.stopped)) return 'pause'
  // a child born after lowering starts low and has no record
  const bornOfHeld = (p: Proc) => {
    for (let up: Proc | undefined = p, i = 0; up && i < 64; up = byPid.get(up.ppid), i++) if (held.has(up.pid)) return true
    return false
  }
  return live.every((p) => p.pri <= 4 && bornOfHeld(p)) && live.some((p) => held.has(p.pid)) ? 'lower' : null
}

export function buildGroups(w: World, owners: ReadonlyMap<number, Owned>, places: Places, held: HeldPids = new Map()): Group[] {
  const gpu0 = w.gpu ? 0 : null
  // Create bots and projects in the order Orca knows them first, then drop owners using nothing. "Other" always exists.
  const groups = new Map<string, Group>(
    [...w.discovery.bots.map((b) => `bot:${b.id}`), ...w.discovery.repos.map((r) => `repo:${r.id}`), ETC.id].map((id) => [id, { id, name: places.ownerName(id as OwnerKey), ...ZERO, gpu: gpu0, units: [] }])
  )
  const units = new Map<string, Unit>()
  const items = new Map<string, Row>()
  const rows = new Map<Unit, Row[]>()
  const procsOf = new Map<Row, Proc[]>()

  const unitFor = (place: Place | null, kind: ProcessKind, p: Proc): Unit => {
    const [key, section, name] = unitKey(place, kind, p, w.lang)
    let unit = units.get(key)
    if (!unit) {
      const agents = w.worktrees.find((t) => t.path === key)?.agents ?? []
      const agent = mainAgent(agents)
      const state = agent ? (STATES[agent.state] ?? null) : section === 'auto' ? 'working' : null
      unit = { id: key, section, name, state, doing: agent && state !== 'done' ? doingOf(agent, name) : null, ...ZERO, gpu: gpu0, items: [] }
      units.set(key, unit)
      const group = groups.get(place?.owner ?? '') ?? groups.get(ETC.id)!
      group.units.push(unit)
    }
    return unit
  }

  for (const { proc: p, kind, label, place, guess } of owners.values()) {
    const unit = unitFor(place, kind, p)
    const key = `${unit.id}\n${kind}\n${label}`
    const use: Usage = { cpu: w.cpu.get(p.pid) ?? 0, memory: p.rss, gpu: w.gpu ? (w.gpu.get(p.pid) ?? 0) : null }
    const startedAt = w.now - p.age * 1000
    let item = items.get(key)
    if (!item) {
      item = { kind, name: label, count: 0, startedAt, yielding: false, guess, yieldCpu: 0, ...ZERO, gpu: gpu0 }
      items.set(key, item)
      rows.set(unit, [...(rows.get(unit) ?? []), item])
    }
    if (held.size) procsOf.set(item, [...(procsOf.get(item) ?? []), p])
    item.count++
    item.startedAt = Math.min(item.startedAt, startedAt)
    // headless Chrome lowers its own priority but is not yielding work (as in check.sh)
    if (p.pri <= 20 && kind !== 'test') item.yieldCpu += use.cpu
    add(item, use)
    add(unit, use)
    add(groups.get(place?.owner ?? '') ?? groups.get(ETC.id)!, use)
  }

  if (w.unassigned > 0) {
    const etc = groups.get(ETC.id)!
    let mac = units.get('mac')
    if (!mac) etc.units.push((mac = { id: 'mac', section: 'other', name: t(w.lang, 'now.about.mac'), state: null, doing: null, ...ZERO, gpu: gpu0, items: [] }))
    const use: Usage = { cpu: w.unassigned, memory: 0, gpu: gpu0 }
    add(mac, use)
    add(etc, use)
  }

  if (procsOf.size) {
    const byPid = new Map(w.procs.map((p) => [p.pid, p]))
    for (const [item, procs] of procsOf) {
      const state = heldState(procs, held, byPid)
      if (state) item.held = state
    }
  }

  const order: Section[] = ['chat', 'worker', 'auto', 'other', 'unknown']
  for (const group of groups.values()) {
    for (const unit of group.units) {
      unit.items = foldOthers(rows.get(unit) ?? [], w.lang).map(({ yieldCpu, ...item }) => ({
        ...item, yielding: yieldCpu >= 0.05 && yieldCpu * 2 >= item.cpu
      }))
      if (unit.id === 'mac' && w.unassigned > 0) {
        unit.items.unshift({ kind: 'other', name: t(w.lang, 'now.item.macInternal'), count: 0, startedAt: w.now, yielding: false, guess: false, cpu: w.unassigned, memory: 0, gpu: gpu0 })
      }
    }
    group.units.sort((a, b) => order.indexOf(a.section) - order.indexOf(b.section) || b.cpu - a.cpu)
  }
  return [...groups.values()].filter((g) => g.id === ETC.id || g.units.length > 0)
}

const WORK_KINDS: readonly WorkKind[] = ['godot', 'video', 'daemon']
/** owners of what is using heavily now, per kind */
export function buildHeavyWork(w: World, owners: ReadonlyMap<number, Owned>, places: Places): HeavyWork[] {
  const heavy = (p: Proc) => (w.cpu.get(p.pid) ?? 0) >= WORK_CPU || p.rss >= HEAVY.memory || (w.gpu?.get(p.pid) ?? 0) >= HEAVY.gpu
  return WORK_KINDS.map((kind) => ({
    kind,
    users: w.procs.filter((p) => workKind(p) === kind && heavy(p)).map((p) => {
      const owned = owners.get(p.pid)
      return { ...places.refOf(owned?.place ?? null), ...(owned?.guess && { guess: true as const }) }
    })
  }))
}

/** Length at which Orca (worktree ps) cuts the last message: an observed value; some arrive cut mid-sentence at 199 characters. */
const ORCA_CUT = 200

const LONG = 600
const LONG_CPU = 0.2

/** Jobs tab rows: agents, unattended runs, long-running processes and jobs that reported progress */
export function buildJobs(w: World, owners: ReadonlyMap<number, Owned>, places: Places): Job[] {
  const jobs: Job[] = []
  const pidJob = new Map<number, Job>()
  /** below, t also names a worktree, so text is built through this name */
  const tr = (key: string, vars?: Vars) => t(w.lang, key, vars)

  const children = new Map<number, number[]>()
  for (const p of w.procs) children.set(p.ppid, [...(children.get(p.ppid) ?? []), p.pid])
  /** total CPU and memory of these processes; unknown if none is found */
  const usage = (pids: readonly number[]): Pick<JobDetail, 'cpu' | 'memory'> => {
    const found = new Set(pids.filter((pid) => owners.has(pid)))
    if (!found.size) return { cpu: null, memory: null }
    let cpu = 0
    let memory = 0
    for (const pid of found) {
      cpu += w.cpu.get(pid) ?? 0
      memory += owners.get(pid)!.proc.rss
    }
    return { cpu, memory }
  }
  const withChildren = (pids: readonly number[]): number[] => {
    const all = new Set(pids)
    for (const pid of all) for (const child of children.get(pid) ?? []) all.add(child)
    return [...all]
  }
  /** folder and branch; id is the top path of the work folder */
  const where = (id: string | undefined) => {
    const path = id?.replace(/#auto$/, '')
    const branch = w.worktrees.find((t) => t.path === path)?.branch?.replace(/^refs\/heads\//, '')
    const folder = path?.startsWith(w.home + '/') ? '~' + path.slice(w.home.length) : path
    return { folder: folder ?? null, branch: branch || null }
  }
  const noWords = { text: null, title: null }

  for (const t of w.worktrees) {
    const place = places.placeOf(t.path)
    const live = t.agents.filter((a) => STATES[a.state] !== 'done')
    const done = mainAgent(t.agents)
    // A finished one shows only if no agent is working in the folder, just the last one, and within a day.
    // Bot chats are always open, so "finished" only means resting: left out.
    const recent = done && place?.section !== 'chat' && w.now - done.stateStartedAt < DAY
    const show = live.length ? live : recent ? [done] : []
    show.forEach((a, i) => {
      const last = oneLine(a.lastAssistantMessage)
      const said = a.lastAssistantMessage?.trim() ? a.lastAssistantMessage : null
      const clipped = said !== null && said.length >= ORCA_CUT - 1
      const title = a.taskTitle ?? a.conversationName
      jobs.push({
        id: `agent:${t.path}:${a.paneKey ?? i}`,
        bot: places.refOf(place),
        type: place?.section ?? 'worker',
        title: place?.section === 'chat' ? tr('common.chat') : (place?.name ?? t.displayName),
        state: STATES[a.state] ?? 'working',
        since: a.stateStartedAt,
        under: null,
        last: last ?? doingOf(a, place?.name ?? t.displayName),
        progress: null,
        detail: {
          // strip a half character (surrogate) left at the end
          text: clipped ? said.slice(0, ORCA_CUT).replace(/[\uD800-\uDBFF]$/, '') + '…' : said,
          title: title && title !== 'main' ? title : null,
          ...where(t.path),
          // a guessed owner is not added as if it were certain
          ...usage([...owners.values()].filter((o) => !o.guess && o.place?.id.replace(/#auto$/, '') === t.path).map((o) => o.proc.pid))
        }
      })
    })
  }

  const groups = new Map<string, Owned[]>()
  /** every live one per group, including those too short or using too little CPU to count in a row */
  const members = new Map<string, number[]>()
  for (const o of owners.values()) {
    const { proc: p, kind, place } = o
    if (isHeadless(p) && place) {
      // a claude -p called again by an unattended run is the same row
      let up = owners.get(p.ppid)
      for (let i = 0; up && !isHeadless(up.proc) && i < 64; i++) up = owners.get(up.proc.ppid)
      if (up && isHeadless(up.proc)) continue
      const job: Job = {
        id: `auto:${p.pid}`, bot: places.refOf(place), type: 'auto', title: place.name, state: 'working',
        since: w.now - p.age * 1000, under: null, last: null, progress: null,
        detail: { ...noWords, ...where(place.id), ...usage(withChildren([p.pid])) }
      }
      jobs.push(job)
      pidJob.set(p.pid, job)
      continue
    }
    if (kind === 'agent' || kind === 'simulator' || kind === 'emulator') continue
    // ended but not yet reaped is not a running job
    if (p.zombie || (!place && kind === 'other')) continue
    // those detached to launchd are unrelated, so they are not grouped
    const key = p.ppid === 1 ? `pid:${p.pid}` : `ppid:${p.ppid}:${place?.id}:${o.label}`
    members.set(key, [...(members.get(key) ?? []), p.pid])
    // only directly used CPU, so a long-open shell reaping short commands is not seen as long-running work
    if (p.age < LONG || (w.own.get(p.pid) ?? 0) < LONG_CPU) continue
    groups.set(key, [...(groups.get(key) ?? []), o])
  }
  for (const [key, list] of groups) {
    const top = list.reduce((a, b) => ((w.cpu.get(b.proc.pid) ?? 0) > (w.cpu.get(a.proc.pid) ?? 0) ? b : a))
    const job: Job = {
      id: key,
      group: { id: key, pids: list.map((o) => o.proc.pid), alive: members.get(key)! },
      bot: places.refOf(top.place),
      type: top.kind === 'build' || top.kind === 'test' ? top.kind : 'process',
      title: list.length > 1 ? tr('work.job.many', { label: top.label, n: list.length }) : top.label,
      state: 'working',
      since: w.now - Math.max(...list.map((o) => o.proc.age)) * 1000,
      under: top.place?.name ?? null,
      last: null,
      progress: null,
      detail: { ...noWords, ...where(top.guess ? undefined : top.place?.id), ...usage(withChildren(list.map((o) => o.proc.pid))) }
    }
    jobs.push(job)
    for (const o of list) pidJob.set(o.proc.pid, job)
  }

  /** Of two files with the same pid and title only the newer is used. One dated in the future only if nothing else fits. */
  const newer = (a: ProgressFile, b: ProgressFile) => {
    const ahead = (f: ProgressFile) => Number(f.updatedAt > w.now / 1000 + 60)
    return (ahead(b) - ahead(a) || a.updatedAt - b.updatedAt || a.done - b.done) > 0
  }
  const reports = new Map<string, ProgressFile>()
  for (const f of w.progress) {
    const self = owners.get(f.pid)
    if (!self || self.proc.zombie || w.now / 1000 - f.updatedAt > 1800) continue
    // a process born after the file was written means the pid was reused (ps age is in seconds, so allow a little)
    if (w.now / 1000 - self.proc.age > f.updatedAt + 3) continue
    const id = `progress:${f.pid}:${f.title}`
    const other = reports.get(id)
    if (!other || newer(f, other)) reports.set(id, f)
  }
  // Which long row takes it is decided by what does not change (pid and title). Deciding by modification time would make two
  // rows swap contents whenever they update in turn.
  const inOrder = [...reports].sort(([, a], [, b]) => a.pid - b.pid || (a.title < b.title ? -1 : 1))
  /**
   * The row each progress attaches to: its own first, and only the rest attach to a child's row (so a parent's progress does not
   * take the row of what a child left).
   */
  const claims = new Map<string, Job>()
  const claim = (id: string, pids: readonly number[]) => {
    const claimed = new Set(claims.values())
    const job = pids.map((pid) => pidJob.get(pid)).find((j) => j && !claimed.has(j))
    if (job) claims.set(id, job)
  }
  for (const [id, f] of inOrder) claim(id, [f.pid])
  for (const [id, f] of inOrder) if (!claims.has(id)) claim(id, children.get(f.pid) ?? [])
  for (const [id, f] of inOrder) {
    const self = owners.get(f.pid)!
    const progress = { title: f.title, done: f.done, total: f.total, unit: f.unit }
    const job = claims.get(id)
    if (job) {
      job.progress = progress
      if (job.type !== 'auto') {
        job.title = f.title
        // When CPU drops the long row disappears and only the progress remains. group is still sent so the panel links the same row.
        job.id = id
        const mine = [...pidJob].filter(([, j]) => j === job).map(([pid]) => pid)
        Object.assign(job.detail, usage(withChildren([f.pid, ...mine])))
      }
      continue
    }
    const place = self.place ?? places.placeOfLog(f.project || '-')
    jobs.push({
      id, bot: places.refOf(place), type: 'process', title: f.title, state: 'working',
      since: w.now - self.proc.age * 1000, under: place?.name ?? null, last: null, progress,
      detail: { ...noWords, ...where(self.guess ? undefined : self.place?.id), ...usage(withChildren([f.pid])) }
    })
  }

  // in order of start; finished ones last, most recent first
  return jobs.sort((a, b) =>
    (a.state === 'done') !== (b.state === 'done') ? (a.state === 'done' ? 1 : -1) : a.state === 'done' ? b.since - a.since : a.since - b.since
  )
}
