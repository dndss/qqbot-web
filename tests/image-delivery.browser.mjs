import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { ImageService, parseImageUrl } from 'qq-official-bot'
import { JsonStore } from '../src/store.ts'

const playwright = await import(process.env.PLAYWRIGHT_MODULE
  ? pathToFileURL(process.env.PLAYWRIGHT_MODULE).href : 'playwright')
const { chromium } = playwright.default ?? playwright
const edge = 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe'
const browser = await chromium.launch({ headless: true, ...(existsSync(edge) ? { executablePath: edge } : {}) })
const directory = await mkdtemp(join(tmpdir(), 'qq-image-browser-'))

// All requests, including fake CDN URLs, are fulfilled locally. The actual
// SDK parser and the store resolve candidates, including nested attachments.
try {
  const store = new JsonStore(directory)
  const service = new ImageService()
  await store.initialize()
  const account = await store.saveAccount({ appid: 'browser-test', secret: 'fixture', name: 'Fixture' })
  const status = { state: 'disconnected', account: { id: account.id, name: account.name } }
  const conversation = { id: 'group:images', type: 'group', targetId: 'images', title: 'Image test',
    subtitle: 'Group', unread: 0, updatedAt: Date.now(), lastMessage: 'Sample' }
  const message = (id, parts) => ({ id, conversationId: conversation.id, direction: 'incoming', parts,
    senderName: '测试', senderId: 'sender', timestamp: Date.now(), status: 'received', content: '[图片]' })
  const image = (digest, variant, key) => {
    const file = Buffer.from([18, 20, ...Array(20).fill(digest), 24, 32, 32, 255, 10, 72, variant])
    const url = 'https://multimedia.nt.qq.com.cn/download?appid=1407&fileid=' +
      file.toString('base64url') + '&rkey=' + key + '&spec=0'
    return { type: 'image', url, imageInfo: parseImageUrl(url), width: 128, height: 64 }
  }
  const original = message('original', [
    image(1, 1, 'old'),
    { type: 'forward', title: '聊天记录', nodes: [
      { senderName: '甲', attachments: [{ kind: 'image' }], children: [
        { senderName: '乙', attachments: [{ kind: 'image', ...image(2, 1, 'nested') }] },
      ] },
    ] },
    { ...image(3, 1, 'unavailable'), deliveryUrl: image(3, 1, 'rotated').url },
  ])
  const replacement = message('replacement', [
    image(1, 1, 'sameFile'), image(1, 2, 'sameContent'), image(2, 2, 'newNested'),
    image(3, 1, 'stillBad'), image(3, 2, 'lastBad'),
  ])
  await store.addMessage(conversation, original)
  await store.addMessage(conversation, replacement)
  const sent = { ...message('sent', [{ type: 'image', name: 'photo.jpg', localCopyDisabled: true }]),
    direction: 'outgoing', status: 'sent' }
  const page = await browser.newPage({ viewport: { width: 1080, height: 840 } })
  page.setDefaultTimeout(6500)
  const errors = []
  page.on('pageerror', error => errors.push(error.message))
  await page.addInitScript(() => {
    window.EventSource = class extends EventTarget {
      constructor() { super(); window.testEvents = this }
    }
  })
  const emit = (type, payload) => page.evaluate(([name, value]) =>
    window.testEvents.dispatchEvent(new MessageEvent(name, { data: JSON.stringify(value) })), [type, payload])
  const requests = []
  const lookups = []
  const working = new Set(['sameContent', 'newNested'])
  const slow = Promise.withResolvers()
  const pending = Promise.withResolvers()
  await page.route('**/*', async route => {
    const url = new URL(route.request().url())
    if (url.hostname === 'multimedia.nt.qq.com.cn') {
      const key = url.searchParams.get('rkey')
      requests.push(key)
      if (route.request().headers().referer) errors.push('unexpected referrer')
      return working.has(key) ? route.fulfill({ contentType: 'image/svg+xml',
        body: '<svg xmlns="http://www.w3.org/2000/svg" width="128" height="64"><rect width="128" height="64" fill="#4574bb"/></svg>' })
        : route.fulfill({ status: 403, body: '' })
    }
    if (url.hostname !== 'workbench.test') return route.abort()
    const respond = json => route.fulfill({ json })
    const path = url.pathname
    if (path === '/api/status') return respond(status)
    if (path === '/api/accounts') return respond(store.listAccounts())
    if (path === '/api/conversations') return respond([conversation])
    if (path.endsWith('/messages')) return respond({ messages: [original, original, sent], hasMore: false })
    if (path.endsWith('/read')) return respond({ ok: true })
    const match = path.match(/\/messages\/([^/]+)\/images\/(\d+)\/alternatives$/)
    if (match) {
      assert.equal(url.searchParams.get('accountId'), account.id)
      assert.equal(url.searchParams.size, 1)
      assert.ok(path.startsWith('/api/conversations/' + encodeURIComponent(conversation.id) + '/'))
      lookups.push(Number(match[2]))
      const alternatives = await store.getImageAlternatives(conversation.id, match[1], Number(match[2]), account.id, service)
      if (match[1] === 'delayed') {
        pending.resolve()
        await slow.promise
      }
      return respond({ alternatives })
    }
    if (path === '/vendor/markdown-it.js') return route.fulfill({
      path: fileURLToPath(import.meta.resolve('markdown-it/browser')), contentType: 'text/javascript',
    })
    if (!/^\/[\w.-]*$/.test(path)) return route.abort()
    const file = new URL('../public/' + (path === '/' ? 'index.html' : path.slice(1)), import.meta.url)
    if (!existsSync(file)) return route.abort()
    return route.fulfill({ path: fileURLToPath(file) })
  })
  await page.goto('https://workbench.test/')
  await page.getByRole('button', { name: /Image test/ }).click()
  const row = page.locator('[data-message-id="original"].message-row')
  await row.locator('.image-retry').waitFor()
  assert.equal(await row.count(), 1, 'duplicate archived rows must not steal each other’s image elements')
  assert.equal(await page.locator('.message-row[data-message-id="sent"] .message-media-fallback').textContent(),
    'photo.jpg（未保留本地副本）')
  await row.locator('img[src*="sameContent"]').evaluate(img => img.decode())
  assert.deepEqual(lookups.toSorted(), [0, 3])
  assert.deepEqual(requests.toSorted(), ['old', 'sameFile', 'sameContent', 'rotated', 'unavailable', 'stillBad'].sort())
  assert.ok(requests.indexOf('rotated') < requests.indexOf('unavailable'))
  assert.ok((await row.locator('.message-image-link').getAttribute('href')).includes('sameContent'))
  await row.locator('.message-image').click()
  assert.ok((await page.locator('#lightbox-image').getAttribute('src')).includes('sameContent'))
  await page.locator('#close-lightbox').click()
  await row.locator('.forward-card').click()
  await page.locator('#forward-list img[src*="newNested"]').evaluate(img => img.decode())
  assert.equal(lookups.at(-1), 2)
  await page.locator('#close-forward').click()
  await emit('message', { message: message('text', [{ type: 'text', text: 'next' }]) })
  await page.locator('.message-row[data-message-id="text"]').waitFor()
  assert.equal(lookups.length, 3, 'list rebuilds preserve previous success and failure')
  working.add('unavailable')
  await row.locator('.image-retry').click()
  await row.locator('img[src*="unavailable"]').evaluate(img => img.decode())
  assert.equal(requests.filter(k => k === 'unavailable').length, 2)

  await store.updateMessage(conversation.id, replacement.id, { status: 'recalled' })
  await emit('message-update', { ...replacement, status: 'recalled' })
  await row.locator('.image-retry').waitFor()
  assert.equal(await row.locator('img[src*="sameContent"]').count(), 0)
  const fresh = message('new', [image(1, 3, 'fresh')])
  working.add('fresh')
  await store.addMessage(conversation, fresh)
  await emit('message', { message: fresh })
  await row.locator('img[src*="fresh"]').evaluate(img => img.decode())

  const broken = message('broken', [image(6, 1, 'expired')])
  await store.addMessage(conversation, broken)
  await emit('message', { message: broken })
  const brokenRow = page.locator('.message-row[data-message-id="broken"]')
  await brokenRow.locator('.image-retry').waitFor()
  const beforeRefresh = requests.length
  const beforeLookups = lookups.length
  const notify = (conversationId, accountId = account.id) => emit('message', {
    accountId, imageKeyUpdated: true,
    message: { ...message('quote', [{ type: 'text', text: '引用图片' }]), conversationId },
  })
  await notify('private:another')
  await notify('group:another', 'other-account')
  const unchanged = page.waitForResponse(response => response.url().includes('/messages/broken/images/0/alternatives'))
  await notify('group:another')
  await (await unchanged).finished()
  assert.equal(lookups.length, beforeLookups + 1, 'only a matching Bot and scene can prompt a lookup')
  assert.equal(requests.length, beforeRefresh, 'unchanged candidates do not retry expired URLs')
  service.observe(image(9, 2, 'anotherGroup').url, 'group:another', 'quote')
  working.add('anotherGroup')
  await notify('group:another')
  const restored = brokenRow.locator('img[src*="anotherGroup"]')
  await restored.evaluate(img => img.decode())
  assert.equal(await restored.getAttribute('src'), image(6, 1, 'anotherGroup').url)
  assert.deepEqual(requests.slice(beforeRefresh), ['anotherGroup'])
  assert.equal(await row.locator('img[src*="fresh"]').count(), 1)
  service.clear()
  const delayed = message('delayed', [image(1, 1, 'delayed')])
  await store.addMessage(conversation, delayed)
  await emit('message', { message: delayed })
  await Promise.race([pending.promise, page.waitForTimeout(4000).then(() => assert.fail('lookup never started'))])
  await emit('reset', { accounts: [], status: { state: 'disconnected' }, conversations: [] })
  const before = requests.length
  slow.resolve()
  await page.waitForTimeout(150)
  assert.equal(await page.locator('.message-row').count(), 0)
  assert.equal(requests.length, before, 'account reset cancels stale lookup')
  assert.deepEqual(errors, [])
  console.log('Image delivery passed: direct, nested, retries, preview, cooldown, recall, live key rotation, account switch')
} finally {
  await browser.close()
  await rm(directory, { recursive: true, force: true })
}
