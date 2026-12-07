// Sample text for tests. All folders and names are made up.
import { toTrees, type Discovery } from '../discover'
export const HOME = '/Users/u'

/** One ps line. Column widths are those of macOS ps. */
export function psLine(p: {
  pid: number; ppid?: number; pri?: number; stat?: string; rssMb?: number; age?: string; time?: string; name: string; command: string
}): string {
  const pad = (v: string | number, n: number) => String(v).padStart(n)
  return `${pad(p.pid, 5)} ${pad(p.ppid ?? 1, 5)} ${pad(p.pri ?? 31, 3)} ${(p.stat ?? 'S').padEnd(4)} ${pad((p.rssMb ?? 10) * 1024, 6)} ${pad(p.age ?? '10:00', 11)} ${pad(p.time ?? '0:01.00', 9)} ${p.name.padEnd(16)} ${p.command}`
}

export const LSOF = `p501
fcwd
n/Users/u/orca/workspaces/demo-grid/reef
p502
fcwd
n/Users/u/work/한글 폴더
`

export const GPU_CLIENTS = `+-o AGXDeviceUserClient  <class AGXDeviceUserClient, id 0x100000100, !registered, !matched, active, busy 0, retain 5>
    {
      "AppUsage" = ()
      "IOUserClientCreator" = "pid 400, WindowServer"
    }

+-o AGXDeviceUserClient  <class AGXDeviceUserClient, id 0x100000101, !registered, !matched, active, busy 0, retain 5>
    {
      "AppUsage" = ({"API"="Metal","lastSubmittedTime"=1000,"accumulatedGPUTime"=1000000000},{"API"="Metal","lastSubmittedTime"=0,"accumulatedGPUTime"=500000000})
      "IOUserClientCreator" = "pid 400, WindowServer"
      "CommandQueueCount" = 3
    }

+-o AGXDeviceUserClient  <class AGXDeviceUserClient, id 0x100000200, !registered, !matched, active, busy 0, retain 5>
    {
      "AppUsage" = ({"API"="Metal","lastSubmittedTime"=1,"accumulatedGPUTime"=70})
      "IOUserClientCreator" = "pid 900, qemu-system-aarc"
    }
`
export const GPU_TOTAL = `+-o AGXAcceleratorG13G  <class AGXAcceleratorG13G>
    {
      "PerformanceStatistics" = {"In use system memory (driver)"=0,"Alloc system memory"=5001,"Tiler Utilization %"=28,"Renderer Utilization %"=29,"Device Utilization %"=30}
    }
`

const UDID = '11111111-2222-3333-4444-555555555555'
export const SIM_UDID = UDID
export const SIMCTL = JSON.stringify({
  devices: { 'com.apple.CoreSimulator.SimRuntime.iOS-26-5': [{ udid: UDID, name: 'iPhone 16', state: 'Booted' }] }
})

const tree = (id: string, path: string, displayName: string, parent: string | null, agents: object[] = [], repoId?: string) => ({
  worktreeId: id, path: HOME + path, displayName, parent: parent && { selector: parent }, agents, ...(repoId && { repoId })
})
/** 2026-12-02 14:50 KST */
export const NOW = 1796190600000
const agent = (state: string, minutes: number, taskTitle: string | null, last: string | null) => ({
  state, stateStartedAt: NOW - minutes * 60_000, taskTitle, conversationName: taskTitle ?? 'main', lastAssistantMessage: last,
  prompt: '지시 글은 패널로 가지 않는다 PROMPT-SECRET'
})
export const WORKTREES = JSON.stringify({
  ok: true,
  result: {
    truncated: false,
    worktrees: [
      tree('folder:b1', '/.orca/bots/beta', 'Beta', null, [agent('done', 5, null, '봇 채팅의 마지막 말')]),
      tree('folder:b2', '/.orca/bots/theta', 'Theta', null, [agent('working', 3, null, '**확인**하고 있어요\n둘째 줄')]),
      tree('w1', '/orca/workspaces/demo-grid/reef', '로그인 화면 고치기', 'folder:b1', [agent('working', 40, '파일 다시 만들기', '312 통과')], 'r-demo-grid'),
      tree('w2', '/orca/workspaces/side-tool/main-work', '작은 도구', 'folder:b2', [agent('blocked', 12, null, '두 안 중 어느 쪽인가요?')], 'r-side-tool'),
      tree('w3', '/orca/workspaces/demo-ios/gulf', '2.0.0 출시', 'w4', [agent('done', 60, null, '끝'), agent('done', 90, null, '앞 일')], 'r-demo-ios'),
      tree('w4', '/orca/workspaces/demo-ios/old', '지난 일', 'folder:b3', [agent('done', 60 * 48, null, '이틀 전')], 'r-demo-ios'),
      tree('folder:b3', '/.orca/bots/alpha', 'Alpha', null)
    ]
  }
})

