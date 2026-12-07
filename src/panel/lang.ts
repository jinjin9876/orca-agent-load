// Choosing the language: draws the ⋯ menu in the header and keeps the choice in step with plugin storage.
// In storage, lang is { choice: 'auto' | language code } and langResolved is the language the panel settled on (used by the
// worker when it writes text without a panel).
import { LANG_NAMES, LANGS, type Lang } from '../i18n'
import { html, type Html } from './html'
import { ICON, svg } from './parts'
import { T } from './tr'

/** 'auto' follows Orca's UI language (then the OS language). */
export type LangChoice = 'auto' | Lang
/** order of menu rows: automatic, then every language */
export const MENU: readonly LangChoice[] = ['auto', ...LANGS]

export interface LangState {
  /** is the language menu open */
  langOpen: boolean
  /** The user's choice; 'auto' if nothing is stored or it is broken. */
  langChoice: LangChoice
  /** The language "automatic" would use (Orca's current one), shown on the automatic row. */
  langAuto: Lang
}
export const noLang: LangState = { langOpen: false, langChoice: 'auto', langAuto: 'en' }

export const LANG_KEY = 'lang'
export const RESOLVED_KEY = 'langResolved'

const isChoice = (value: unknown): value is LangChoice => typeof value === 'string' && (MENU as readonly string[]).includes(value)

/** Reads the stored value. 'auto' if it is not { choice } or unknown. */
export function readChoice(stored: unknown): LangChoice {
  if (typeof stored !== 'object' || stored === null || Array.isArray(stored)) return 'auto'
  const choice = (stored as { choice?: unknown }).choice
  return isChoice(choice) ? choice : 'auto'
}
/** the shape written to storage */
export const choiceValue = (choice: LangChoice): { choice: LangChoice } => ({ choice })

// ── Drawing ────────────────────────────────────────────

/** The ⋯ button in the header and, when open, the list under it, inside the same wrapper (.fresh). */
export function langBlock(s: LangState): Html {
  const open = s.langOpen
  const button = html`<button type="button" data-k="lang" data-act="lang-menu" aria-haspopup="menu" aria-expanded="${String(open)}" ${open && html`aria-controls="lang-menu"`} aria-label="${T('common.lang.menu')}" title="${T('common.lang.menu')}">${svg(ICON.dots, 14, 'bold')}</button>`
  return html`${button}${open && langMenu(s)}`
}

function langMenu(s: LangState): Html {
  return html`<div class="lang-menu" id="lang-menu" data-k="lang-menu" role="menu" aria-label="${T('common.lang.menu')}">${MENU.map((choice) => {
    const checked = choice === s.langChoice
    // Language names are not translated but written in their own script; lang sets the font and pronunciation.
    const name = choice === 'auto' ? T('common.lang.auto', { name: LANG_NAMES[s.langAuto] }) : LANG_NAMES[choice]
    return html`<button type="button" class="lang-item" data-k="lang-pick:${choice}" data-act="lang-pick" data-value="${choice}" role="menuitemradio" aria-checked="${String(checked)}" tabindex="${checked ? 0 : -1}" ${choice !== 'auto' && html`lang="${choice}"`}>${name}</button>`
  })}</div>`
}

// ── Opening, choosing, syncing with storage ────────────

export interface JsonStore {
  get(key: string): Promise<unknown>
  set(key: string, value: string | { choice: LangChoice }): Promise<void>
}
export interface LangHost {
  state: LangState & { lang: Lang }
  storage: JsonStore
  /** the language for "automatic": Orca's UI language, then the OS language */
  auto(): Lang
  render(): void
  /** focus the element with this data-k */
  focus(key: string): void
  /**
   * The language or choice changed and the state was updated. refetch means the language in use differs (text written by the
   * worker must be read again).
   */
  changed(refetch: boolean): void
}

export function createLang(host: LangHost) {
  const { state, storage } = host
  /** increases on every user choice; answers of reads started before it are dropped */
  let version = 0
  /** number of choices being written; while not 0, change notices from my own writes are ignored */
  let pending = 0
  let failed = false
  let turn: Promise<void> = Promise.resolve()

  /** Applies to the state. True if the language in use changed. */
  function adopt(choice: LangChoice): boolean {
    const auto = host.auto()
    const lang = choice === 'auto' ? auto : choice
    const was = state.lang
    state.langChoice = choice
    state.langAuto = auto
    state.lang = lang
    return lang !== was
  }

  /**
   * Sync with the stored value. If the user chose while reading, the user wins.
   * If it cannot be read, change nothing. If langResolved differs from the settled language, write it.
   * notify: whether to announce a change (on first open the caller draws everything at once).
   */
  async function follow(notify: boolean): Promise<void> {
    const mine = version
    let stored: unknown
    let resolved: unknown
    try {
      stored = await storage.get(LANG_KEY)
      resolved = await storage.get(RESOLVED_KEY)
    } catch {
      return
    }
    if (mine !== version || pending > 0) return
    const before = state.langChoice
    const refetch = adopt(readChoice(stored))
    if (notify && (refetch || before !== state.langChoice)) host.changed(refetch)
    if (resolved !== state.lang) await storage.set(RESOLVED_KEY, state.lang).catch(() => {})
  }

  function write(choice: LangChoice, lang: Lang): void {
    if (pending === 0) failed = false
    pending++
    turn = turn.then(async () => {
      try {
        await storage.set(LANG_KEY, choiceValue(choice))
        await storage.set(RESOLVED_KEY, lang)
      } catch {
        // even if saving fails, the screen goes to the chosen language
        failed = true
      }
      pending--
      // Follow what another panel wrote meanwhile. If my write failed, do not go back to the old stored value.
      if (pending === 0 && !failed) await follow(true)
    })
  }

  function open(): void {
    state.langOpen = true
    host.render()
    host.focus(`lang-pick:${state.langChoice}`)
  }
  /** true if something was closed */
  function close(refocus: boolean): boolean {
    if (!state.langOpen) return false
    state.langOpen = false
    host.render()
    if (refocus) host.focus('lang')
    return true
  }

  return {
    toggle(): void {
      if (state.langOpen) close(true)
      else open()
    },
    close,
    /** Choosing from the open list. Choosing the current one only closes it. */
    pick(value: string): void {
      if (!state.langOpen || !isChoice(value)) return
      close(true)
      if (value === state.langChoice) return
      version++
      const refetch = adopt(value)
      host.changed(refetch)
      write(value, state.lang)
    },
    /** Arrows, Home, End; true if handled. Enter and Space are left to the button's default, and Tab closes as focus leaves. */
    key(at: string, key: string): boolean {
      if (at === 'lang') {
        if (state.langOpen || (key !== 'ArrowDown' && key !== 'ArrowUp')) return false
        open()
        return true
      }
      const [column, value = ''] = at.split(':')
      if (!state.langOpen || column !== 'lang-pick' || !isChoice(value)) return false
      const i = MENU.indexOf(value)
      const to = key === 'ArrowDown' ? i + 1 : key === 'ArrowUp' ? i - 1 : key === 'Home' ? 0 : key === 'End' ? MENU.length - 1 : null
      if (to === null) return false
      host.focus(`lang-pick:${MENU[Math.max(0, Math.min(MENU.length - 1, to))]}`)
      return true
    },
    /** Once when the panel opens. Only applies what was read; the caller draws. */
    load: () => follow(false),
    /** notice that a storage key changed */
    onChange(key: string): void {
      if ((key === LANG_KEY || key === RESOLVED_KEY) && pending === 0) void follow(true)
    }
  }
}
