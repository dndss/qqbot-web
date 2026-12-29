import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const { chromium, webkit } = await import(process.env.PLAYWRIGHT_MODULE
  ? pathToFileURL(process.env.PLAYWRIGHT_MODULE).href : 'playwright')
const edge = 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'
const browser = process.argv.includes('--webkit') ? await webkit.launch()
  : await chromium.launch({ headless: true, ...(existsSync(edge) ? { executablePath: edge } : {}) })
const screenshots = process.env.TEST_OUTPUT_DIR || fileURLToPath(new URL('../data/test-results/kuikly/', import.meta.url))
const avatarUrl = 'https://thirdqq.qlogo.cn/g?b=oidb&k=local-test&s=0'
const missingAvatar = 'https://thirdqq.qlogo.cn/missing.png'
const names = ['周末徒步小队', '林夏', '星光摄影社', '许一舟', '产品交流群', '安然', '山野咖啡馆', '乐乐', '羽毛球约球群', '何小北', '星球读书会', '江月']
const previews = ['小雨：大家周六见！', '明天一起出发吗？', '阿南：[图片]', '收到了，谢谢！', '夏天：新版上线啦 🎉', '晚点聊～', '小周：周日还有位置吗', '今天的天气真好', '阿青：还差一个人', '好呀', '周六一起读书', '下次见']
const rooms = names.map((title, i) => ({
  id: 'room-' + i, type: i % 2 ? 'private' : 'group', targetId: 'demo-' + i, title,
  subtitle: i % 2 ? '私聊' : '群聊', groupMemberCount: 26, unread: i === 1 ? 2 : i === 4 ? 8 : 0,
  lastMessage: previews[i], updatedAt: Date.now() - 1_800_000 * i,
}))
const openid = '0123456789ABCDEF0123456789ABCDEF'
rooms[0].targetId = rooms[1].targetId = openid
const groupPath = '/groups/' + openid
const userPath = '/users/' + openid
const messages = [
  ['小雨', '这周六的徒步活动，在哪里集合呀？'],
  ['小蓝助手', '早上 8:30 在公园南门集合。全程约 6 公里，预计中午返回。'],
  ['许一舟', '我带上相机，给大家拍合照 📷'],
  ['林夏', '需要准备什么吗？'],
  ['小蓝助手', '记得带水、防晒帽和一双舒适的运动鞋。山顶风大，可以再带件薄外套。'],
  ['小雨', '大家周六见！'],
].map(([senderName, content], i) => ({
  id: String(i), conversationId: rooms[0].id, direction: senderName === '小蓝助手' ? 'outgoing' : 'incoming',
  senderId: String(i), senderName, content, roles: senderName === '小雨' ? ['owner'] : [],
  timestamp: Date.now() - (6 - i) * 60000, status: 'received',
}))
const nudge = {
  ...messages.at(-1), id: 'nudge', content: '小雨 戳了戳 你', timestamp: Date.now(),
  parts: [{ type: 'nudge', from: '小雨', action: '戳了戳', to: '你' }],
}
messages.push(nudge)
rooms[0].lastMessage = nudge.content

