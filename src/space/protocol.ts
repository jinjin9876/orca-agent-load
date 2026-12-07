// Contract between panel and worker for the Storage tab; the shapes of requests and events are only here.
// Paths are neither sent to nor received from the panel. The panel only returns item ids the worker made (wt:, br:, tmp:, cache:).
import type { CacheMode } from '../remove'

export type SpaceGroup = 'worktree' | 'branch' | 'tmp' | 'cache' | 'info'

export interface SpaceRow {
  /** wt:<instance id>, br:<repository id>:<branch>, tmp:<name>, cache:<kind> */
  id: string
  group: SpaceGroup
  /** row name; for cache and info a language key (space.cache.*), otherwise shown as is */
  name: string
  /** small text under the row, such as the branch name */
  sub: string | null
  /** the original long name of a temp folder, shown in the tooltip and preview */
  full: string | null
  /** key and name for grouping finished branches per repository */
  repo: string | null
  repoName: string | null
  /** null if not measured */
  bytes: number | null
  verdict: 'remove' | 'keep' | 'sizeOnly'
  /** why it is kept (language keys); empty for a row that can go */
  reasons: string[]
  /** value for the reason text (the first three ignored file names) */
  detail: string | null
  mode: CacheMode | null
  /** cache: why it cannot be cleared now (language key) */
  blocked: string | null
}

export interface SpaceDisk {
  free: number
  total: number
}
/** Why one source could not be read: a key and values, not text, so the panel writes it in its language. */
export interface SpaceWhy {
  /** name of the unread source (language key) */
  source: string
  /** for per-repository reads, its display name (no path); otherwise null */
  repo: string | null
  /** language key of the reason (space.why.*) */
  key: string
  vars?: Record<string, string | number>
}
export interface SpaceSnapshot {
  /** when it was scanned (ms) */
  at: number
  rows: SpaceRow[]
  disk: SpaceDisk | null
  /** names of unread sources (language keys) */
  errors: string[]
  /** reasons of unread sources (at most 8 lines); values saved by 0.8.0 lack it */
  why?: SpaceWhy[]
  /** number of reasons beyond 8 not shown; 0 if absent */
  whyMore?: number
}

export interface SpacePlanRow {
  id: string
  /** a line such as 'Work folder: Sample App / fix-login' (in the request's language) */
  what: string
  /** extra text such as the original name of a temp folder */
  sub: string | null
  bytes: number | null
  /** how it is removed */
  how: string
  warn: string[]
}
export interface SpacePlan {
  rows: SpacePlanRow[]
  /** sum of those with known size */
  total: number
  /** the part of it moved to the Trash, which frees space only after emptying it */
  bin: number
  /** cautions for the whole rather than per row (when sizes were measured, the Trash and so on), in the request's language */
  notes: string[]
  /** what is not removed now and why (in the request's language) */
  blocked: { id: string; name: string; reason: string }[]
  /** checks that what was previewed and what is pressed match; null if there is nothing to remove */
  key: string | null
  /** when the shown sizes were measured; null if never */
  measuredAt: number | null
  /** Checking is not finished: call space.planWait again with this id. The other fields are empty and key is null then. */
  pending?: string
}
export interface SpaceDone {
  runId: string
  /** things changed meanwhile, so nothing was done */
  changed: boolean
  removed: string[]
  kept: { id: string; name: string; reason: string }[]
  freed: number
  /** the part moved to the Trash, which frees space only after emptying it */
  binned: number
}
/** received at once when the panel opens: the last scan, what is happening now, and a removal result not yet acknowledged */
export interface SpaceGet {
  snapshot: SpaceSnapshot | null
  busy: 'scan' | 'run' | null
  progress: SpaceProgress | null
  done: SpaceDone | null
}
export interface SpaceProgress {
  scanId: string
  done: number
  total: number
  current: string | null
}

declare module 'orca' {
  interface PluginRequests {
    /** The last scan (snapshot null if never) and what is happening now, so closing and reopening the panel continues. */
    'space.get': { input: { lang?: string }; output: SpaceGet }
    /** Returns a scanId at once and scans in the background. If already scanning or removing, scanId is null and busy says which. */
    'space.scan': { input: { lang?: string }; output: { scanId: string | null; busy: 'scan' | 'run' | null } }
    'space.cancel': { input: { scanId: string }; output: { cancelled: boolean } }
    /** items are row ids (at most 200). Judged again now; only what can be removed is included, with a key. */
    'space.plan': { input: { items: string[]; lang?: string }; output: SpacePlan }
    /** Called when space.plan returned pending. An unknown id (the worker restarted) is refused. */
    'space.planWait': { input: { planId: string; lang?: string }; output: SpacePlan }
    /** key is from space.plan (within 10 minutes). Returns a runId at once and removes in the background. */
    'space.run': { input: { key: string; lang?: string }; output: { runId: string | null; reason: 'busy' | 'changed' | 'already' | null } }
    /**
     * Only the row id is sent (no path: the worker finds it again by id). opened is self if the folder opened, parent if it was
     * missing and a parent opened, null if nothing opened.
     */
    'space.reveal': { input: { id: string; lang?: string }; output: { opened: 'self' | 'parent' | null } }
  }
  interface PluginPanelEvents {
    'space.progress': SpaceProgress
    'space.result': SpaceSnapshot & { scanId: string }
    'space.done': SpaceDone
    /** what is being scanned or removed, null if nothing, so several panels see the same */
    'space.busy': { busy: 'scan' | 'run' | null }
  }
}
