// Thresholds and folder places. Names, colours and tables of bots and projects are not in the code (discover.ts reads what
// Orca knows).

/** The name is a key (common.other), resolved in the request's language when drawn. */
export const ETC = { id: 'etc', nameKey: 'common.other', dark: '#6e6e6e', light: '#b0b0b0' } as const

/**
 * Thresholds for pulling heavy things in "other" (apps, the Mac, simulators with unknown owner) into their own rows.
 * Pulled out after using this much for `up` seconds and put back after being under half for `down` seconds. At most `max` rows.
 */
export const HEAVY = { cpu: 1, memory: 2 * 1024 ** 3, gpu: 10, up: 10, down: 30, max: 3 } as const
/**
 * Only the "other heavy work" of a slot counts CPU from this value (cores); memory and GPU use HEAVY.
 * A single-threaded program working flat out measures 0.98 to 1.01 cores, so with a threshold of 1 core it would come and go.
 */
export const WORK_CPU = 0.9

/** Programs shared by several bots. Nothing with one of these names is ever controlled. */
export const SHARED: readonly string[] = ['adb']
/** Never handled together with the job that started it: several emulators share it. */
export const SPARED: readonly string[] = ['netsimd']
/** largest tree handled at once */
export const TREE_MAX = 200
/**
 * Waiting times for controls (ms). Stopping gives time to clean up (longer for emulators), checking every poll.
 * rescans: most times new children are looked for again when pausing or lowering.
 * reads, settle: how often ps is read when deciding by priority, and the gap. During an exec PRI is briefly read as another
 * value (0, 31, 46).
 */
export const CONTROL = { stop: 5_000, emulator: 25_000, kill: 2_000, poll: 250, rescans: 5, reads: 3, settle: 100 } as const
/**
 * How long the panel waits for the answer to a control (ms). Orca's default is 30 seconds and the maximum 120.
 * run: stopping an emulator answers after waiting 25 seconds and reading again; it may also wait for an earlier press.
 * worker: reads the worker list and calls worker-stop with a 30-second limit.
 */
export const REQUEST = { run: 40_000, worker: 45_000, setup: 30_000 } as const

/** places under the home folder */
export const PATHS = {
  /** <bot>/ */
  bots: '.orca/bots',
  /** <project>/<name>/ */
  workspaces: 'orca/workspaces',
  /** <project>/, unattended runs <project>-auto/ */
  projects: 'work',
  /**
   * Check tool, slot settings and wait log. Without check.sh the Queue tab hides the slot and order boxes and shows only how to
   * turn it on.
   */
  macLoad: '.orca/bots/_shared/mac-load',
  /** written by tools/progress.sh */
  progress: '.orca/bots/_shared/progress'
} as const
export const AUTO_SUFFIX = '-auto'
