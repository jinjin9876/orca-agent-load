// Cache list and block tests with a fake tool finder and runner only: the real npm cache clean or simctl is never called.
import { assert, test } from 'orca/testing'
import type { Runner } from '../discover'
import type { Proc } from '../read'
import type { GuardContext } from '../remove'
import { askedPath, blockedBy, cacheLines, cacheSpec, CACHES, type CacheEnv } from './caches'

const HOME = '/nonexistent/home/u'
const guard: GuardContext = {
  home: HOME, uid: 501, pluginDir: `${HOME}/orca/plugins/rm/1.0.0`, repoPaths: [`${HOME}/dev/group/app`], botHomes: [`${HOME}/.orca/bots/kit`],
  liveTmpNames: new Set(), realpath: () => null, sameVolume: () => true
}
/** tools: tool name → existing executable. asks: tool → answer when asked */
function env(options: { tools?: string[]; asks?: Record<string, string | Error>; missing?: string[] } = {}) {
  const tools = options.tools ?? ['xcrun', 'npm', 'pnpm', 'pip3', 'swift', 'playwright']
  const log: string[][] = []
  const run: Runner = async (file, args) => {
    log.push([file, ...args])
    const answer = options.asks?.[file.slice(file.lastIndexOf('/') + 1)]
    if (answer instanceof Error) throw answer
    if (answer === undefined) throw new Error('unexpected command')
    return answer
  }
  const e: CacheEnv = {
    home: HOME, ctx: guard, run,
    findBin: (candidates) => {
      const name = candidates[0].slice(candidates[0].lastIndexOf('/') + 1)
      return tools.includes(name) ? `/fake/bin/${name}` : null
    },
    exists: async (path) => !(options.missing ?? []).some((m) => path.includes(m))
  }
  return { e, log }
}
const ids = (lines: { id: string }[]) => lines.map((l) => l.id)
const ASKS = { pnpm: `${HOME}/Library/pnpm/store/v3\n`, pip3: `${HOME}/Library/Caches/pip\n` }

test('cache list: with every tool and folder all eleven rows appear', async () => {
  const lines = await cacheLines(env({ asks: ASKS }).e)
  assert.deepEqual(ids(lines), CACHES.map((c) => c.id))
  assert.equal(lines.length, 11)
  const by = new Map(lines.map((l) => [l.id, l]))
  assert.deepEqual(by.get('pnpm')!.paths, [`${HOME}/Library/pnpm/store/v3`])
  assert.deepEqual(by.get('gradle')!.paths, [`${HOME}/.gradle/caches`, `${HOME}/.gradle/wrapper/dists`])
})

test('cache list: no tool, no row', async () => {
  const lines = await cacheLines(env({ tools: [], asks: ASKS }).e)
  // only rows needing no tool (DerivedData to the Trash, size-only places) and the optional Playwright remain
  assert.deepEqual(ids(lines), ['derivedData', 'playwright', 'gradle', 'avd', 'claudeHistory'])
  const only = await cacheLines(env({ tools: ['npm'], asks: ASKS }).e)
  assert.ok(ids(only).includes('npm') && !ids(only).includes('pnpm') && !ids(only).includes('simAll') && !ids(only).includes('swiftpm'))
})

test('cache list: no row when pnpm or pip answers outside home, on the protected list, several lines, empty, relative or an error', async () => {
  for (const answer of ['/opt/elsewhere/pnpm\n', `${HOME}\n`, `${HOME}/Documents\n`, `${HOME}/.orca/bots/kit/store\n`, `${HOME}/.ssh/x\n`, `${HOME}/a/b\n${HOME}/c/d\n`, '\n', '', 'relative/path', `${HOME}/a/../b/c`, new Error('exit 1')]) {
    const lines = await cacheLines(env({ asks: { pnpm: answer, pip3: answer } }).e)
    assert.ok(!ids(lines).includes('pnpm') && !ids(lines).includes('pip'), String(answer))
  }
  assert.equal(askedPath(`${HOME}/Library/pnpm/store/v3\n`, { home: HOME, ctx: guard }), `${HOME}/Library/pnpm/store/v3`)
  // hidden when a link points at the protected list
  const linked = { home: HOME, ctx: { ...guard, realpath: (p: string) => (p.endsWith('/store/v3') ? `${HOME}/.orca/bots/kit` : null) } }
  assert.equal(askedPath(`${HOME}/Library/pnpm/store/v3`, linked), null)
})

