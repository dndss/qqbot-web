import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { sdkMatches } from '../scripts/ensure-sdk.mjs'
import { parseAheadBehind } from '../src/update.ts'

test('update comparison parses git ahead and behind counts', () => {
  assert.deepEqual(parseAheadBehind('2\t5\n'), { ahead: 2, behind: 5 })
  assert.deepEqual(parseAheadBehind('0 0'), { ahead: 0, behind: 0 })
  assert.equal(parseAheadBehind('not a count'), null)
})

test('SDK check detects stale and missing nested files even when the entry point is unchanged', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'web-qq-sdk-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const bundled = join(dir, 'bundled')
  const installed = join(dir, 'installed')
  assert.throws(() => sdkMatches(bundled, installed), /缺少内置 SDK/)
  for (const folder of [bundled, installed]) {
    await mkdir(join(folder, 'message'), { recursive: true })
    await writeFile(join(folder, 'index.js'), 'same')
  }
  await writeFile(join(bundled, 'message', 'forward.js'), 'new')
  assert.equal(sdkMatches(bundled, installed), false)
  await writeFile(join(installed, 'message', 'forward.js'), 'old')
  assert.equal(sdkMatches(bundled, installed), false)
  await writeFile(join(installed, 'message', 'forward.js'), 'new')
  assert.equal(sdkMatches(bundled, installed), true)
  await writeFile(join(bundled, 'index.d.ts'), 'updated declarations')
  assert.equal(sdkMatches(bundled, installed), false)
  await writeFile(join(installed, 'index.d.ts'), 'updated declarations')
  assert.equal(sdkMatches(bundled, installed), true)
})
