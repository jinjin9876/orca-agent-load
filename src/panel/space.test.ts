// The Storage tab screen and presses. The worker is faked with calls: no real request is sent.
import { assert, test } from 'orca/testing'
import { AT, busy, waits } from '../fixtures/screens'
import type { SpaceDone, SpacePlan, SpaceRow, SpaceSnapshot } from '../space/protocol'
import { noControls } from './controls'
import { noHeavy } from './heavy'
import { noHelp } from './help'
import { noLang } from './lang'
import { noOrder } from './plan'
import { noSetup } from './setup'
import { createSpacePanel, noSpace, removable, TMP_SHOWN, type SpaceCalls, type SpaceState } from './space'
import { useLang } from './tr'
import { view, type State } from './view'

const row = (over: Partial<SpaceRow> & Pick<SpaceRow, 'id' | 'group' | 'name'>): SpaceRow => ({
  sub: null, full: null, repo: null, repoName: null, bytes: 1024 ** 3, verdict: 'remove', reasons: [], detail: null, mode: null, blocked: null, ...over
})
const ROWS: SpaceRow[] = [
  row({ id: 'wt:a', group: 'worktree', name: '샘플 앱 / fix-login', sub: 'fix/login', bytes: 1.8 * 1024 ** 3 }),
  row({ id: 'wt:b', group: 'worktree', name: '샘플 앱 / old-spike', sub: 'spike/cache' }),
  row({ id: 'wt:c', group: 'worktree', name: '샘플 앱 / new-menu', verdict: 'keep', reasons: ['space.keep.openPr'] }),
  row({ id: 'wt:d', group: 'worktree', name: '샘플 앱 / mockups', verdict: 'keep', reasons: ['space.keep.ignored'], detail: 'design/home.png' }),
  row({ id: 'wt:e', group: 'worktree', name: '샘플 앱 / moved', verdict: 'keep', reasons: ['space.keep.orcaOnly'], bytes: null }),
  row({ id: 'br:r1:done', group: 'branch', name: 'feature/done', repo: 'r1', repoName: '샘플 앱', bytes: null }),
  row({ id: 'br:r1:wip', group: 'branch', name: 'feature/wip', repo: 'r1', repoName: '샘플 앱', bytes: null, verdict: 'keep', reasons: ['space.keep.branchNotMerged'] }),
  row({ id: 'br:r2:x', group: 'branch', name: 'fix/x', repo: 'r2', repoName: '데모 문서', bytes: null }),
  ...[1, 2, 3, 4, 5].map((i) => row({ id: `tmp:-t${i}`, group: 'tmp', name: `PixelHarbor / job${i}`, full: `-Users-me-orca-workspaces-PixelHarbor-job${i}`, bytes: i * 1024 ** 2 })),
  row({ id: 'cache:npm', group: 'cache', name: 'space.cache.npm', mode: 'clear', bytes: 2 * 1024 ** 3 }),
  row({ id: 'cache:simAll', group: 'cache', name: 'space.cache.simAll', mode: 'clear', blocked: 'space.blocked.simBooted' }),
  row({ id: 'cache:gradle', group: 'info', name: 'space.cache.gradle', verdict: 'sizeOnly', mode: 'sizeOnly', bytes: 4 * 1024 ** 3 })
]
const SNAP: SpaceSnapshot = { at: AT, rows: ROWS, disk: { free: 148 * 1024 ** 3, total: 460 * 1024 ** 3 }, errors: [] }
const space = (more: Partial<SpaceState> = {}): SpaceState => ({ ...noSpace, loaded: true, snapshot: SNAP, ...more })
const state = (more: Partial<State> = {}): State => ({
  lang: 'ko', now: AT, tab: 'space', metric: 'cpu', filter: 'all', days: 1, open: [], every: 3, openJobs: [], draft: null, saveError: null, heavy: noHeavy,
  snapshot: busy, failed: null, failingSince: {}, history: [], waits: { days: 1, list: waits[1] }, waitsFailed: false, space: space(), ...noControls, ...noSetup, ...noHelp, ...noOrder, ...noLang, ...more
})
const plain = (text: string) => text.replace(/<[^>]*>/g, '|').replace(/\|[\s|]*/g, '|').replaceAll('&#39;', "'").replaceAll('&lt;', '<').replaceAll('&amp;', '&')
const screen = (sp: Partial<SpaceState> = {}, more: Partial<State> = {}) => view(state({ space: space(sp), ...more })).text
const text = (sp: Partial<SpaceState> = {}, more: Partial<State> = {}) => plain(screen(sp, more))
/** the opening tag of the element whose data-k is key */
const tag = (html: string, key: string): string => html.match(new RegExp(`<[a-z]+ [^>]*data-k="${key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}"[^>]*>`))?.[0] ?? ''
const checks = (html: string) => [...html.matchAll(/data-k="space:pick:([^"]+)"[^>]*aria-checked="(true|false)"|aria-checked="(true|false)"[^>]*data-k="space:pick:([^"]+)"/g)].map((m) => [m[1] ?? m[4], (m[2] ?? m[3]) === 'true'] as const)

// ───────────── drawing ─────────────

test('Storage tab: present in the tab row and selected', () => {
  const html = screen()
  assert.match(html, /data-k="tab:space"[^>]*aria-selected="true"/)
  assert.ok(plain(html).includes('|공간|'))
  assert.equal(view(state({ tab: 'now' })).text.includes('data-k="space"'), false)
})

test('Storage tab: loading, never scanned, and blocking of the scan button', () => {
  const loading = screen({ loaded: false, snapshot: null })
  assert.ok(plain(loading).includes('불러오는 중…'))
  assert.match(loading, /data-k="space:scan"[^>]*aria-disabled="true"/)
  const never = screen({ snapshot: null })
  assert.ok(plain(never).includes('아직 스캔하지 않았어요'))
  assert.ok(!/data-k="space:scan"[^>]*aria-disabled/.test(never))
  assert.ok(!/data-k="space:worktrees"/.test(never))
})

