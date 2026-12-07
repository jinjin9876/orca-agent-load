import { assert, test } from 'orca/testing'
import { t } from '../i18n'
import { onboarding, type OnboardState } from './onboard'

/** the ordinary state with no hint: macOS, a project, the check tool, hook off, some jobs */
const usual: OnboardState = { platform: 'darwin', repos: 2, installed: true, hookOn: false, tasks: 3 }
const keys = (more: Partial<OnboardState>) => onboarding({ ...usual, ...more })

test('each situation that needs a hint gives its tab and key', () => {
  assert.deepEqual(keys({ repos: 0 }), [{ tab: 'now', key: 'now.onboard.repos' }])
  assert.deepEqual(keys({ installed: false }), [{ tab: 'wait', key: 'wait.log.setup' }])
  assert.deepEqual(keys({ hookOn: true }), [{ tab: 'wait', key: 'setup.panel.removeFirst' }])
  assert.deepEqual(keys({ tasks: 0 }), [{ tab: 'work', key: 'work.onboard.none' }])
})

test('off macOS every tab shows just one line and no other hint', () => {
  const all = [{ tab: 'all', key: 'common.onboard.platform' }]
  for (const platform of ['linux', 'win32', '']) {
    assert.deepEqual(keys({ platform }), all)
    // still a single line when other situations apply too
    assert.deepEqual(keys({ platform, repos: 0, installed: false, hookOn: true, tasks: 0 }), all)
  }
})

test('boundary: one project and zero bots gives no hint, and no situation gives an empty list', () => {
  assert.deepEqual(keys({ repos: 1 }), [])
  assert.deepEqual(keys({ tasks: 1 }), [])
  assert.deepEqual(onboarding(usual), [])
})

test('several situations all appear, in the order Now, Queue, Jobs', () => {
  const out = keys({ repos: 0, installed: false, hookOn: true, tasks: 0 })
  assert.deepEqual(out.map((x) => x.tab), ['now', 'wait', 'wait', 'work'])
  assert.deepEqual(out.map((x) => x.key), ['now.onboard.repos', 'wait.log.setup', 'setup.panel.removeFirst', 'work.onboard.none'])
})

test('hint text exists in English and Korean and no key name shows', () => {
  for (const key of ['common.onboard.platform', 'now.onboard.repos', 'wait.log.setup', 'setup.panel.removeFirst', 'work.onboard.none']) {
    for (const lang of ['ko', 'en'] as const) assert.ok(t(lang, key) !== key && t(lang, key).length > 0, `${lang} ${key}`)
  }
  assert.equal(t('ko', 'common.onboard.platform'), '이 플러그인은 macOS에서만 돌아요.')
  assert.equal(t('ko', 'now.onboard.repos'), 'Orca에 프로젝트를 더하면 프로젝트별로 나눠 보여요.')
  assert.equal(t('ko', 'work.onboard.none'), '도는 에이전트나 오래 도는 작업이 없어요.')
  assert.equal(t('ko', 'setup.panel.removeFirst'), "플러그인을 지우기 전에 '제거'를 먼저 눌러 주세요.")
})
