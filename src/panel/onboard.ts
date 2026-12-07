// Tells a first-time user what to do in one line instead of an empty screen. Only decides what to say; view.ts draws it.
// A hint line is not an error: it is separate from the box for values that could not be read (problems in view.ts), and no
// line appears just because the worker failed to read something.

export type OnboardTab = 'now' | 'wait' | 'work' | 'all'
export interface OnboardState {
  /** the worker's process.platform; the panel fills in 'darwin' if an old worker does not send it */
  platform: string
  /** number of projects (repositories) Orca knows */
  repos: number
  /** is the check tool (slot sharing) installed */
  installed: boolean
  /** is auto-queue (the Claude hook) of slot sharing on, with the Remove button visible */
  hookOn: boolean
  /** number of jobs on screen (before filtering) */
  tasks: number
}
export interface Onboard {
  tab: OnboardTab
  /** language key */
  key: string
}

/**
 * Runs on macOS only. Elsewhere every tab shows just this line and no other hint (the worker read nothing, so other values
 * mean nothing).
 */
export const MAC = 'darwin'

/** The lines for each situation, in the order Now, Queue, Jobs. */
export function onboarding(state: OnboardState): Onboard[] {
  if (state.platform !== MAC) return [{ tab: 'all', key: 'common.onboard.platform' }]
  const out: Onboard[] = []
  if (state.repos === 0) out.push({ tab: 'now', key: 'now.onboard.repos' })
  if (!state.installed) out.push({ tab: 'wait', key: 'wait.log.setup' })
  if (state.hookOn) out.push({ tab: 'wait', key: 'setup.panel.removeFirst' })
  if (state.tasks === 0) out.push({ tab: 'work', key: 'work.onboard.none' })
  return out
}