test('cache list: no folder, no row (not shown as 0)', async () => {
  const lines = await cacheLines(env({ asks: ASKS, missing: ['/.npm', 'DerivedData', '/Library/pnpm'] }).e)
  assert.ok(!ids(lines).includes('npm') && !ids(lines).includes('derivedData') && !ids(lines).includes('pnpm'))
  assert.ok(ids(lines).includes('simAll') && ids(lines).includes('gradle'))
  // if only one of two places exists, only that one is included
  const part = await cacheLines(env({ asks: ASKS, missing: ['wrapper/dists'] }).e)
  assert.deepEqual(part.find((l) => l.id === 'gradle')!.paths, [`${HOME}/.gradle/caches`])
})

test('cache list: Gradle, emulators and Claude conversation history are size only', async () => {
  const lines = await cacheLines(env({ asks: ASKS }).e)
  for (const id of ['gradle', 'avd', 'claudeHistory']) {
    const line = lines.find((l) => l.id === id)!
    assert.equal(line.mode, 'sizeOnly')
    assert.equal(line.how, null)
    assert.equal(line.warn, null)
  }
  assert.deepEqual(lines.filter((l) => l.mode === 'sizeOnly').map((l) => l.id), ['gradle', 'avd', 'claudeHistory'])
})

test('cache list: Playwright without an executable goes to the Trash and npx is not called', async () => {
  const none = env({ tools: [], asks: ASKS })
  const lines = await cacheLines(none.e)
  const line = lines.find((l) => l.id === 'playwright')!
  assert.equal(line.mode, 'trash')
  assert.equal(line.how, 'space.how.bin')
  assert.ok(none.log.every(([file]) => !file.endsWith('/npx')))
  const have = (await cacheLines(env({ asks: ASKS }).e)).find((l) => l.id === 'playwright')!
  assert.equal(have.mode, 'clear')
  assert.equal(have.how, 'space.how.playwright')
})

test('cache list: the Xcode build cache goes to the Trash, other tool rows use the official command', async () => {
  const modes = Object.fromEntries((await cacheLines(env({ asks: ASKS }).e)).map((l) => [l.id, l.mode]))
  assert.deepEqual(modes, { simUnavailable: 'clear', simAll: 'clear', derivedData: 'trash', npm: 'clear', pnpm: 'clear', pip: 'clear', swiftpm: 'clear', playwright: 'clear', gradle: 'sizeOnly', avd: 'sizeOnly', claudeHistory: 'sizeOnly' })
})

test('cacheSpec: an unknown id is null', () => {
  assert.equal(cacheSpec('npm')!.id, 'npm')
  for (const id of ['', 'nope', 'toString', '__proto__', 5, null, undefined, {}]) assert.equal(cacheSpec(id), null, String(id))
})

// ───────────── Blocks ─────────────

const proc = (name: string, command = name): Proc => ({ pid: 1, ppid: 0, pri: 20, stopped: false, zombie: false, waiting: false, rss: 0, age: 0, time: 0, name, command })
const line = (id: string) => ({ blockers: CACHES.find((c) => c.id === id)!.blockers })

test('blocks: a booted simulator blocks erase all but not delete unavailable', () => {
  assert.equal(blockedBy(line('simAll'), [], 1), 'space.blocked.simBooted')
  assert.equal(blockedBy(line('simAll'), [], 0), null)
  assert.equal(blockedBy(line('simUnavailable'), [], 3), null)
})