test('Storage tab: only removable rows have a selection box, none selected at first', () => {
  const html = screen()
  const boxes = checks(html)
  assert.deepEqual(boxes.filter(([id]) => id.startsWith('wt:')).map(([id]) => id), ['wt:a', 'wt:b'])
  assert.ok(boxes.every(([, on]) => !on))
  // kept rows show the reason instead of a box
  const t = plain(html)
  assert.ok(t.includes('남겨요: 열린 PR이 아직 열려 있어요') === false)
  assert.ok(t.includes('남겨요: PR이 아직 열려 있어요.'))
  assert.ok(t.includes('남겨요: 원본에 없는 무시된 파일이 있어요: design/home.png'))
  assert.ok(t.includes('남겨요: Orca 목록에만 남아 있어요'))
  assert.equal(html.includes('data-k="space:pick:wt:c"'), false)
  // rows with a box are buttons pressable by keyboard
  assert.match(html, /<button type="button" class="sp-row" role="checkbox"/)
  assert.equal(html.includes('type="checkbox"'), false)
  assert.ok(removable(ROWS[0]) && !removable(ROWS[2]) && !removable(ROWS.find((r) => r.id === 'cache:npm')!))
})

test('Storage tab: with nothing selected there is no bottom bar or confirm; selecting shows count and size', () => {
  assert.equal(screen().includes('data-k="space:bar"'), false)
  assert.equal(screen().includes('data-k="space:ask"'), false)
  const html = screen({ picked: ['wt:a', 'wt:b'] })
  assert.ok(plain(html).includes('2개 고름 · 2.8GB'))
  assert.match(html, /data-k="space:review"[^>]*>고른 것 지우기/)
  assert.deepEqual(checks(html).filter(([, on]) => on).map(([id]) => id), ['wt:a', 'wt:b'])
})

test('Storage tab: the work folder heading has counts, total and "select all"', () => {
  const html = screen()
  assert.ok(plain(html).includes('지워도 돼요 2 · 남겨요 3 · '))
  assert.ok(plain(html).includes('지워도 되는 작업 폴더 모두 고르기'))
  assert.ok(plain(screen({ picked: ['wt:a', 'wt:b'] })).includes('작업 폴더 모두 고르지 않기'))
})

/** the select-all button of one section (its opening tag), or '' when none is drawn */
const allBtn = (html: string, group: string) => tag(html, `space:all:${group}`)
/** the text of the repository group row of finished branches */
const repoRow = (html: string, repo: string) => plain(html.match(new RegExp(`data-k="space:repoBtn:${repo}"[\\s\\S]*?</button>`))?.[0] ?? '')

test('Storage tab: every section with something removable has its own select-all button, same look, scoped by its label', () => {
  const html = screen()
  for (const group of ['worktree', 'branch', 'tmp']) {
    const btn = allBtn(html, group)
    assert.ok(btn.includes('class="btn sp-all"') && btn.includes('data-act="space-all"') && btn.includes(`data-value="${group}"`), group)
    assert.equal(btn.includes('aria-disabled'), false, group)
  }
  const t = plain(html)
  for (const label of ['지워도 되는 작업 폴더 모두 고르기', '지워도 되는 브랜치 모두 고르기', '지워도 되는 임시 폴더 모두 고르기']) assert.equal(t.split(label).length - 1, 1, label)
  // cache rows are not selectable and have no select-all
  assert.equal(allBtn(html, 'cache'), '')
  assert.equal((html.match(/data-act="space-all"/g) ?? []).length, 3)
  // each button sits in its own section header, before that section's rows
  assert.match(html, /data-k="space:worktrees"[\s\S]*data-k="space:all:worktree"[\s\S]*data-k="space:branches"[\s\S]*data-k="space:all:branch"[\s\S]*data-k="space:tmp"[\s\S]*data-k="space:all:tmp"/)
})

test('Storage tab: a section button turns into "select none" only when all of ITS removable rows are picked', () => {
  const wt = plain(screen({ picked: ['wt:a', 'wt:b'] }))
  assert.ok(wt.includes('작업 폴더 모두 고르지 않기') && wt.includes('지워도 되는 브랜치 모두 고르기') && wt.includes('지워도 되는 임시 폴더 모두 고르기'))
  const some = plain(screen({ picked: ['wt:a'] }))
  assert.ok(some.includes('지워도 되는 작업 폴더 모두 고르기') && !some.includes('작업 폴더 모두 고르지 않기'))
  // branches: both repositories' removable rows, even with every group folded
  const br = plain(screen({ picked: ['br:r1:done', 'br:r2:x'] }))
  assert.ok(br.includes('브랜치 모두 고르지 않기') && br.includes('지워도 되는 작업 폴더 모두 고르기'))
  assert.ok(plain(screen({ picked: ['br:r1:done'] })).includes('지워도 되는 브랜치 모두 고르기'))
  const tmp = plain(screen({ picked: [1, 2, 3, 4, 5].map((i) => `tmp:-t${i}`) }))
  assert.ok(tmp.includes('임시 폴더 모두 고르지 않기'))
})

test('Storage tab: a section button is blocked while scanning or removing, the others of the page as before', () => {
  for (const busy of ['scan', 'run'] as const) {
    const html = screen({ busy })
    for (const group of ['worktree', 'branch', 'tmp']) assert.match(allBtn(html, group), /aria-disabled="true"/, `${busy} ${group}`)
  }
})

test('Storage tab: no select-all button for an empty section or a section with nothing removable', () => {
  const keepOnly = (group: SpaceRow['group']) => ROWS.map((r) => (r.group === group ? { ...r, verdict: 'keep' as const, reasons: ['space.keep.openPr'] } : r))
  const without = (group: SpaceRow['group']) => ROWS.filter((r) => r.group !== group)
  for (const [group, key] of [['worktree', 'worktrees'], ['branch', 'branches'], ['tmp', 'tmp']] as const) {
    // all rows kept: the section is drawn, the button is not (and the other two still are)
    const kept = screen({ snapshot: { ...SNAP, rows: keepOnly(group) } })
    assert.ok(kept.includes(`data-k="space:${key}"`), `${group} drawn`)
    assert.equal(allBtn(kept, group), '', `${group} kept`)
    assert.equal((kept.match(/data-act="space-all"/g) ?? []).length, 2, `${group} kept others`)
    // no rows: no section at all
    const none = screen({ snapshot: { ...SNAP, rows: without(group) } })
    assert.equal(none.includes(`data-k="space:${key}"`), false, `${group} empty`)
    assert.equal(allBtn(none, group), '', `${group} empty`)
    assert.equal((none.match(/data-act="space-all"/g) ?? []).length, 2, `${group} empty others`)
  }
})

