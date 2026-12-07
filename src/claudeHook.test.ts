// Pure function tests. Samples are made up and paths are non-existent ones (/nonexistent) only.
// The hook command runs only in a separate process with a mkdtemp folder as HOME. The real ~/.claude and ~/.orca are untouched.
import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { afterEach, assert, test } from 'orca/testing'
import { HOOK_COMMAND, hookState, withHook, withoutHook } from './claudeHook'

const command = (line: string, timeout?: number) => ({ type: 'command', command: line, ...(timeout ? { timeout } : {}) })
const DELETE = command('python3 /nonexistent/home/.claude/hooks/delete_guard.py', 10)
const BRANCH = command('python3 /nonexistent/home/.claude/hooks/branch_guard.py', 10)
const ORCA = command('/bin/sh /nonexistent/home/.orca/agent-hooks/claude-hook.sh')
const OURS = { matcher: 'Bash', hooks: [{ type: 'command', command: HOOK_COMMAND, timeout: 10 }] }
const SAMPLE = {
  model: 'sonnet',
  env: { SOMETHING: '한글 값' },
  permissions: { allow: ['Bash(ls:*)'], deny: [] },
  hooks: {
    PreToolUse: [{ matcher: 'Bash', hooks: [DELETE] }, { matcher: 'Bash', hooks: [BRANCH] }, { matcher: '*', hooks: [ORCA] }],
    Stop: [{ hooks: [ORCA] }]
  },
  alwaysThinkingEnabled: true
}

const write = (value: unknown, indent: number | string = 2, end = '\n') => JSON.stringify(value, null, indent) + end
const pre = (text: string) => JSON.parse(text).hooks?.PreToolUse
function text(result: { text: string } | { problem: string }): string {
  if ('problem' in result) throw new Error(result.problem)
  return result.text
}
const refused = (result: { text: string } | { problem: string }) => 'problem' in result && result.problem.length > 0

test('keeps existing groups and adds ours at the end', () => {
  const before = write(SAMPLE)
  assert.equal(hookState(before), 'off')
  const after = text(withHook(before, 'ko'))
  assert.deepEqual(pre(after), [...SAMPLE.hooks.PreToolUse, OURS])
  assert.equal(after, write({ ...SAMPLE, hooks: { ...SAMPLE.hooks, PreToolUse: [...SAMPLE.hooks.PreToolUse, OURS] } }))
  assert.equal(hookState(after), 'on')
})

test('adding then removing gives byte-identical text, and adding twice still gives one', () => {
  const merged = { ...SAMPLE, hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [DELETE, BRANCH] }, { matcher: '*', hooks: [ORCA] }] } }
  for (const sample of [SAMPLE, merged]) {
    for (const indent of [2, 4, '\t']) {
      for (const end of ['\n', '']) {
        const before = write(sample, indent, end)
        const once = text(withHook(before, 'ko'))
        assert.equal(text(withHook(once, 'ko')), once)
        assert.equal(pre(once).length, sample.hooks.PreToolUse.length + 1)
        assert.equal(text(withoutHook(once, 'ko')), before)
      }
    }
  }
})

test('settings without hooks or PreToolUse also return to the original after add and remove', () => {
  for (const sample of [{}, { model: 'sonnet' }, { hooks: { Stop: [{ hooks: [ORCA] }] }, model: 'x' }]) {
    const before = write(sample)
    const after = text(withHook(before, 'ko'))
    assert.deepEqual(pre(after), [OURS])
    assert.equal(text(withoutHook(after, 'ko')), before)
  }
  // an empty field may disappear after removal
  assert.equal(text(withoutHook(text(withHook(write({ hooks: { PreToolUse: [] }, model: 'x' }), 'ko')), 'ko')), write({ model: 'x' }))
})

test('creates new text when there is no file', () => {
  assert.equal(hookState(null), 'off')
  const made = text(withHook(null, 'ko'))
  assert.equal(made, write({ hooks: { PreToolUse: [OURS] } }))
  assert.equal(hookState(made), 'on')
  assert.equal(text(withoutHook(made, 'ko')), write({}))
})

test('unreadable text or another shape is not modified', () => {
  const bad = [
    '', ' ', '\n', '[]', 'null', '3', '"글"', '{', '{\n  // 주석\n  "model": "x"\n}\n', '{\n  "model": "x",\n}\n',
    write({ hooks: [] }), write({ hooks: null }), write({ hooks: '글' }), write({ hooks: { PreToolUse: {} } }), write({ hooks: { PreToolUse: null } })
  ]
  for (const input of bad) {
    assert.equal(hookState(input), 'unreadable', input)
    assert.ok(refused(withHook(input, 'ko')), input)
    assert.ok(refused(withoutHook(input, 'ko')), input)
  }
})