test('blocks: each running tool blocks its cache', () => {
  assert.equal(blockedBy(line('derivedData'), [proc('xcodebuild', 'xcodebuild -scheme A build')], 0), 'space.blocked.xcodebuild')
  assert.equal(blockedBy(line('derivedData'), [proc('Xcode', '/Applications/Xcode.app/Contents/MacOS/Xcode')], 0), 'space.blocked.xcodeApp')
  assert.equal(blockedBy(line('npm'), [proc('npm', 'npm install')], 0), 'space.blocked.npm')
  assert.equal(blockedBy(line('npm'), [proc('node', 'node /opt/homebrew/lib/node_modules/npm/bin/npm-cli.js ci')], 0), 'space.blocked.npm')
  assert.equal(blockedBy(line('pnpm'), [proc('node', 'node /x/pnpm.cjs install')], 0), 'space.blocked.pnpm')
  assert.equal(blockedBy(line('pip'), [proc('Python', '/usr/bin/python3 -m pip install x')], 0), 'space.blocked.pip')
  assert.equal(blockedBy(line('pip'), [proc('pip3', '/usr/bin/pip3 install x')], 0), 'space.blocked.pip')
  assert.equal(blockedBy(line('swiftpm'), [proc('swift-build', '/usr/bin/swift-build')], 0), 'space.blocked.swift')
  assert.equal(blockedBy(line('swiftpm'), [proc('xcodebuild')], 0), 'space.blocked.xcodebuild')
  assert.equal(blockedBy(line('playwright'), [proc('chrome-headless-', 'chrome-headless-shell --remote')], 0), 'space.blocked.test')
})

test('blocks: tools run through an interpreter (node pnpm, python3.14 pip3) are recognised by script name', () => {
  assert.equal(blockedBy(line('pnpm'), [proc('node', 'node /opt/homebrew/bin/pnpm install')], 0), 'space.blocked.pnpm')
  assert.equal(blockedBy(line('pip'), [proc('python3.14', '/opt/homebrew/Cellar/python@3.14/3.14.0/bin/python3.14 /opt/homebrew/bin/pip3 install x')], 0), 'space.blocked.pip')
})

test('blocks: pnpm blocks only writing commands (install, add, store …), not long-running dev, dlx or exec, even with node option values', () => {
  for (const command of ['pnpm dev', 'pnpm dlx @x/mcp-server', 'node /opt/homebrew/bin/pnpm exec vite', 'pnpm --filter web dev'])
    assert.equal(blockedBy(line('pnpm'), [proc('node', command)], 0), null, command)
  for (const command of ['pnpm install', 'pnpm i', 'pnpm it', 'pnpm install-test', 'pnpm create vite', 'pnpm self-update','pnpm --filter web add x', 'node --max-old-space-size 4096 /opt/homebrew/bin/pnpm install', 'node /x/pnpm.cjs store prune'])
    assert.equal(blockedBy(line('pnpm'), [proc('node', command)], 0), 'space.blocked.pnpm', command)
})

test('blocks: long-running npm exec or run does not block clearing the npm cache; installs do', () => {
  for (const command of ['npm exec some-mcp-server', 'node /opt/homebrew/bin/npm exec foo', 'npm run dev', 'npm start', 'npm --prefix /x exec y', 'npm --loglevel silly exec z'])
    assert.equal(blockedBy(line('npm'), [proc('node', command)], 0), null, command)
  for (const command of ['npm install', 'npm i left-pad', 'npm ci', 'npm --silent update', 'npm --prefix /x install', 'npm -w pkg ci', 'npm --workspace web install', 'npm --loglevel silly i', 'npm uninstall x','node /opt/homebrew/lib/node_modules/npm/bin/npm-cli.js install', 'npm cache verify'])
    assert.equal(blockedBy(line('npm'), [proc('node', command)], 0), 'space.blocked.npm', command)
})

test('blocks: commands that only name it (grep, shell) and helper processes do not block', () => {
  assert.equal(blockedBy(line('npm'), [proc('grep', 'grep npm /x')], 0), null)
  assert.equal(blockedBy(line('derivedData'), [proc('zsh', 'zsh -c echo xcodebuild')], 0), null)
  assert.equal(blockedBy(line('playwright'), [proc('chrome-headless-', 'chrome-headless-shell --type=renderer')], 0), null)
  assert.equal(blockedBy(line('pip'), [proc('pipe', 'pipe')], 0), null)
  assert.equal(blockedBy(line('gradle'), [proc('java', 'java -jar x.jar')], 0), null)
  assert.equal(blockedBy({ blockers: [] }, [proc('xcodebuild')], 9), null)
  assert.equal(blockedBy(line('npm'), [], 0), null)
})

test('blocks: with several blockers, the reason of the first listed', () => {
  assert.equal(blockedBy(line('derivedData'), [proc('Xcode'), proc('xcodebuild')], 0), 'space.blocked.xcodebuild')
})