try {
  await mkdir(screenshots, { recursive: true })
  const page = await browser.newPage({ viewport: { width: 1366, height: 860 }, colorScheme: 'light' })
  const errors = []
  page.setDefaultTimeout(5000)
  page.setDefaultNavigationTimeout(30000)
  page.on('pageerror', error => { errors.push(error.message); console.error(error.stack) })
  const shot = name => page.screenshot({ path: join(screenshots, name + '.png') })
  await page.addInitScript(() => {
    window.EventSource = class extends EventTarget {
      constructor() { super(); window.testEvents = this }
    }
  })
  const pushAvatar = url => page.evaluate(avatarUrl => {
    const data = JSON.stringify({ state: 'connected', account: { id: 'bot', name: '小蓝助手', avatarUrl } })
    window.testEvents.dispatchEvent(new MessageEvent('status', { data }))
  }, url)
  const checkAvatars = (src, outgoing = 0) => page.waitForFunction(({ src, outgoing }) => {
    const images = document.querySelectorAll('#profile-button img, .phone-profile img, .outgoing .message-avatar img')
    return images.length === 2 + outgoing && [...images].every(img =>
      img.getAttribute('src') === src && img.complete && img.naturalWidth > 0)
  }, { src, outgoing })
  let online = false
  await page.route('**/*', async route => {
    if (route.request().url() === avatarUrl) return route.fulfill({
      contentType: 'image/svg+xml',
      body: '<svg xmlns="http://www.w3.org/2000/svg" width="80" height="80"><rect width="80" height="80" fill="#7056d9"/><path fill="white" d="M40 10Q45 35 70 40Q45 45 40 70Q35 45 10 40Q35 35 40 10"/></svg>',
    })
    if (route.request().url() === missingAvatar) return route.fulfill({ status: 404 })
    const { pathname } = new URL(route.request().url())
    if (pathname.startsWith('/api/')) {
      if (pathname === '/api/update/status') return route.fulfill({ json: { state: 'idle' } })
      if (pathname === '/api/status') return route.fulfill({ json: online
        ? { state: 'connected', account: { id: 'bot', name: '小蓝助手', avatarUrl } }
        : { state: 'disconnected' } })
      if (pathname === '/api/accounts') return route.fulfill({ json: online ? [{ name: '小蓝助手', id: 'bot', selected: true }] : [] })
      if (pathname === '/api/conversations') return route.fulfill({ json: online ? rooms : [] })
      if (pathname.endsWith('/messages')) {
        const room = rooms.find(item => pathname === '/api/conversations/' + encodeURIComponent(item.id) + '/messages')
        assert.ok(room)
        const rows = room === rooms[0] ? messages : [{ ...messages[0], conversationId: room.id, content: room.title }]
        return route.fulfill({ json: { messages: rows, hasMore: false } })
      }
      if (pathname.endsWith('/read')) return route.fulfill({ json: {} })
      throw new Error('Unexpected API ' + pathname)
    }
    const path = pathname === '/vendor/markdown-it.js' ? fileURLToPath(import.meta.resolve('markdown-it/browser'))
      : fileURLToPath(new URL('../public/' + (route.request().isNavigationRequest() ? 'index.html' : pathname.slice(1)), import.meta.url))
    await route.fulfill({ path })
  })

  await page.goto('http://localhost/')
  await page.locator('#account-select option').waitFor({ state: 'attached' })
  await page.locator('[data-kuikly-css-class="rail-pane"]').waitFor()
  await checkAvatars('/favicon.svg')
  await shot('welcome')
  online = true
  await page.reload()
  const list = page.locator('.conversation-list')
  const count = n => page.waitForFunction(n => document.querySelectorAll('.conversation-item').length === n, n)
  await count(rooms.length)
  await checkAvatars(avatarUrl)
  await page.locator('#contacts-tab').click()
  await page.waitForFunction(() => document.querySelector('.conversation-top time')?.textContent === '')
  const contactNames = await list.locator('strong').allTextContents()
  assert.deepEqual(contactNames, names.slice().sort((a, b) => a.localeCompare(b, 'zh-CN')))
  await page.locator('#search-input').fill('徒步')
  await count(1)
  await page.locator('#search-input').fill('没有的名字')
  await page.locator('#empty-list-title').getByText('没有匹配结果').waitFor()
  await page.locator('#messages-tab').click()
  await page.locator('[data-filter="unread"]').click()
  await count(2)
  await page.locator('[data-filter="all"]').click()
  await count(rooms.length)
  assert.deepEqual(await list.locator('strong').allTextContents(), names)
  await list.locator('button').first().click()
  await page.locator('.message-row').last().waitFor()
  assert.equal(new URL(page.url()).pathname, groupPath)
  await list.locator('button').nth(1).click()
  await page.locator('.message-bubble').getByText(names[1], { exact: true }).waitFor()
  assert.equal(new URL(page.url()).pathname, userPath)
  await page.goBack()
  await page.locator('[data-message-id="nudge"]').waitFor()
  assert.equal(new URL(page.url()).pathname, groupPath)
  await page.goForward()
  await page.locator('#chat-title').getByText(names[1]).waitFor()
  assert.equal(new URL(page.url()).pathname, userPath)
  await page.reload()
  await page.locator('.message-bubble').getByText(names[1], { exact: true }).waitFor()
  await page.goto('http://localhost' + groupPath)
  await page.locator('[data-message-id="nudge"]').waitFor()
  await page.locator('#detail-panel').waitFor()
  await checkAvatars(avatarUrl, 2)
  const notice = page.locator('[data-message-id="nudge"]')
  assert.equal(await notice.locator('.message-nudge-text').textContent(), nudge.content)
  assert.equal(await notice.locator('.message-avatar, .message-bubble').count(), 0)
  assert.equal(await list.locator('.conversation-preview').first().textContent(), nudge.content)
  await notice.click({ button: 'right' })
  await page.getByRole('button', { name: '查看消息数据' }).waitFor()
  await page.keyboard.press('Escape')
  await page.locator('#message-input').fill('草稿')
  await pushAvatar(missingAvatar)
  await checkAvatars('/favicon.svg', 2)
  await pushAvatar(avatarUrl)
  await checkAvatars(avatarUrl, 2)
  assert.equal(await page.locator('.incoming [data-bot-avatar]').count(), 0)
  assert.equal(await page.locator('#message-input').inputValue(), '草稿')
  await page.locator('#message-input').fill('')
  await shot('desktop')
  await page.locator('#desktop-detail-close').click()
  await page.locator('#detail-panel').waitFor({ state: 'hidden' })
  await page.locator('#emoji-button').click()
  await page.getByRole('button', { name: '😊', exact: true }).click()
  assert.equal(await page.locator('#message-input').inputValue(), '😊')
  await page.locator('#message-input').fill('')
  await page.locator('#theme-toggle').click()
  await shot('dark')
  await page.locator('#theme-toggle').click()
  await page.setViewportSize({ width: 390, height: 844 })
  await page.locator('#mobile-back-button').click()
  await page.locator('#chat-panel').waitFor({ state: 'hidden' })
  assert.equal(new URL(page.url()).pathname, '/')
  await page.locator('.phone-profile img').waitFor()
  await shot('mobile-list')
  await list.locator('button').last().click()
  await page.locator('#chat-title').getByText(names.at(-1)).waitFor()
  await page.locator('#mobile-back-button').click()
  await list.locator('button').first().click()
  await page.locator('#chat-title').getByText(names[0]).waitFor()
  await checkAvatars(avatarUrl, 2)
  await notice.locator('.message-more-button').waitFor()
  await shot('mobile-chat')
  const live = {
    ...nudge, id: 'live-nudge', content: '**小雨** 拍了拍 <小林>',
    parts: [{ type: 'nudge', from: '**小雨**', action: '拍了拍', to: '<小林>' }],
  }
  await page.evaluate(message => {
    const data = JSON.stringify({ message, accountId: 'bot' })
    window.testEvents.dispatchEvent(new MessageEvent('message', { data }))
  }, live)
  assert.equal(await page.locator('[data-message-id="live-nudge"] .message-nudge-text').textContent(), live.content)
  // Simulate a keyboard that shrinks just the visual viewport, as on iOS.
  await page.locator('#message-input').fill('未发送的草稿')
  await page.evaluate(() => {
    Object.defineProperty(visualViewport, 'height', { configurable: true, value: 480 })
    visualViewport.dispatchEvent(new Event('resize'))
  })
  await page.waitForFunction(() => document.querySelector('#composer').getBoundingClientRect().bottom === 480)
  await page.evaluate(() => {
    delete visualViewport.height
    visualViewport.dispatchEvent(new Event('resize'))
  })
  await page.waitForFunction(() => document.querySelector('#composer').getBoundingClientRect().bottom === innerHeight)
  assert.equal(await page.locator('#message-input').inputValue(), '未发送的草稿')
  await page.locator('#detail-toggle-button').click()
  await page.locator('#detail-panel').waitFor()
  await page.goBack()
  await page.locator('#detail-panel').waitFor({ state: 'hidden' })
  assert.equal(new URL(page.url()).pathname, groupPath)
  assert.equal(await page.locator('#message-input').inputValue(), '未发送的草稿')
  await page.goBack()
  await list.waitFor()
  assert.equal(new URL(page.url()).pathname, '/')
  await page.goForward()
  await page.locator('#chat-title').getByText(names[0]).waitFor()
  await page.goto('http://localhost' + userPath)
  await page.locator('#chat-title').getByText(names[1]).waitFor()
  await page.locator('#mobile-back-button').click()
  await list.waitFor()
  assert.equal(new URL(page.url()).pathname, '/')
  await page.goto('http://localhost/users/not-found')
  await page.locator('#toast.error').filter({ hasText: '找不到该会话' }).waitFor()
  assert.equal(new URL(page.url()).pathname, '/')
  for (const width of [320, 760, 761, 1024, 1100, 1101, 1600]) {
    await page.setViewportSize({ width, height: 700 })
    await page.waitForFunction(width => document.querySelector('#app-shell > div > div').clientWidth === width, width)
    assert.equal(await page.locator('#chat-panel').isVisible(), width > 760)
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), width)
  }
  assert.deepEqual(errors, [])
  console.log(browser.browserType().name(), 'Kuikly Web layout, bot avatars, navigation, filters and composer passed')
} finally {
  await browser.close()
}