test('Storage tab: a finished-branches group shows how many of its branches are picked, also when folded', () => {
  // nothing picked: only the can go / kept counts
  assert.equal(repoRow(screen(), 'r1').includes('고름'), false)
  assert.ok(repoRow(screen(), 'r1').includes('지워도 돼요 1 · 남겨요 1'))
  const one = screen({ picked: ['br:r1:done'] })
  assert.ok(tag(one, 'space:repoBtn:r1').includes('aria-expanded="false"'))
  assert.ok(repoRow(one, 'r1').includes('지워도 돼요 1 · 남겨요 1 · 1개 고름'), repoRow(one, 'r1'))
  assert.equal(repoRow(one, 'r2').includes('고름'), false)
  const both = screen({ picked: ['br:r1:done', 'br:r2:x', 'wt:a', 'tmp:-t1'] })
  assert.ok(repoRow(both, 'r1').includes('1개 고름') && repoRow(both, 'r2').includes('1개 고름'))
  // picks of other sections do not count, and an open group shows the same count
  assert.equal(repoRow(screen({ picked: ['wt:a', 'tmp:-t1'] }), 'r1').includes('고름'), false)
  assert.ok(repoRow(screen({ picked: ['br:r1:done'], repoOpen: 'r1' }), 'r1').includes('1개 고름'))
  // English
  useLang('en')
  const en = view(state({ lang: 'en', space: space({ picked: ['br:r1:done'] }) })).text
  assert.ok(repoRow(en, 'r1').includes('1 can go · 1 kept · 1 selected'), repoRow(en, 'r1'))
  useLang('ko')
})

test('Storage tab: finished branches are folded per repository, one open at a time', () => {
  const folded = screen()
  assert.ok(tag(folded, 'space:repoBtn:r1').includes('aria-expanded="false"'))
  assert.equal(folded.includes('space:pick:br:r1:done'), false)
  assert.ok(plain(folded).includes('지워도 돼요 1 · 남겨요 1'))
  const open = screen({ repoOpen: 'r1' })
  assert.ok(tag(open, 'space:repoBtn:r1').includes('aria-expanded="true"'))
  assert.ok(tag(open, 'space:repoBtn:r2').includes('aria-expanded="false"'))
  assert.ok(open.includes('space:pick:br:r1:done'))
  assert.equal(open.includes('space:pick:br:r2:x'), false)
})

