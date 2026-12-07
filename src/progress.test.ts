// Bad input to tools/progress.sh. It stops before writing anything, so no folder is created or removed. Errors are in English.
import { execFile } from 'node:child_process'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { assert, test } from 'orca/testing'

const SCRIPT = fileURLToPath(new URL('../tools/progress.sh', import.meta.url))

function progress(...args: string[]): Promise<{ code: number | string | undefined; stderr: string }> {
  // The file is written only after the numbers are checked. Only bad input is given, so nothing appears in this folder.
  const env = { PATH: '/usr/bin:/bin', HOME: tmpdir(), PROGRESS_DIR: tmpdir() }
  return new Promise((resolve) => {
    execFile('/bin/bash', [SCRIPT, ...args], { timeout: 10_000, maxBuffer: 1 << 16, env }, (error, _stdout, stderr) => resolve({ code: error?.code, stderr }))
  })
}

test('progress.sh: stops with an English error for non-numbers or a total that is 0 or less or infinite', async () => {
  for (const bad of [['x', '10'], ['5', 'y'], ['5', '0'], ['5', '-3'], ['5', 'inf'], ['nan', '10']]) {
    const { code, stderr } = await progress('title', ...bad)
    assert.equal(code, 1, bad.join(' '))
    assert.equal(stderr.trim(), 'Done and total must be numbers, and total must be greater than 0', bad.join(' '))
    assert.ok(!/[가-힣]/.test(stderr), stderr)
  }
})
