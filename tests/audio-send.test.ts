import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { stripTypeScriptTypes } from 'node:module'
import { extname } from 'node:path'
import { test } from 'node:test'
import { runInNewContext } from 'node:vm'

const app = await readFile(new URL('../public/app.js', import.meta.url), 'utf8')
const server = await readFile(new URL('../src/server.ts', import.meta.url), 'utf8')
const validateFile = runInNewContext(
  app.slice(app.indexOf('const mediaTypeRules ='), app.indexOf('async function api(')) +
  app.slice(app.indexOf('function validateSelectedFile('), app.indexOf('function showLocalAttachment(')) +
  '\nvalidateSelectedFile',
)
const { validateMediaName, validateMediaUrl } = runInNewContext(
  stripTypeScriptTypes(server.slice(server.indexOf('const mediaUploadLimits:'), server.indexOf('async function receiveMediaUpload('))) +
  '\n({ validateMediaName, validateMediaUrl })', { extname, URL },
)

test('voice uploads and URL sends accept the same four audio formats', () => {
  for (const extension of ['silk', 'mp3', 'wav', 'ogg']) {
    for (const suffix of [extension, extension.toUpperCase()]) {
      const name = 'voice.' + suffix
      const url = 'https://example.org/' + name + '?download=1'
      assert.equal(validateFile({ name, size: 1024 }, false, 'audio'), true)
      validateMediaName('audio', name)
      assert.equal(validateMediaUrl('audio', url), url)
    }
  }
})

test('audio validation still rejects unsupported files, oversized uploads and unsafe URL schemes', () => {
  assert.throws(() => validateFile({ name: 'voice.aac', size: 42 }, false, 'audio'), /仅支持/)
  assert.throws(() => validateMediaName('audio', 'voice.mp3.exe'), /仅支持/)
  assert.throws(() => validateMediaUrl('audio', 'https://example.org/file.zip?name=clip.mp3'), /仅支持/)
  assert.throws(() => validateMediaUrl('audio', 'file:///clip.wav'), /HTTP/)
  assert.throws(() => validateFile({ name: 'clip.ogg', size: 200 * 1024 * 1024 + 1 }, false, 'audio'), /200 MB/)
})
