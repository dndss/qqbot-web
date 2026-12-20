import assert from 'node:assert/strict'
import { test } from 'node:test'
import { parseAheadBehind } from '../src/update.ts'

test('update comparison parses git ahead and behind counts', () => {
  assert.deepEqual(parseAheadBehind('2\t5\n'), { ahead: 2, behind: 5 })
  assert.deepEqual(parseAheadBehind('0 0'), { ahead: 0, behind: 0 })
  assert.equal(parseAheadBehind('not a count'), null)
})
