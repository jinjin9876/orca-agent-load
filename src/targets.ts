// Decides whether one process row on screen may be controlled (the job control rules). Takes values only and calls nothing.
// Owner, kind and who started it are looked at together; if any is unknown, it is blocked.
import { SHARED, TREE_MAX } from './config'
import { AGENT, GRADLE_RUN, heldState, isSpared, unitKey, type HeldPids, type Owned, type Place, type Places, type World } from './owners'
import type { Block, ControlAction, ControlKey } from './protocol'
import { scriptName, type Proc } from './read'

export interface Found {
  /** the top processes of the row */
  roots: Proc[]
  /** processes handled together: parents before children, roots first */
  tree: Proc[]
  place: Place | null
  /** empty when blocked */
  actions: ControlAction[]
  block: Block | null
}

/** claude's executable name is a version number; invoked by another name it is still claude. */
const VERSION_NAME = /^\d+(\.\d+)+$/
const SHELL = /^-?(?:sh|bash|zsh|dash|ksh|csh|tcsh|fish)$/
const QUEUE = /(?:^|[\s'"/])(?:check\.sh|quick\.py|ticket\.py|autoscale\.py)(?=$|[\s'"])/
const QUICK = /(?:^|[\s'"/])quick\.py(?=$|[\s'"])/

const exeName = (p: Proc) => p.command.split(' ')[0].split('/').at(-1) ?? ''
const isAgent = (p: Proc) => AGENT.test(p.command) || VERSION_NAME.test(p.name)
const isShell = (p: Proc) => SHELL.test(p.name) || SHELL.test(exeName(p))
/** a shell without a script file name: the shell that ran a command */
const isBareShell = (p: Proc) => isShell(p) && scriptName(p.command) === null

/** Is the executable at the front of the command line of this shape. A path only among arguments (after ' /' or ' -') is not. */
function executableIn(p: Proc, shape: RegExp): boolean {
  const head = p.command.match(shape)?.[0]
  return head !== undefined && !/ [-/]/.test(head)
}
/** The terminal host (Orca Agents.app) lives outside Orca.app, in the support folder. */
const isOrca = (p: Proc) => executableIn(p, /^\/.*?\/(?:Orca\.app|Application Support\/orca\/daemon-host)\//)
/** Apps a person opens. Python.app is left out: it is a tool that runs scripts. */
const isOtherApp = (p: Proc) => !isOrca(p) && executableIn(p, /^\/.*?\.app\/Contents\/MacOS\//) && !p.command.includes('/Python.app/')

/** tools used by AI agents, Orca or macOS */
function isTool(o: Owned): boolean {
  const p = o.proc
  if ([p.name, o.label, ...p.command.split(' ').slice(0, 3)].some((word) => /mcp/i.test(word))) return true
  return isOrca(p) || p.command.startsWith('/System/') || p.command.startsWith('/usr/libexec/')
}
/** programs shared by several bots */
const isShared = (o: Owned) =>
  o.kind === 'simulator' || o.daemon || isSpared(o.proc) || SHARED.includes(o.proc.name) || SHARED.includes(exeName(o.proc))

/** Itself, then ancestors. launchd (1) and the kernel (0) are not included. */
function chainOf(p: Proc, byPid: ReadonlyMap<number, Proc>): Proc[] {
  const chain: Proc[] = []
  const seen = new Set<number>()
  for (let at: Proc | undefined = p; at && at.pid > 1 && !seen.has(at.pid) && chain.length < 256; at = byPid.get(at.ppid)) {
    seen.add(at.pid)
    chain.push(at)
  }
  return chain
}

/** roots and everything below, parents first. A shared background process is left out along with what is under it. */
export function treeOf(roots: readonly Proc[], procs: readonly Proc[]): Proc[] {
  const children = new Map<number, Proc[]>()
  for (const p of procs) {
    if (p.pid <= 1) continue
    const list = children.get(p.ppid)
    if (list) list.push(p)
    else children.set(p.ppid, [p])
  }
  const tree = [...roots]
  const seen = new Set(roots.map((p) => p.pid))
  for (const p of tree) {
    for (const child of children.get(p.pid) ?? []) {
      if (seen.has(child.pid) || isSpared(child)) continue
      seen.add(child.pid)
      tree.push(child)
    }
  }
  return tree
}

interface Judge {
  owners: ReadonlyMap<number, Owned>
  byPid: ReadonlyMap<number, Proc>
  self: number
}

/** this worker, its ancestors, and what the worker started */
function touchesSelf(j: Judge, p: Proc): boolean {
  const mine = j.byPid.get(j.self)
  if (p.pid === j.self || (mine && chainOf(mine, j.byPid).includes(p))) return true
  return chainOf(p, j.byPid).some((c) => c.pid === j.self || c.ppid === j.self)
}

/** is this one thing under the tree something that must not be mixed in */
function foreign(j: Judge, p: Proc, bot: string): boolean {
  const o = j.owners.get(p.pid)
  return !o || isAgent(p) || o.place?.bot !== bot || o.guess || isShared(o) || isTool(o) || isBareShell(p) || touchesSelf(j, p)
}

/**
 * May children that appeared during an action be handled too. Not if 'queue' or 'mixed'.
 * allowUnknown: tolerate those that became ownerless because the parent ended (only while finishing a stop).
 */
export function judgeInside(j: Judge, procs: readonly Proc[], bot: string, allowUnknown = false): Block | null {
  if (procs.some((p) => QUEUE.test(p.command))) return 'queue'
  const mixed = procs.some((p) => {
    const o = j.owners.get(p.pid)
    if (!allowUnknown || !o || o.place?.bot) return foreign(j, p, bot)
    return isAgent(p) || isShared(o) || isTool(o) || isBareShell(p) || touchesSelf(j, p)
  })
  return mixed ? 'mixed' : null
}

/** traces of a terminal a person types in: login, or a shell started without a task (-zsh, zsh -il) */
const isTerminal = (p: Proc) =>
  p.name === 'login' || (isShell(p) && p.command.split(' ').slice(1).every((a) => a === '' || (a.startsWith('-') && !/^-[a-z]*c$/i.test(a))))

/**
 * It is not certain who started it. If no agent did and Orca, an app or a terminal is above it, a person may have typed it.
 * Even if the folder belongs to a bot, it cannot be called the bot's work for sure.
 */
function detached(w: World, places: Places, j: Judge, root: Proc): boolean {
  const above = chainOf(root, j.byPid).slice(1)
  if (above.some(isAgent)) return false
  if (above.some((p) => isOrca(p) || isOtherApp(p) || isTerminal(p))) return true
  // Detached. Look only at its own folder, never an ancestor's.
  const section = places.placeOf(w.cwds.get(root.pid))?.section
  return section !== 'worker' && section !== 'auto'
}

function blockOf(w: World, places: Places, j: Judge, roots: readonly Proc[], tree: readonly Proc[]): Block | null {
  const own = roots.map((p) => j.owners.get(p.pid)!)
  const bot = own[0].place?.bot
  /** the agent that started it and the process right below that agent */
  const spawner = (p: Proc) => {
    const chain = chainOf(p, j.byPid)
    const at = chain.findIndex((c, i) => i > 0 && isAgent(c))
    return at < 0 ? null : { agent: chain[at], child: chain[at - 1] }
  }
  // the first match from the top wins
  if (own.some((o) => AGENT.test(o.proc.command) && o.place?.section === 'chat')) return 'chat'
  if (own.some((o) => AGENT.test(o.proc.command))) return 'agent'
  if (!bot || own.some((o) => !o.place?.bot)) return 'unowned'
  if (own.some((o) => o.guess)) return 'guess'
  if (own.some(isShared)) return 'shared'
  const underAgent = (p: Proc) => {
    const from = spawner(p)
    return from !== null && !isShell(from.child)
  }
  if (own.some((o) => isTool(o) || VERSION_NAME.test(o.proc.name) || underAgent(o.proc))) return 'tool'
  if (roots.some(isBareShell)) return 'shell'
  if (tree.some((p) => QUEUE.test(p.command))) return 'queue'
  const othersAgent = (p: Proc) => {
    const from = spawner(p)
    return from !== null && j.owners.get(from.agent.pid)?.place?.bot !== bot
  }
  if (own.some((o) => o.place?.bot !== bot) || tree.slice(roots.length).some((p) => foreign(j, p, bot))) return 'mixed'
  if (roots.some((p) => touchesSelf(j, p) || othersAgent(p))) return 'mixed'
  if (roots.some((p) => detached(w, places, j, p))) return 'detached'
  if (tree.length > TREE_MAX) return 'many'
  return null
}

/** Which buttons work per kind. Paused and lowered jobs show the way back. */
function actionsFor(tree: readonly Proc[], root: Proc, held: HeldPids, byPid: ReadonlyMap<number, Proc>): ControlAction[] {
  if (heldState(tree, held, byPid) === 'pause') return ['resume', 'stop']
  // Gradle's work is done by a daemon: pausing or lowering the front process leaves the build running.
  const gradle = tree.some((p) => p.name === 'java' && GRADLE_RUN.test(p.command))
  const emulator = tree.some((p) => p.name.startsWith('qemu-system'))
  // quick.py's 10-minute limit keeps running while paused.
  const quick = chainOf(root, byPid).slice(1).some((p) => QUICK.test(p.command))
  const paused = tree.some((p) => held.get(p.pid) === 'pause')
  const lowered = tree.some((p) => held.get(p.pid) === 'lower')
  const lowest = tree.every((p) => p.pri <= 4)
  const out: (ControlAction | false)[] = [
    !gradle && !emulator && !quick && 'pause',
    paused && 'resume',
    lowered ? 'restore' : !gradle && !lowest && 'lower',
    'stop'
  ]
  return out.filter((a) => a !== false)
}

/** null if there is no such row. self is this worker's pid. */
export function findTargets(
  w: World, owners: ReadonlyMap<number, Owned>, places: Places, key: ControlKey, held: HeldPids, self: number
): Found | null {
  const byPid = new Map(w.procs.map((p) => [p.pid, p]))
  const members = w.procs.filter((p) => {
    const o = owners.get(p.pid)
    return p.pid > 1 && !p.zombie && o !== undefined && o.kind === key.kind && o.label === key.name && unitKey(o.place, o.kind, p, w.lang)[0] === key.unit
  })
  const inLine = new Set(members.map((p) => p.pid))
  const roots = members.filter((p) => !chainOf(p, byPid).slice(1).some((up) => inLine.has(up.pid))).sort((a, b) => a.pid - b.pid)
  if (!roots.length) return null
  const tree = treeOf(roots, w.procs).filter((p) => !p.zombie)
  const block = blockOf(w, places, { owners, byPid, self }, roots, tree)
  return {
    roots, tree, block,
    place: owners.get(roots[0].pid)!.place,
    actions: block ? [] : actionsFor(tree, roots[0], held, byPid)
  }
}
