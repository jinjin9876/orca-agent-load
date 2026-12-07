// Help of the Queue tab: the (i) buttons and box text, opening and closing, and placement.
import { assert, test } from 'orca/testing'
import { AT, busy, idle, waits } from '../fixtures/screens'
import type { SetupState, Snapshot } from '../protocol'
import { t } from '../i18n'
import { noControls } from './controls'
import { createHelp, HELP, helpBody, noHelp, placeTip, type HelpState } from './help'
import { noHeavy } from './heavy'
import { noLang } from './lang'
import { noOrder } from './plan'
import { noSetup } from './setup'
import { view, type State } from './view'

const state = (more: Partial<State> = {}): State => ({
  lang: 'ko', now: AT, tab: 'wait', metric: 'cpu', filter: 'all', days: 1, open: [], every: 3, openJobs: [], draft: null, saveError: null, heavy: noHeavy,
  snapshot: busy, failed: null, failingSince: {}, history: [], waits: { days: 1, list: waits[1] }, waitsFailed: false,
  ...noControls, ...noSetup, ...noHelp, ...noOrder, ...noLang, ...more
})
const screen = (more?: Partial<State>) => view(state(more)).text
const plain = (text: string) => text.replace(/<[^>]*>/g, '|').replace(/\|[\s|]*/g, '|').replaceAll('&#39;', "'").replaceAll('&lt;', '<')

/** places that need an explanation */
const KEYS = ['order', 'seats', 'emulator', 'build', 'quick', 'test', 'heavy', 'waiting', 'long', 'setup']
const BANNED = /스크립트|훅|파일|옛 판|새 판|형식/
const HANJA = /[\u3400-\u9fff\uf900-\ufaff]/
// HELP holds keys; the test reads the Korean text.
const ko = (key: string) => t('ko', key)
const words = (key: string) => {
  const entry = HELP[key as keyof typeof HELP]
  return [entry.title, ...entry.parts.flatMap((p) => [p.head ?? '', p.text ?? '', ...(p.list ?? [])])].map(ko).join(' ')
}
const icons = (html: string) => [...html.matchAll(/<button[^>]*data-k="help:([^"]*)"[^>]*>/g)].map((m) => m[1])
/** HTML of the open help box, or null */
const bubble = (html: string) => html.match(/<div id="tip"[\s\S]*<!--\/tip-->/)?.[0] ?? null

test('every place that needs one has help', () => {
  assert.deepEqual(Object.keys(HELP).sort(), [...KEYS].sort())
  assert.deepEqual(icons(screen()).sort(), [...KEYS].sort())
})

test('help text uses plain words only, without Hanja or developer wording', () => {
  for (const key of KEYS) {
    assert.ok(words(key).length > 40, key)
    assert.ok(!BANNED.test(words(key)), `${key}: ${words(key).match(BANNED)?.[0]}`)
    assert.ok(!HANJA.test(words(key)), `${key}: Hanja`)
  }
})

test('slot sharing help: auto-queue, what it does not catch, and turning off versus removing', () => {
  const out = words('setup')
  for (const want of ['저절로 줄 서기', 'Codex', 'npm run', 'MCP', '터미널', "'저절로 줄 서기 끄기'", "'제거'", 'Claude 설정', '설치 전', '남']) {
    assert.ok(out.includes(want), `'${want}' missing: ${out}`)
  }
})

test('help text does not fix slot counts that depend on settings', () => {
  for (const key of KEYS) assert.ok(!/\d+\s*자리|\d+개까지|최대 \d/.test(words(key)), words(key))
})