// ── Owner-finding samples: fake values of made-up bots and projects (tests only) ───────────

/** Bot folder name → bot name. The folder name is the bot id. */
export const BOT_NAMES: Readonly<Record<string, string>> = {
  alpha: 'Alpha', beta: 'Beta', gamma: 'Gamma', delta: 'Delta',
  epsilon: 'Epsilon', zeta: 'Zeta', eta: 'Eta', theta: 'Theta'
}
/** A table imitating the "project name → bot folder name" map a user stores in plugin storage */
export const PROJECT_BOTS_SAMPLE: Readonly<Record<string, string>> = {
  'demo-ios': 'alpha',
  'demo-android': 'alpha',
  'demo-web': 'alpha',
  'demo-arcade': 'eta',
  'demo-board': 'epsilon',
  'demo-atlas': 'gamma',
  'demo-clips': 'delta',
  'demo-grid': 'beta',
  'demo-notes': 'zeta',
  'demo-panel': 'theta'
}
const REPO_NAMES = [
  'demo-grid', 'demo-ios', 'demo-android', 'demo-web', 'demo-board', 'demo-atlas', 'demo-clips', 'demo-notes',
  'demo-arcade', 'demo-panel', 'side-tool', 'New-Game', 'Unknown-Thing'
]
/** remote addresses of repositories (shortened for comparing) */
export const remoteOf = (name: string): string => `github.com/tester/${name.toLowerCase()}`
export const DISCOVERY: Discovery = {
  bots: Object.entries(BOT_NAMES).map(([folder, name]) => ({ id: folder, name, folder })),
  repos: REPO_NAMES.map((name) => ({ id: `r-${name}`, name, path: `${HOME}/work/${name}`, color: null, remote: remoteOf(name) })),
  worktrees: toTrees(JSON.parse(WORKTREES).result.worktrees),
  errors: []
}

/**
 * A separate clone for unattended runs (~/work/<project>-auto) finds its project through the git remote; the test gives
 * that answer. cwds are process working folders (home already resolved).
 */
export function autoRemotes(cwds: Iterable<string>): Map<string, { root: string; remote: string }> {
  const out = new Map<string, { root: string; remote: string }>()
  for (const cwd of cwds) {
    const hit = cwd.match(/^(.*\/work\/([^/]+)-auto)(\/.*)?$/)
    if (hit) out.set(cwd, { root: hit[1], remote: remoteOf(hit[2]) })
  }
  return out
}

/** sample answers of orca bot list --json and orca repo list --json */
export const BOT_LIST = JSON.stringify({ ok: true, result: { bots: DISCOVERY.bots.map((b) => ({ id: b.id, name: b.name })) } })
export const REPO_LIST = JSON.stringify({
  ok: true,
  result: { repos: DISCOVERY.repos.map((r) => ({ id: r.id, path: r.path, displayName: r.name, badgeColor: r.color, gitRemoteIdentity: { canonicalKey: r.remote } })) }
})