test('Storage tab: temp folders show readable names with the original in the tooltip, only a few rows at first', () => {
  const html = screen()
  assert.equal([...html.matchAll(/data-k="space:pick:tmp:/g)].length, TMP_SHOWN)
  assert.ok(plain(html).includes('PixelHarbor / job5'))
  assert.ok(html.includes('title="-Users-me-orca-workspaces-PixelHarbor-job5"'))
  assert.ok(plain(html).includes('2개 더 보기'))
  const all = screen({ tmpAll: true })
  assert.equal([...all.matchAll(/data-k="space:pick:tmp:/g)].length, 5)
  assert.ok(plain(all).includes('줄이기'))
})

test('Storage tab: caches have a clear button per row, blocked rows show reason and blocked button, size-only places have none', () => {
  const html = screen()
  assert.match(html, /data-k="space:clear:cache:npm"[^>]*data-act="space-clear"/)
  assert.ok(!/data-k="space:clear:cache:npm"[^>]*aria-disabled/.test(html))
  assert.match(html, /data-k="space:clear:cache:simAll"[^>]*aria-disabled="true"/)
  assert.ok(plain(html).includes('켜진 시뮬레이터가 있어요.'))
  assert.equal(html.includes('space:clear:cache:gradle'), false)
  assert.ok(plain(html).includes('Gradle 캐시'))
  assert.ok(plain(html).includes('여기는 지우지 않아요. 크기만 알려 드려요.'))
  // cache rows have no selection box
  assert.equal(html.includes('space:pick:cache:'), false)
})

const PLAN: SpacePlan = {
  rows: [
    { id: 'wt:a', what: '작업 폴더: 샘플 앱 / fix-login', sub: null, bytes: 1.8 * 1024 ** 3, how: "Orca의 '작업 폴더 지우기'로 지워요. 강제로 하지 않아요.", warn: ['지운 작업 폴더는 되돌릴 수 없어요.'] },
    { id: 'tmp:-t1', what: '임시 폴더: PixelHarbor / job1', sub: '-Users-me-orca-workspaces-PixelHarbor-job1', bytes: 1024 ** 2, how: '폴더를 휴지통으로 옮겨요', warn: ['휴지통을 비워야 공간이 생겨요. 다음 빌드가 느려져요.'] }
  ],
  total: 1.8 * 1024 ** 3 + 1024 ** 2, bin: 1024 ** 2, notes: ['크기는 14:02에 잰 값이에요.'], blocked: [{ id: 'wt:c', name: '샘플 앱 / new-menu', reason: 'PR이 아직 열려 있어요.' }], key: '1.abc', measuredAt: AT
}

test('preview: what, how much, how, cautions, total and blocked, placed before the "remove selected" bar', () => {
  const html = screen({ picked: ['wt:a', 'tmp:-t1'], ask: { ids: ['wt:a', 'tmp:-t1'], plan: PLAN, failed: false } })
  const t = plain(html)
  for (const want of ['이대로 지울까요?', '작업 폴더: 샘플 앱 / fix-login', '임시 폴더: PixelHarbor / job1', '-Users-me-orca-workspaces-PixelHarbor-job1', '지운 작업 폴더는 되돌릴 수 없어요.', '휴지통을 비워야 공간이 생겨요', '크기는 14:02에 잰 값이에요.', '휴지통으로 옮기는 1MB 포함', '지금은 지우지 않아요:', '샘플 앱 / new-menu: PR이 아직 열려 있어요.'])
    assert.ok(t.includes(want), want)
  assert.match(html, /data-k="space:go"[^>]*>이대로 하기/)
  assert.match(html, /data-k="space:no"[^>]*>그만두기/)
  // order: preview → remove selected bar
  assert.ok(html.indexOf('data-k="space:ask"') < html.indexOf('data-k="space:bar"'))
  assert.ok(html.indexOf('data-k="space:ask"') > html.indexOf('data-k="space:only"'))
})

test('preview: no confirm while checking, failure is reported, and nothing to remove is one line', () => {
  const checking = screen({ ask: { ids: ['wt:a'], plan: null, failed: false } })
  assert.ok(plain(checking).includes('다시 확인하는 중…'))
  assert.equal(checking.includes('data-k="space:go"'), false)
  assert.match(checking, /data-k="space:no"/)
  assert.ok(plain(screen({ ask: { ids: ['wt:a'], plan: null, failed: true } })).includes('확인하지 못했어요. 다시 눌러 주세요.'))
  const none = screen({ ask: { ids: ['wt:c'], plan: { ...PLAN, rows: [], total: 0, bin: 0, key: null }, failed: false } })
  assert.ok(plain(none).includes('지울 수 있는 것이 없어요.'))
  assert.equal(none.includes('data-k="space:go"'), false)
  // without a key it cannot be pressed even with rows
  assert.equal(screen({ ask: { ids: ['wt:a'], plan: { ...PLAN, key: null }, failed: false } }).includes('data-k="space:go"'), false)
})

test('preview: while removing, buttons are blocked and it says it is removing', () => {
  const html = screen({ busy: 'run', ask: { ids: ['wt:a'], plan: PLAN, failed: false } })
  assert.match(html, /data-k="space:go"[^>]*aria-disabled="true"/)
  assert.match(html, /data-k="space:no"[^>]*aria-disabled="true"/)
  assert.ok(plain(html).includes('지우는 중…'))
  // other buttons are blocked while removing too
  assert.match(html, /data-k="space:scan"[^>]*aria-disabled="true"/)
  assert.match(html, /data-k="space:clear:cache:npm"[^>]*aria-disabled="true"/)
})

test('scanning: progress line and stop, the list dimmed, selection and removal blocked', () => {
  const html = screen({ busy: 'scan', progress: { scanId: 's', done: 5, total: 12, current: 'old-spike' }, picked: ['wt:a'] })
  assert.ok(plain(html).includes('스캔 중… 5 / 12'))
  assert.ok(plain(html).includes('old-spike'))
  assert.ok(plain(html).includes('패널을 닫아도 끝까지 스캔하고 저장해요'))
  assert.match(html, /data-k="space:cancel"[^>]*data-act="space-cancel"/)
  assert.match(html, /class="dimmed"/)
  assert.match(html, /data-k="space:review"[^>]*aria-disabled="true"/)
  assert.match(html, /data-k="space:scan"[^>]*aria-disabled="true"/)
})

const DONE: SpaceDone = { runId: 'r', changed: false, removed: ['wt:a', 'br:r1:done'], kept: [{ id: 'wt:b', name: '샘플 앱 / old-spike', reason: '에이전트가 일하는 중이에요.' }], freed: 2 * 1024 ** 3, binned: 1024 ** 2 }

test('after removing: the result box with count and freed size, kept ones with reasons, the Trash note and OK', () => {
  const t = plain(screen({ done: DONE }))
  for (const want of ['지웠어요', '2개를 지우고 2.0GB를 비웠어요.', '1개는 남겼어요:', '샘플 앱 / old-spike: 에이전트가 일하는 중이에요.', '휴지통에 1MB가 있어요. 휴지통을 비워야 공간이 생겨요.', '확인'])
    assert.ok(t.includes(want), want)
  assert.match(screen({ done: DONE }), /data-k="space:ack"[^>]*data-act="space-ack"/)
  // when things changed meanwhile and nothing was removed
  const changed = plain(screen({ done: { ...DONE, changed: true, removed: [], freed: 0 } }))
  assert.ok(changed.includes('그사이 바뀌어서 아무것도 지우지 않았어요. 다시 확인해 주세요.'))
  assert.ok(!changed.includes('를 비웠어요'))
  // the result box is hidden while removing
  assert.equal(screen({ done: DONE, busy: 'run' }).includes('data-k="space:done"'), false)
})

test('unread sources and note lines', () => {
  assert.ok(text({ snapshot: { ...SNAP, errors: ['space.source.gh', 'space.source.git'] } }).includes('읽지 못한 곳이 있어요: GitHub의 PR, git'))
  assert.ok(text({ note: '모두 스캔하지 못했어요.' }).includes('모두 스캔하지 못했어요.'))
  assert.ok(text({ busy: 'run' }).includes('다른 창에서 지우는 중이에요.'))
})

test('unread reasons: name, repository and reason per line, and the old shape (no reasons) still draws', () => {
  const bad: SpaceSnapshot = {
    ...SNAP, errors: ['space.source.git', 'space.source.fetch', 'space.source.gh'],
    why: [
      { source: 'space.source.fetch', repo: 'shop-board', key: 'space.why.noRepo' },
      { source: 'space.source.gh', repo: 'tile-docs', key: 'space.why.prLimit', vars: { n: 2000 } },
      { source: 'space.source.git', repo: 'app', key: 'space.why.exit', vars: { code: 128 } },
      { source: 'space.source.open', repo: null, key: 'space.why.other' }
    ],
    whyMore: 3
  }
  const got = text({ snapshot: bad })
  for (const want of [
    '읽지 못한 곳이 있어요: git, 원격에서 새로 받기, GitHub의 PR',
    '원격에서 새로 받기 · shop-board: 원격 저장소를 찾을 수 없어요. 이름이 바뀌었거나 지워졌거나 볼 권한이 없어요.',
    'GitHub의 PR · tile-docs: PR이 2000개 이상이라 다 읽지 못했을 수 있어요.',
    'git · app: 명령이 실패했어요(끝 코드 128).',
    '열린 파일: 까닭을 알 수 없어요.',
    '그 밖에 3곳이 더 있어요.'
  ]) assert.ok(got.includes(want), want)
  // values saved by 0.8.0 have no why: only the names line, without error
  const old = text({ snapshot: { at: AT, rows: ROWS, disk: null, errors: ['space.source.gh'] } })
  assert.ok(old.includes('읽지 못한 곳이 있어요: GitHub의 PR'))
  assert.ok(!old.includes('원격 저장소를 찾을 수 없어요') && !old.includes('그 밖에'))
  // angle brackets in repository names show as text (not tags)
  const html = screen({ snapshot: { ...SNAP, errors: ['space.source.gh'], why: [{ source: 'space.source.gh', repo: '<img src=x onerror=alert(1)>', key: 'space.why.other' }] } })
  assert.ok(!html.includes('<img src=x'))
  assert.ok(html.includes('&lt;img src=x'))
  // the same lines exist in English without key names
  useLang('en')
  const en = view(state({ lang: 'en', space: space({ snapshot: bad }) })).text
  const body = plain(en.slice(en.indexOf('data-k="space"')))
  assert.ok(body.includes('shop-board') && !body.includes('space.why') && !body.includes('space.panel'))
  useLang('ko')
})

test('Open in Finder button: on every row, beside rather than inside the row button, with a readable name', () => {
  const html = screen({ repoOpen: 'r1', tmpAll: true })
  for (const row of ROWS) {
    const id = row.id
    if (row.group === 'branch' && row.repo !== 'r1') continue
    const button = tag(html, `space:reveal:${id}`)
    assert.ok(button.startsWith('<button type="button"'), id)
    assert.match(button, /data-act="space-reveal"/, id)
    assert.ok(button.includes(`data-value="${id}"`), id)
    assert.match(button, /aria-label="Finder에서 열기: [^"]+"/, id)
  }
  // no button inside a button: it comes after the selecting button or row box ends
  assert.match(html, /data-k="space:pick:wt:a"(?:(?!<\/button>)[\s\S])*<\/button><button[^>]*data-k="space:reveal:wt:a"/)
  assert.match(html, /data-k="space:row:wt:c"(?:(?!<\/li>)[\s\S])*<\/div><button[^>]*data-k="space:reveal:wt:c"/)
  assert.match(html, /data-k="space:row:cache:npm"(?:(?!<\/li>)[\s\S])*<\/div><button[^>]*data-k="space:reveal:cache:npm"/)
  // a branch is not a folder, so it says the repository folder opens; other rows do not say that
  assert.ok(tag(html, 'space:reveal:br:r1:done').includes('title="브랜치는 폴더가 아니라서 저장소 폴더를 열어요"'))
  assert.ok(tag(html, 'space:reveal:br:r1:done').includes('브랜치는 폴더가 아니라서 저장소 폴더를 열어요'))
  assert.ok(!tag(html, 'space:reveal:wt:a').includes('브랜치는'))
  // one button per row, and the picture is hidden from screen readers
  assert.equal([...html.matchAll(/data-k="space:reveal:wt:a"/g)].length, 1)
  assert.match(html, /data-k="space:reveal:wt:a"[^>]*><svg[^>]*aria-hidden="true"/)
})

test('Open in Finder button: also on preview rows, pressable while scanning or removing, with an English name', () => {
  const html = screen({ ask: { ids: ['wt:a'], plan: PLAN, failed: false }, busy: 'scan' })
  for (const r of PLAN.rows) assert.ok(tag(html, `space:pvreveal:${r.id}`).includes('data-act="space-reveal"'), r.id)
  assert.ok(!tag(html, 'space:reveal:wt:a').includes('aria-disabled'))
  useLang('en')
  const en = view(state({ lang: 'en', space: space({}) })).text
  assert.match(tag(en, 'space:reveal:wt:a'), /aria-label="Open in Finder: 샘플 앱 \/ fix-login"/)
  useLang('ko')
})

test('English 300px text: no Hangul at all, everything in English', () => {
  useLang('en')
  const en = view(state({ lang: 'en', space: space({ picked: ['wt:a'], ask: { ids: ['wt:a'], plan: null, failed: false } }) })).text
  const body = plain(en.slice(en.indexOf('data-k="space"')))
  assert.ok(body.includes('Scan') && body.includes('Remove selected') && body.includes('Select all work folders that can go') && body.includes('Select all branches that can go') && body.includes('Select all temp folders that can go'))
  assert.ok(body.includes('Kept: The pull request is still open.'))
  // only worker-made row names (the Korean names of the test) remain
  assert.equal(/[가-힣]/.test(body.replaceAll(/샘플 앱|데모 문서/g, '')), false, body.match(/[가-힣]+/)?.[0])
  useLang('ko')
})

// ───────────── presses ─────────────

function fake(over: Partial<SpaceCalls> = {}) {
  const sent: string[] = []
  const calls: SpaceCalls = {
    get: async () => ({ snapshot: SNAP, busy: null, progress: null, done: null }),
    scan: async () => (sent.push('scan'), { scanId: 's1', busy: null }),
    cancel: async (id) => (sent.push(`cancel:${id}`), { cancelled: true }),
    plan: async (items) => (sent.push(`plan:${items.join(',')}`), PLAN),
    planWait: async (id) => (sent.push(`planWait:${id}`), PLAN),
    run: async (key) => (sent.push(`run:${key}`), { runId: 'run1', reason: null }),
    reveal: async (id) => (sent.push(`reveal:${id}`), { opened: 'self' }),
    ...over
  }
  const st = state({ space: undefined })
  const acked: string[] = []
  let renders = 0
  const panel = createSpacePanel({ state: st, calls, render: () => void renders++, acked: { get: async () => acked[0] ?? null, set: (id) => void acked.push(id) } })
  const sp = () => st.space!
  return { panel, st, sp, sent, acked, renders: () => renders }
}

test('press: loading brings the last scan and any unacknowledged result; an acknowledged one does not show again', async () => {
  const f = fake({ get: async () => ({ snapshot: SNAP, busy: null, progress: null, done: DONE }) })
  await f.panel.load()
  assert.deepEqual([f.sp().loaded, f.sp().snapshot?.rows.length, f.sp().done?.runId], [true, ROWS.length, 'r'])
  f.panel.ack()
  assert.deepEqual([f.sp().done, f.acked], [null, ['r']])
  await f.panel.load() // an acknowledged runId does not show even if the worker still holds it
  assert.equal(f.sp().done, null)
  // if loading fails the screen opens and says so
  const bad = fake({ get: async () => Promise.reject(new Error('x')) })
  await bad.panel.load()
  assert.deepEqual([bad.sp().loaded, bad.sp().note], [true, '모두 스캔하지 못했어요. 앞에 스캔한 값을 보여 드려요.'])
})

test('press: only removable rows can be selected, not while scanning or removing; "select all" of work folders touches work folders only', async () => {
  const f = fake()
  await f.panel.load()
  f.panel.pick('wt:c')
  f.panel.pick('nope')
  f.panel.pick('cache:npm')
  assert.deepEqual(f.sp().picked, [])
  f.panel.pick('wt:a')
  f.panel.pick('tmp:-t1')
  assert.deepEqual(f.sp().picked, ['wt:a', 'tmp:-t1'])
  f.panel.pick('wt:a')
  assert.deepEqual(f.sp().picked, ['tmp:-t1'])
  f.panel.pickAll('worktree')
  assert.deepEqual(f.sp().picked, ['tmp:-t1', 'wt:a', 'wt:b'])
  f.panel.pickAll('worktree')
  assert.deepEqual(f.sp().picked, ['tmp:-t1'])
  f.panel.onBusy('run')
  f.panel.pick('wt:b')
  f.panel.pickAll('worktree')
  assert.deepEqual(f.sp().picked, ['tmp:-t1'])
})

const WT = ['wt:a', 'wt:b']
const BR = ['br:r1:done', 'br:r2:x']
const TMP = [1, 2, 3, 4, 5].map((i) => `tmp:-t${i}`)
const sorted = (ids: readonly string[]) => [...ids].sort()

test('press: each section button changes only the picks of its own section', async () => {
  const sections = [['worktree', WT], ['branch', BR], ['tmp', TMP]] as const
  for (const [group, own] of sections) {
    const others = sections.filter(([g]) => g !== group).flatMap(([, ids]) => ids)
    // picks of the other sections stay exactly as they were (here: all of them on)
    const on = fake()
    await on.panel.load()
    for (const id of others) on.panel.pick(id)
    on.panel.pickAll(group)
    assert.deepEqual(sorted(on.sp().picked), sorted([...others, ...own]), `${group} adds`)
    on.panel.pickAll(group)
    assert.deepEqual(sorted(on.sp().picked), sorted(others), `${group} clears`)
    // and with the other sections empty nothing else appears
    const off = fake()
    await off.panel.load()
    off.panel.pickAll(group)
    assert.deepEqual(sorted(off.sp().picked), sorted(own), `${group} alone`)
    // a single pick of another section does not change what the button does
    off.panel.pickAll(group)
    assert.deepEqual(off.sp().picked, [], `${group} alone, cleared`)
  }
})

test('press: a section button toggles: all picked clears that section, partly picked selects all of it', async () => {
  const f = fake()
  await f.panel.load()
  f.panel.pick('br:r1:done')
  f.panel.pickAll('branch') // partly picked: select all
  assert.deepEqual(sorted(f.sp().picked), sorted(BR))
  f.panel.pickAll('branch') // all picked: clear
  assert.deepEqual(f.sp().picked, [])
  f.panel.pick('tmp:-t2')
  f.panel.pick('wt:b')
  f.panel.pickAll('tmp')
  assert.deepEqual(sorted(f.sp().picked), sorted([...TMP, 'wt:b']))
  f.panel.pick('tmp:-t4') // one off again: the next press selects it back instead of clearing
  f.panel.pickAll('tmp')
  assert.deepEqual(sorted(f.sp().picked), sorted([...TMP, 'wt:b']))
  f.panel.pickAll('tmp')
  assert.deepEqual(f.sp().picked, ['wt:b'])
})

test('press: the branch button also picks rows of folded repository groups; the temp button also picks rows hidden by "show more"', async () => {
  const f = fake()
  await f.panel.load()
  assert.deepEqual([f.sp().repoOpen, f.sp().tmpAll], [null, false])
  f.panel.pickAll('branch')
  assert.deepEqual(sorted(f.sp().picked), sorted(BR))
  f.panel.pickAll('tmp')
  assert.deepEqual(sorted(f.sp().picked), sorted([...BR, ...TMP]))
  // pressing does not open or close any group
  assert.deepEqual([f.sp().repoOpen, f.sp().tmpAll], [null, false])
})

test('press: rows that cannot go are never picked by a section button; unknown or unselectable sections do nothing', async () => {
  const f = fake()
  await f.panel.load()
  for (const group of ['worktree', 'branch', 'tmp'] as const) f.panel.pickAll(group)
  const picked = f.sp().picked
  for (const id of ['wt:c', 'wt:d', 'wt:e', 'br:r1:wip', 'cache:npm', 'cache:simAll', 'cache:gradle']) assert.equal(picked.includes(id), false, id)
  assert.deepEqual(sorted(picked), sorted([...WT, ...BR, ...TMP]))
  const g = fake()
  await g.panel.load()
  for (const value of ['cache', 'info', '', 'all', 'bogus', 'toString', '__proto__']) g.panel.pickAll(value as never)
  assert.deepEqual(g.sp().picked, [])
  // a row that became "keep" in a later scan is not picked, and an earlier pick of it is dropped by the scan result
  const kept = { ...SNAP, rows: ROWS.map((r) => (r.id === 'br:r2:x' ? { ...r, verdict: 'keep' as const, reasons: ['space.keep.branchNotMerged'] } : r)) }
  g.panel.onResult(kept)
  g.panel.pickAll('branch')
  assert.deepEqual(g.sp().picked, ['br:r1:done'])
  g.panel.pickAll('branch')
  assert.deepEqual(g.sp().picked, [])
})

test('press: a section button does nothing while scanning or removing, and works again afterwards', async () => {
  const f = fake()
  await f.panel.load()
  f.panel.pick('wt:a')
  for (const busy of ['scan', 'run'] as const) {
    f.panel.onBusy(busy)
    for (const group of ['worktree', 'branch', 'tmp'] as const) f.panel.pickAll(group)
    assert.deepEqual(f.sp().picked, ['wt:a'], busy)
  }
  f.panel.onBusy(null)
  f.panel.pickAll('branch')
  assert.deepEqual(sorted(f.sp().picked), sorted(['wt:a', ...BR]))
})

test('press: with no removable row in the section the button changes nothing (even if something of it was picked earlier)', async () => {
  const noBranch = { ...SNAP, rows: ROWS.filter((r) => r.group !== 'branch') }
  const f = fake({ get: async () => ({ snapshot: noBranch, busy: null, progress: null, done: null }) })
  await f.panel.load()
  f.panel.pick('wt:a')
  f.panel.pickAll('branch')
  assert.deepEqual(f.sp().picked, ['wt:a'])
})

test('press: a section button closes an open preview of the selection, like a single pick (what was previewed is what gets removed)', async () => {
  const f = fake()
  await f.panel.load()
  f.panel.pickAll('worktree')
  f.panel.review()
  await new Promise((resolve) => setTimeout(resolve, 5))
  assert.notEqual(f.sp().ask, null)
  f.panel.pickAll('branch')
  assert.equal(f.sp().ask, null)
  assert.deepEqual(sorted(f.sp().picked), sorted([...WT, ...BR]))
  // a preview opened from a clear row stays
  f.panel.review(['cache:npm'])
  f.panel.pickAll('tmp')
  assert.notEqual(f.sp().ask, null)
})

test('press: one scan at a time, following progress, result and end events, dropping vanished rows from the selection', async () => {
  const f = fake()
  await f.panel.load()
  f.panel.pick('wt:a')
  f.panel.pick('wt:b')
  await f.panel.scan()
  assert.deepEqual([f.sp().busy, f.sp().progress?.scanId, f.sent], ['scan', 's1', ['scan']])
  await f.panel.scan()
  assert.deepEqual(f.sent, ['scan'])
  f.panel.onProgress({ scanId: 's1', done: 3, total: 9, current: 'x' })
  assert.equal(f.sp().progress?.done, 3)
  f.panel.cancelScan()
  assert.deepEqual(f.sent, ['scan', 'cancel:s1'])
  f.panel.onResult({ ...SNAP, rows: ROWS.filter((r) => r.id !== 'wt:b'), at: SNAP.at + 1 })
  f.panel.onBusy(null)
  assert.deepEqual([f.sp().busy, f.sp().progress, f.sp().picked, f.sp().snapshot?.at], [null, null, ['wt:a'], SNAP.at + 1])
  // follows another panel's scanning notice
  f.panel.onBusy('scan')
  assert.equal(f.sp().busy, 'scan')
  // a failed scan result shows as a note
  f.panel.onResult({ ...SNAP, errors: ['space.source.scan'] })
  assert.equal(f.sp().note, '모두 스캔하지 못했어요. 앞에 스캔한 값을 보여 드려요.')
})

test('press: if another panel is scanning, busy comes without a scanId and is followed', async () => {
  const f = fake({ scan: async () => ({ scanId: null, busy: 'run' }) })
  await f.panel.load()
  await f.panel.scan()
  assert.equal(f.sp().busy, 'run')
})

test('press: the preview opens for the selection (or one clear row), drops late answers after closing and closes with the same button', async () => {
  let release: (plan: SpacePlan) => void = () => {}
  const f = fake({ plan: (items) => new Promise<SpacePlan>((resolve) => (release = (p) => resolve({ ...p, rows: p.rows.filter((r) => items.includes(r.id)) }))) })
  await f.panel.load()
  f.panel.review()
  assert.equal(f.sp().ask, null) // not opened with nothing selected
  f.panel.pick('wt:a')
  f.panel.review()
  assert.deepEqual([f.sp().ask?.ids, f.sp().ask?.plan], [['wt:a'], null])
  f.panel.review() // pressing "remove selected" again closes
  assert.equal(f.sp().ask, null)
  release(PLAN) // an answer arriving after closing
  await new Promise((resolve) => setTimeout(resolve, 5))
  assert.equal(f.sp().ask, null)
  // a clear row opens for that row alone, whatever is selected
  f.panel.review(['cache:npm'])
  assert.deepEqual(f.sp().ask?.ids, ['cache:npm'])
  release(PLAN)
  await new Promise((resolve) => setTimeout(resolve, 5))
  assert.equal(f.sp().ask?.plan?.rows.length, 0)
  f.panel.cancelAsk()
  assert.equal(f.sp().ask, null)
})

test('press: changing the selection closes the preview (so a deselected row is not removed); one opened from a clear row stays', async () => {
  const f = fake()
  await f.panel.load()
  f.panel.pick('wt:a')
  f.panel.pick('wt:b')
  f.panel.review()
  await new Promise((resolve) => setTimeout(resolve, 5))
  assert.notEqual(f.sp().ask, null)
  f.panel.pick('wt:b')
  assert.deepEqual([f.sp().ask, f.sp().picked], [null, ['wt:a']])
  // late answers are dropped
  await new Promise((resolve) => setTimeout(resolve, 5))
  assert.equal(f.sp().ask, null)
  f.panel.pickAll('worktree')
  f.panel.review()
  await new Promise((resolve) => setTimeout(resolve, 5))
  f.panel.pickAll('worktree')
  assert.equal(f.sp().ask, null)
  f.panel.review(['cache:npm'])
  f.panel.pick('wt:c')
  assert.notEqual(f.sp().ask, null)
})

test('Storage tab: draws even if Now tab values could not be read', () => {
  const html = view(state({ snapshot: null, failed: '못 읽음' })).text
  assert.ok(html.includes('data-k="space"'))
})

test('press: a failed check is reported, the preview cannot close while removing and does not open while scanning', async () => {
  const f = fake({ plan: async () => Promise.reject(new Error('x')) })
  await f.panel.load()
  f.panel.pick('wt:a')
  f.panel.review()
  await new Promise((resolve) => setTimeout(resolve, 5))
  assert.deepEqual([f.sp().ask?.failed, f.sp().ask?.plan], [true, null])
  f.panel.onBusy('run')
  f.panel.cancelAsk()
  assert.notEqual(f.sp().ask, null)
  f.panel.onBusy(null)
  f.panel.cancelAsk()
  f.panel.onBusy('scan')
  f.panel.review(['cache:npm'])
  assert.equal(f.sp().ask, null)
})

test('press: confirm sends the key as is, once; on the done event the result shows and removed rows leave the selection', async () => {
  const f = fake()
  await f.panel.load()
  f.panel.pick('wt:a')
  f.panel.pick('tmp:-t1')
  f.panel.review()
  await new Promise((resolve) => setTimeout(resolve, 5))
  assert.equal(f.sp().ask?.plan?.key, '1.abc')
  const first = f.panel.confirm()
  void f.panel.confirm() // pressing again while removing still sends once
  await first
  assert.deepEqual(f.sent.filter((x) => x.startsWith('run')), ['run:1.abc'])
  assert.deepEqual([f.sp().busy, f.panel.running()], ['run', 'run1'])
  f.panel.onDone({ ...DONE, removed: ['wt:a'] })
  assert.deepEqual([f.sp().ask, f.sp().done?.runId, f.sp().picked, f.panel.running()], [null, 'r', ['tmp:-t1'], null])
})

test('press: a wrong or used key removes nothing and asks to check again; while scanning it says so', async () => {
  const f = fake({ run: async () => ({ runId: null, reason: 'changed' }) })
  await f.panel.load()
  f.panel.pick('wt:a')
  f.panel.review()
  await new Promise((resolve) => setTimeout(resolve, 5))
  await f.panel.confirm()
  assert.deepEqual([f.sp().busy, f.sp().ask, f.sp().note], [null, null, '그사이 바뀌었어요. 다시 확인해 주세요.'])
  const g = fake({ run: async () => ({ runId: null, reason: 'busy' }) })
  await g.panel.load()
  g.panel.pick('wt:a')
  g.panel.review()
  await new Promise((resolve) => setTimeout(resolve, 5))
  await g.panel.confirm()
  assert.deepEqual([g.sp().busy, g.sp().note], ['scan', '다른 창에서 스캔 중이에요.'])
})

test('press: a late answer to removal is not reported as failed; wait for the done event', async () => {
  const f = fake({ run: async () => Promise.reject(Object.assign(new Error('late'), { code: 'timeout' })) })
  await f.panel.load()
  f.panel.pick('wt:a')
  f.panel.review()
  await new Promise((resolve) => setTimeout(resolve, 5))
  await f.panel.confirm()
  assert.deepEqual([f.sp().busy, f.sp().note], ['run', '끝났는지 아직 몰라요. 다시 스캔해서 확인해 주세요.'])
  const g = fake({ run: async () => Promise.reject(Object.assign(new Error('boom'), { code: 'failed' })) })
  await g.panel.load()
  g.panel.pick('wt:a')
  g.panel.review()
  await new Promise((resolve) => setTimeout(resolve, 5))
  await g.panel.confirm()
  assert.deepEqual([g.sp().busy, g.sp().note], [null, '확인하지 못했어요. 다시 눌러 주세요.'])
})

test('press: one repository open at a time, and "show more" of temp folders toggles', async () => {
  const f = fake()
  await f.panel.load()
  f.panel.toggleRepo('r1')
  f.panel.toggleRepo('r2')
  assert.equal(f.sp().repoOpen, 'r2')
  f.panel.toggleRepo('r2')
  assert.equal(f.sp().repoOpen, null)
  f.panel.toggleMore()
  assert.equal(f.sp().tmpAll, true)
  f.panel.toggleMore()
  assert.equal(f.sp().tmpAll, false)
})

test('press: Open in Finder sends only the row id, and says when a parent was opened or it failed', async () => {
  const f = fake()
  await f.panel.load()
  await f.panel.reveal('wt:a')
  assert.deepEqual(f.sent, ['reveal:wt:a'])
  assert.equal(f.sp().note, null)
  const parent = fake({ reveal: async () => ({ opened: 'parent' }) })
  await parent.panel.load()
  await parent.panel.reveal('wt:a')
  assert.equal(parent.sp().note, '이미 없어서 가장 가까운 윗 폴더를 열었어요.')
  for (const bad of [fake({ reveal: async () => ({ opened: null }) }), fake({ reveal: async () => Promise.reject(new Error('x')) })]) {
    await bad.panel.load()
    await bad.panel.reveal('wt:a')
    assert.equal(bad.sp().note, 'Finder에서 열지 못했어요.')
  }
  // sent while scanning or removing too; ids not in rows are not sent
  const busy = fake()
  await busy.panel.load()
  busy.panel.onBusy('scan')
  await busy.panel.reveal('wt:a')
  await busy.panel.reveal('nope')
  assert.deepEqual(busy.sent, ['reveal:wt:a'])
  // pressing a row repeatedly sends once while waiting
  let release: () => void = () => {}
  const gate = new Promise<void>((resolve) => (release = resolve))
  let count = 0
  const slow = fake({ reveal: async () => (count++, await gate, { opened: 'self' as const }) })
  await slow.panel.load()
  const first = slow.panel.reveal('wt:a')
  const second = slow.panel.reveal('wt:a')
  release()
  await Promise.all([first, second])
  assert.equal(count, 1)
})

test('press: a successful open does not clear other notes; the open note changes on the next open', async () => {
  const late = fake({ run: async () => Promise.reject(Object.assign(new Error('late'), { code: 'timeout' })) })
  await late.panel.load()
  late.panel.pick('wt:a')
  late.panel.review()
  await new Promise((resolve) => setTimeout(resolve, 5))
  await late.panel.confirm()
  const before = late.sp().note
  assert.equal(before, '끝났는지 아직 몰라요. 다시 스캔해서 확인해 주세요.')
  await late.panel.reveal('wt:a')
  assert.equal(late.sp().note, before)
  // the open note (parent, failure) goes once the next open succeeds
  let next: 'parent' | 'self' = 'parent'
  const g = fake({ reveal: async () => ({ opened: next }) })
  await g.panel.load()
  await g.panel.reveal('wt:a')
  assert.equal(g.sp().note, '이미 없어서 가장 가까운 윗 폴더를 열었어요.')
  next = 'self'
  await g.panel.reveal('wt:a')
  assert.equal(g.sp().note, null)
})

// ───────────── long previews ─────────────

const PENDING: SpacePlan = { rows: [], total: 0, bin: 0, notes: [], blocked: [], key: null, measuredAt: null, pending: 'p1' }
const flush = () => new Promise((resolve) => setTimeout(resolve, 5))

test('press: on "still checking" it asks again with the same id, showing "checking" meanwhile', async () => {
  let release: (plan: SpacePlan) => void = () => {}
  let asked = 0
  const f = fake({
    plan: async () => PENDING,
    planWait: async (id) => (assert.equal(id, 'p1'), ++asked === 1 ? PENDING : new Promise<SpacePlan>((resolve) => (release = resolve)))
  })
  await f.panel.load()
  f.panel.pick('wt:a')
  f.panel.review()
  await flush()
  assert.deepEqual([asked, f.sp().ask?.plan, f.sp().ask?.failed], [2, null, false])
  release(PLAN)
  await flush()
  assert.equal(f.sp().ask?.plan?.key, PLAN.key)
})

test('press: closing or scanning while checking stops asking, and a late answer does not reopen the preview', async () => {
  for (const close of ['cancelAsk', 'scan'] as const) {
    let release: (plan: SpacePlan) => void = () => {}
    let asked = 0
    const f = fake({ plan: async () => PENDING, planWait: () => (asked++, new Promise<SpacePlan>((resolve) => (release = resolve))) })
    await f.panel.load()
    f.panel.pick('wt:a')
    f.panel.review()
    await flush()
    await f.panel[close]()
    release(PENDING)
    await flush()
    assert.deepEqual([asked, f.sp().ask], [1, null], close)
  }
})

test('press: when another panel finishes removing, the answer of a preview being checked is dropped', async () => {
  let release: (plan: SpacePlan) => void = () => {}
  const f = fake({ plan: () => new Promise<SpacePlan>((resolve) => (release = resolve)) })
  await f.panel.load()
  f.panel.pick('wt:a')
  f.panel.review()
  f.panel.onDone(DONE)
  release(PLAN)
  await flush()
  assert.equal(f.sp().ask, null)
})

test('press: if asking again fails, it says it could not check', async () => {
  const f = fake({ plan: async () => PENDING, planWait: async () => Promise.reject(new Error('x')) })
  await f.panel.load()
  f.panel.pick('wt:a')
  f.panel.review()
  await flush()
  assert.equal(f.sp().ask?.failed, true)
})

test('press: if it stays "still checking" for ever, it eventually says it could not check', async () => {
  let asked = 0
  const f = fake({ plan: async () => PENDING, planWait: async () => (asked++, PENDING) })
  await f.panel.load()
  f.panel.pick('wt:a')
  f.panel.review()
  await flush()
  assert.deepEqual([f.sp().ask?.failed, f.sp().ask?.plan, asked], [true, null, 15])
})