test('help button: no native title, has a name, and announces being open', () => {
  const buttons = [...screen().matchAll(/<button[^>]*data-k="help:[^"]*"[^>]*>/g)].map((m) => m[0])
  assert.equal(buttons.length, KEYS.length)
  for (const button of buttons) {
    assert.ok(!/ title=/.test(button), button)
    assert.match(button, /aria-label="[^"]+ 설명"/)
    assert.match(button, /aria-expanded="false"/)
    assert.ok(!button.includes('aria-describedby'))
  }
  const open = screen({ tip: { key: 'seats', pinned: false } })
  assert.match(open, /<button[^>]*data-k="help:seats"[^>]*aria-expanded="true"[^>]*aria-describedby="tip"/)
  assert.equal((open.match(/aria-describedby="tip"/g) ?? []).length, 1)
})

test('help box: only the open one shows, and closed means no help text on screen', () => {
  assert.equal(bubble(screen()), null)
  const out = bubble(screen({ tip: { key: 'quick', pinned: true } }))!
  assert.ok(plain(out).includes(`|${ko(HELP.quick.title)}|`), out)
  assert.ok(!out.includes(' title='))
  assert.match(out, /role="tooltip"/)
  assert.equal((screen({ tip: { key: 'quick', pinned: true } }).match(/role="tooltip"/g) ?? []).length, 1)
})

test('a value without help creates nothing', () => {
  for (const key of ['', 'nope', '__proto__', 'constructor', 'toString']) {
    assert.equal(bubble(screen({ tip: { key, pinned: true } })), null, key)
  }
})

test('help exists only on the Queue tab and after values are read', () => {
  for (const tab of ['now', 'work'] as const) {
    const out = screen({ tab, tip: { key: 'order', pinned: true } })
    assert.deepEqual([icons(out), bubble(out)], [[], null], tab)
  }
  const loading = screen({ snapshot: null, tip: { key: 'order', pinned: true } })
  assert.deepEqual([icons(loading), bubble(loading)], [[], null])
})

test('help can be read even without the tool or with the order locked, and follows the screen text rules', () => {
  const setup: SetupState = { tools: 'missing', hook: 'off', later: false, version: null, restores: false, removing: false }
  const missing: Snapshot = { ...busy, setup, schedule: { ...busy.schedule, locked: 'missing' } }
  assert.deepEqual(icons(screen({ snapshot: missing })).sort(), [...KEYS].sort())
  for (const key of KEYS) {
    const out = screen({ snapshot: missing, tip: { key, pinned: true } })
    assert.ok(bubble(out), key)
    assert.ok(!BANNED.test(plain(out)), plain(out).match(BANNED)?.[0])
  }
})

test('while changing slot counts there is no help button for the slots that disappeared', () => {
  const was = { emulator: 2, build: 3, quick: 1, auto: true }
  const out = screen({ draft: { now: was, was } })
  assert.ok(!icons(out).includes('emulator'))
})

test('help text is not interpreted as HTML', () => {
  const evil = '<img src=x onerror="1">'
  const out = helpBody({ title: evil, parts: [{ head: evil, text: evil, list: [evil] }] }).text
  assert.ok(!out.includes('<img'), out)
  assert.equal((out.match(/&lt;img/g) ?? []).length, 4)
})

test('even on an idle screen the help box has no empty-value text', () => {
  for (const key of KEYS) assert.ok(!/undefined|NaN|\[object/.test(screen({ snapshot: idle, tip: { key, pinned: false } })), key)
})

// ── opening and closing ──────────────────

function harness() {
  const s: HelpState = { ...noHelp }
  let renders = 0
  let waiting: (() => void) | null = null
  const help = createHelp({
    state: s,
    render: () => void renders++,
    later: (run) => {
      waiting = run
      return () => {
        if (waiting === run) waiting = null
      }
    }
  })
  const tick = () => {
    const run = waiting
    waiting = null
    run?.()
  }
  return { s, help, tick, pending: () => waiting !== null, renders: () => renders }
}

test('hovering opens, leaving closes after a moment', () => {
  const { s, help, tick, pending } = harness()
  help.over('seats')
  assert.deepEqual(s.tip, { key: 'seats', pinned: false })
  help.out('seats')
  assert.deepEqual([s.tip?.key, pending()], ['seats', true])
  // moving into the help box does not close it
  help.over('seats')
  assert.equal(pending(), false)
  help.out('seats')
  tick()
  assert.equal(s.tip, null)
})

test('a click pins it, another click closes', () => {
  const { s, help, tick } = harness()
  help.over('build')
  help.press('build')
  assert.deepEqual(s.tip, { key: 'build', pinned: true })
  help.out('build')
  tick()
  assert.deepEqual(s.tip, { key: 'build', pinned: true })
  // while pinned, passing hovers do not change it, a click does
  help.over('quick')
  assert.equal(s.tip?.key, 'build')
  help.out('quick')
  tick()
  assert.equal(s.tip?.key, 'build')
  help.press('quick')
  assert.deepEqual(s.tip, { key: 'quick', pinned: true })
  help.press('quick')
  assert.equal(s.tip, null)
})

test('keyboard focus opens, losing focus closes, and with focus it stays even if the mouse leaves', () => {
  const { s, help, tick } = harness()
  help.focus('order')
  assert.deepEqual(s.tip, { key: 'order', pinned: false })
  help.over('order')
  help.out('order')
  tick()
  assert.equal(s.tip?.key, 'order')
  help.blur('order')
  assert.equal(s.tip, null)
  // another button losing focus does not close the current help
  help.press('long')
  help.blur('order')
  assert.equal((s.tip as HelpState['tip'])?.key, 'long')
  help.focus('order')
  assert.deepEqual(s.tip, { key: 'order', pinned: false })
})

test('after focus vanished with nowhere to go, leaving with the mouse closes it', () => {
  const { s, help, tick } = harness()
  help.focus('quick')
  help.unfocus('quick')
  assert.equal(s.tip?.key, 'quick')
  help.over('quick')
  help.out('quick')
  tick()
  assert.equal(s.tip, null)
})

test('help text does not claim things the code does not do', () => {
  // slot card users are not marked "estimate" (collect.ts); only heavy work is
  assert.ok(!words('seats').includes('추정'))
  assert.ok(words('heavy').includes('추정'))
  // waiting time sums everything first, then drops only bots under a minute (totals in waits.ts)
  assert.ok(words('long').includes('1분이 안 되는'))
  // with 0 quick lanes it queues in the normal line only for about 10 minutes (quick.py)
  assert.ok(words('quick').includes('10분 남짓만'))
})

test('closes on Esc and outside press; false if there was nothing to close', () => {
  const { s, help, tick } = harness()
  assert.equal(help.close(), false)
  help.over('heavy')
  help.out('heavy')
  assert.equal(help.close(), true)
  tick()
  assert.equal(s.tip, null)
})

test('hovering or focusing the same one again does not redraw', () => {
  const { help, renders } = harness()
  help.over('waiting')
  help.over('waiting')
  help.focus('waiting')
  assert.equal(renders(), 1)
})

test('a value without help is not opened', () => {
  const { s, help, renders } = harness()
  for (const key of ['', 'nope', '__proto__', 'constructor']) {
    help.over(key)
    help.focus(key)
    help.press(key)
  }
  assert.deepEqual([s.tip, renders()], [null, 0])
})

// ── placement ──────────────────────────────

const rect = (left: number, top: number) => ({ left, top, right: left + 20, bottom: top + 20 })

test('at 300px and 380px the help box stays on screen beside any button', () => {
  for (const width of [300, 380]) {
    for (const anchor of [rect(0, 80), rect(width - 20, 80), rect(width - 30, 650), rect(12, 0), rect(150, 380)]) {
      for (const natural of [60, 300, 2000]) {
        const view = { width, height: 700 }
        const at = placeTip(anchor, view, natural)
        const height = Math.min(natural, at.maxHeight)
        const label = JSON.stringify({ width, anchor, natural, at })
        assert.ok(at.left >= 8 && at.left + at.width <= width - 8, label)
        assert.ok(at.top >= 0 && at.top + height <= view.height, label)
        // does not cover the button
        assert.ok(at.side === 'below' ? at.top >= anchor.bottom : at.top + height <= anchor.top, label)
      }
    }
  }
})

test('placed above when below is small and above larger, and re-placing keeps the first side and height', () => {
  const view = { width: 380, height: 700 }
  const low = placeTip(rect(12, 640), view, 200)
  assert.equal(low.side, 'above')
  assert.equal(placeTip(rect(12, 80), view, 200).side, 'below')
  // a new read moving the button a little does not flip it or change its height
  const moved = placeTip(rect(12, 200), view, 200, low)
  assert.deepEqual([moved.side, moved.maxHeight], ['above', low.maxHeight])
})