test('a layout that would change on rewrite (duplicate keys, hand alignment) is read but not modified', () => {
  const odd = [
    '{\n  "model": "a",\n  "model": "b"\n}\n',
    '{"model": "x"}\n',
    '{\n   "model": "x"\n}\n',
    '{\n  "model": "x",\n  "allow": ["a", "b"]\n}\n',
    '{\n  "model": "\\u0041"\n}\n',
    '{\n  "wait": 1.0\n}\n',
    '{\r\n  "model": "x"\r\n}\r\n',
    '{\n  "model": "x"\n}\n\n',
    '\uFEFF{\n  "model": "x"\n}\n'
  ]
  for (const input of odd) {
    assert.ok(refused(withHook(input, 'ko')), JSON.stringify(input))
  }
  const handMade = `{"hooks": {"PreToolUse": [${JSON.stringify(OURS)}]}}`
  assert.equal(hookState(handMade), 'on')
  assert.equal(text(withHook(handMade, 'ko')), handMade) // nothing to change if already on
  assert.ok(refused(withoutHook(handMade, 'ko')))
  assert.equal(text(withoutHook('{"model": "x"}', 'ko')), '{"model": "x"}') // likewise with nothing to remove
})

test('when our hook sits in someone else\'s group, only ours is removed', () => {
  const mixed = write({ hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [DELETE, OURS.hooks[0], BRANCH] }] } })
  assert.equal(hookState(mixed), 'on')
  assert.equal(text(withHook(mixed, 'ko')), mixed)
  assert.equal(text(withoutHook(mixed, 'ko')), write({ hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [DELETE, BRANCH] }] } }))
})

test('different text, several entries or another tool matcher is "changed", and turning on repairs to one', () => {
  const older = command('python3 /nonexistent/home/.orca/bots/_shared/mac-load/gate_hook.py')
  const samples = [
    [{ matcher: 'Bash', hooks: [older] }],
    [OURS, OURS],
    [{ matcher: 'Bash', hooks: [DELETE, OURS.hooks[0]] }, OURS],
    [{ matcher: 'Edit', hooks: OURS.hooks }]
  ]
  for (const groups of samples) {
    const input = write({ hooks: { PreToolUse: groups } })
    assert.equal(hookState(input), 'changed', input)
    const fixed = text(withHook(input, 'ko'))
    assert.equal(hookState(fixed), 'on')
    assert.equal(pre(fixed).flatMap((g: { hooks: { command: string }[] }) => g.hooks).filter((h: { command: string }) => h.command.includes('gate_hook.py')).length, 1)
  }
  assert.deepEqual(pre(text(withHook(write({ hooks: { PreToolUse: samples[2] } }), 'ko'))), [{ matcher: 'Bash', hooks: [DELETE] }, OURS])
})

test('repairing does not reorder the settings fields', () => {
  const older = command('python3 /nonexistent/home/.orca/bots/_shared/mac-load/gate_hook.py')
  const before = write({ hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [older] }] }, model: 'x' })
  assert.equal(text(withHook(before, 'ko')), write({ hooks: { PreToolUse: [OURS] }, model: 'x' }))
})

test('"disabled" when all hooks are off; foreign entries of unknown shape are left alone', () => {
  const off = write({ disableAllHooks: true, hooks: { PreToolUse: [OURS] } })
  assert.equal(hookState(off), 'disabled')
  assert.equal(hookState(write({ disableAllHooks: true })), 'disabled')
  assert.equal(text(withHook(off, 'ko')), off)
  const strange = [null, 3, '글', { matcher: 'Bash' }, { matcher: 'Bash', hooks: 'x' }, { matcher: 'Bash', hooks: [null, { type: 'command' }] }, { hooks: [] }]
  const before = write({ hooks: { PreToolUse: strange } })
  assert.equal(hookState(before), 'off')
  assert.deepEqual(pre(text(withHook(before, 'ko'))), [...strange, OURS])
  assert.equal(text(withoutHook(text(withHook(before, 'ko')), 'ko')), before)
})

const homes: string[] = []
/** only folders mkdtemp made are cleaned up */
afterEach(async () => {
  for (const home of homes.splice(0)) if (home.startsWith(`${tmpdir()}/rm-hook-`)) await rm(home, { recursive: true })
})

async function runHook(file: string | null): Promise<{ code: number; out: string }> {
  const home = await mkdtemp(`${tmpdir()}/rm-hook-`)
  homes.push(home)
  const dir = `${home}/.orca/bots/_shared/mac-load`
  await mkdir(dir, { recursive: true })
  if (file !== null) await writeFile(`${dir}/gate_hook.py`, file, { flag: 'wx' })
  return new Promise((resolve) => {
    // only these two environment variables, so the current HOME does not leak
    execFile('/bin/sh', ['-c', HOOK_COMMAND], { timeout: 20_000, maxBuffer: 1 << 16, env: { HOME: home, PATH: '/usr/bin:/bin' } }, (error, stdout) =>
      resolve({ code: error ? Number(error.code ?? 1) : 0, out: stdout })
    )
  })
}

test('the hook command exits 0 even if the file is missing or broken', async () => {
  assert.deepEqual(await runHook(null), { code: 0, out: '' })
  assert.deepEqual(await runHook('def (:\n'), { code: 0, out: '' })
  assert.deepEqual(await runHook('raise SystemExit(2)\n'), { code: 0, out: '' })
  assert.deepEqual(await runHook('raise RuntimeError("x")\n'), { code: 0, out: '' })
  assert.deepEqual(await runHook('import os\nos.kill(os.getpid(), 9)\n'), { code: 0, out: '' })
  assert.deepEqual(await runHook('print("answer")\n'), { code: 0, out: 'answer\n' })
})
