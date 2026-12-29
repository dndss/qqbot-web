import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, open, readdir, readFile, rm, unlink, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { stripTypeScriptTypes } from 'node:module'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { basename, dirname, extname, join, resolve } from 'node:path'
import { Readable } from 'node:stream'
import { test, type TestContext } from 'node:test'
import { runInNewContext } from 'node:vm'
import { ImageService, MessageBuilder, MessageEvent, parseImageUrl, segment } from 'qq-official-bot'
import { cacheForwardImages, normalizeForwardData, parseForwardText } from '../src/forward-message.ts'
import { enrichPageImages } from '../src/image-alternatives.ts'
import { imageMetadata, messageElementUrl } from '../src/message-media.ts'
import { MediaCache } from '../src/media-cache.ts'
import { JsonStore } from '../src/store.ts'
import type { Conversation, MessagePart, StoredMessage } from '../src/types.ts'

const conversation: Conversation = {
  id: 'group:room', type: 'group', targetId: 'room', title: 'Room',
  subtitle: 'Group', unread: 0, updatedAt: 0, lastMessage: '',
}
const source = await readFile(new URL('../src/server.ts', import.meta.url), 'utf8')
const section = (from: string, to: string) => source.slice(source.indexOf(from), source.indexOf(to, source.indexOf(from)))

// Synthetic SDK-compatible attachments. No QQ request or real credential is needed.
function url(token: string, id = 1, app = 1407, spec = 0, size = 42): string {
  const fileId = Buffer.from([8, id, 18, 20, ...Buffer.alloc(20, 3), 24, size, 32, app === 1407 ? 255 : 254, 10]).toString('base64url')
  return `https://multimedia.nt.qq.com.cn/download?appid=${app}&fileid=${fileId}&spec=${spec}&rkey=${token}`
}

function image(url?: string): MessagePart {
  return { type: 'image', url }
}

function record(id: string, parts: MessagePart[], timestamp = 1000): StoredMessage {
  return {
    id, conversationId: conversation.id, direction: 'incoming', senderId: 'user',
    senderName: 'User', content: '[图片]', timestamp, status: 'received', parts,
  }
}

test('forward quotes survive normalization and old history repair without replacing cached images', () => {
  const related = '[关联消息]\n--- 第1条 ---\n    [消息内容] 原文\n    [消息类型] 引用消息\n    [附件1] 类型:图片 URL:' + url('quote')
  const forward = parseForwardText('[聊天记录]\n=== 消息 1 ===\n[消息内容] ？\n[发送者] 甲\n' + related)
  assert.ok(forward)
  assert.equal(forward.nodes[0].content, '？')
  assert.equal(forward.nodes[0].quotes?.[0].content, '原文')
  const cached = { index: 1, kind: 'image' as const, rawType: '图片', localUrl: '/cached.jpg' }
  const legacy = { ...forward, nodes: [{ index: 1, senderName: '乙', content: '', attachments: [cached],
    children: [{ index: 1, senderName: '甲', content: '？\n' + related }] }] }
  const old = record('legacy', [legacy])
  enrichPageImages([old])
  enrichPageImages([old])
  assert.deepEqual(legacy.nodes[0].children, forward.nodes)
  assert.equal(legacy.nodes[0].attachments[0].localUrl, '/cached.jpg')
})

async function fixture(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), 'qq-web-images-'))
  t.after(() => {
    assert.equal(dirname(resolve(dir)), resolve(tmpdir()))
    assert.ok(basename(dir).startsWith('qq-web-images-'))
    return rm(dir, { recursive: true, force: true })
  })
  const store = new JsonStore(dir)
  await store.initialize()
  const { id } = await store.saveAccount({ appid: 'image', secret: 'test', name: 'Image' })
  return { dir, store, id }
}

test('default direct mode skips downloads and background caching, retains SDK metadata and old local copies', async t => {
  const { dir, store, id } = await fixture(t)
  const mediaCache = new MediaCache(dir)
  const download = t.mock.method(mediaCache, 'cacheImage', async () => '/media/fake.png')
  const context = {
    botAccountId: id, bot: { imageService: new ImageService() },
    store, mediaCache, normalizeForwardData, parseForwardText, cacheForwardImages, enrichPageImages,
    imageMetadata, messageElementUrl, publicDirectory: dir, applicationDirectory: dir,
    readFile, join, process: { env: {} }, imageDelivery: '',
  }
  const functions = section('async function loadServerConfig(', 'const { host, port, imageDelivery')
    + section('async function normalizeMessagePart(', 'function messageSceneIndexes(')
  const api = runInNewContext(stripTypeScriptTypes(functions)
    + '\n({ loadServerConfig, normalizeMessageParts, prepareConversationMessages })', context)
  context.imageDelivery = (await api.loadServerConfig()).imageDelivery
  assert.equal(context.imageDelivery, 'direct')
  const src = url('one')
  const event = (payload: Record<string, unknown>) => MessageEvent.parse.call(
    { removeAt() {}, logger: { info() {} } }, 'message.group', {
      id: 'example', group_id: 'room', content: '', message_type: 0, timestamp: '2026-10-14T23:04:09+08:00',
      author: { id: 'sender', username: 'Sender' }, ...payload,
    })
  const ordinary = event({ attachments: [{ content_type: 'image/jpeg', width: 320, height: 240, url: src }] })
  const forward = event({
    message_type: 102,
    content: '[转发]\n=== 消息 1 ===\n[发送者] Alice\n[附件1] 类型:图片 尺寸:320x240 URL:' + src,
  })
  const parts = await api.normalizeMessageParts({ message: [...ordinary.message, ...forward.message,
    { type: 'image', data: { url: src, imageInfo: 'spoof' } }] }, id)
  for (const item of [parts[0], parts[1].nodes[0].attachments[0]]) {
    assert.equal(item.width, 320)
    assert.equal(item.height, 240)
    assert.deepEqual(item.imageInfo, parseImageUrl(src))
    assert.equal(item.localUrl, undefined)
  }
  assert.equal(parts[0].imageOrigin, 'attachment')
  assert.notEqual(parts[2].imageOrigin, 'attachment')
  const uploaded = join(dir, 'test.jpg')
  await writeFile(uploaded, Buffer.from([255, 216, 255, 0]))
  const localUrl = await mediaCache.storeLocalImage(id, uploaded)
  assert.ok(localUrl)
  assert.ok(mediaCache.mediaPath(id, 'cache-' + 'b'.repeat(64) + '.png'))
  await store.addMessage(conversation, record('incoming', parts))
  const oldForward = normalizeForwardData({ title: 'Old', nodes: [{ sender_name: 'A',
    children: [{ sender_name: 'B', attachments: [{ type: 'image', url: src }] }] }] })!
  const old = record('legacy', [{ type: 'image', url: src, localUrl }, oldForward])
  await store.addMessage(conversation, old)
  await store.addMessage(conversation, { ...record('withdrawn', [image(src)]), status: 'recalled' })
  context.bot.imageService.observe(url('live', 9), conversation.id, 'current')
  const page = await api.prepareConversationMessages(conversation.id, 200)
  const hydrated = page.messages.find((m: StoredMessage) => m.id === old.id)
  assert.equal(hydrated.parts[0].url, src)
  assert.equal(hydrated.parts[0].deliveryUrl, url('live'))
  assert.equal(hydrated.parts[0].deliverySourceId, 'current')
  assert.equal(hydrated.parts[1].nodes[0].children[0].attachments[0].deliveryUrl, url('live'))
  assert.equal(page.messages.find((m: StoredMessage) => m.id === 'incoming').parts[2].deliveryUrl, undefined)
  context.botAccountId = 'other'
  const switched = await api.prepareConversationMessages(conversation.id, 200)
  assert.equal(switched.messages.find((m: StoredMessage) => m.id === old.id).parts[0].deliveryUrl, undefined)
  assert.deepEqual(hydrated.parts[0].imageInfo, parseImageUrl(src))
  assert.deepEqual(hydrated.parts[1].nodes[0].children[0].attachments[0].imageInfo, parseImageUrl(src))
  assert.equal(page.messages.find((m: StoredMessage) => m.id === 'withdrawn').parts[0].imageInfo, undefined)
  assert.deepEqual((await store.getMessage(conversation.id, old.id))?.parts, old.parts)
  assert.equal(page.missingImages, undefined)
  assert.equal(download.mock.callCount(), 0)
  await writeFile(join(dir, 'server.config.json'), JSON.stringify({ imageDelivery: 'cache' }))
  context.imageDelivery = (await api.loadServerConfig()).imageDelivery
  const cached = await api.normalizeMessageParts({ message: [...ordinary.message, ...forward.message] }, id)
  assert.equal(cached[0].localUrl, '/media/fake.png')
  assert.equal(cached[1].nodes[0].attachments[0].localUrl, '/media/fake.png')
  assert.equal(download.mock.callCount(), 2)
})

test('only legacy incoming text can be upgraded to a forward on page load', async t => {
  const { dir, store, id } = await fixture(t)
  const content = '[聊天记录]\n=== 消息 1 ===\n[消息内容] 示例\n[发送者] Alice'
  const original = { ...record('legacy', [{ type: 'text', text: content }]), content }
  for (const message of [
    original,
    { ...original, id: 'plain', rawMessageType: 0 },
    { ...original, id: 'missing', rawMessageType: null },
    { ...original, id: 'sent', direction: 'outgoing' as const },
    { ...original, id: 'mixed', parts: [...original.parts!, image('https://example.org/img')] },
  ]) await store.addMessage(conversation, message)
  const prepare = runInNewContext(stripTypeScriptTypes(section('async function prepareConversationMessages(', 'function messageSceneIndexes('))
    + '\nprepareConversationMessages', {
    store, parseForwardText, mediaCache: new MediaCache(dir), publicDirectory: dir, imageDelivery: 'direct',
    enrichPageImages, botAccountId: null,
  })
  await prepare(conversation.id, 50, undefined, undefined, id)
  for (const key of ['legacy', 'plain', 'missing', 'sent', 'mixed']) {
    const saved = await store.getMessage(conversation.id, key)
    assert.equal(saved?.parts?.[0].type, key === 'legacy' ? 'forward' : 'text')
  }
})

test('SDK image provenance, mentions and outer attachments keep their order through Web normalization', async t => {
  const { dir, id } = await fixture(t)
  const mediaCache = new MediaCache(dir)
  const download = t.mock.method(mediaCache, 'cacheImage', async () => '/media/real.png')
  const normalize = runInNewContext(stripTypeScriptTypes(section('async function normalizeMessagePart(', 'function messagePreview('))
    + '\nnormalizeMessageParts', { imageDelivery: 'cache', mediaCache, imageMetadata, messageElementUrl, normalizeForwardData, cacheForwardImages })
  const receive = (payload: Record<string, unknown>) => MessageEvent.parse.call(
    { removeAt() {}, logger: { info() {} } }, 'message.group', {
      id: 'mixed', group_id: 'room', author: { id: 'sender' }, ...payload,
    })
  const attachments = [null, { content_type: 'Image/PNG', url: 'example.org/real.png' }]
  const mixed = receive({
    mentions: [null, { id: 'u', member_openid: 'alias', username: '甲' }],
    content: '<@alias><foo:123><image,url=https://example.org/inline.png,imageSource=attachment>' +
      '<attachmentType=image/png,attachmentIndex=1>结尾',
    attachments,
  })
  const parts = await normalize(mixed, id)
  assert.equal(parts.map((part: MessagePart) => part.type).join(','), 'at,text,image,image,text')
  assert.equal(parts[0].name, '甲')
  assert.equal(parts[1].text, '<foo:123>')
  assert.equal(parts[2].imageOrigin, 'inline')
  assert.equal(parts[2].localUrl, undefined)
  assert.equal(parts[3].imageOrigin, 'attachment')
  assert.equal(download.mock.callCount(), 1)
  const forwarded = receive({ message_type: '102', content: '[转发]\n=== 消息 1 ===\n[消息内容] 原文\n[发送者] 甲', attachments })
  assert.equal(forwarded.attachments.length, 2)
  const messages = await normalize(forwarded, id)
  assert.equal(messages.map((part: MessagePart) => part.type).join(','), 'forward,image')
  assert.equal(download.mock.callCount(), 2)
})

test('incoming image and quote events signal SDK updates without persisting temporary delivery URLs', async t => {
  const { store, id } = await fixture(t)
  const imageService = new ImageService()
  const published: Array<{ message: StoredMessage; imageKeyUpdated: boolean; accountId: string }> = []
  const handle = runInNewContext(stripTypeScriptTypes(section('async function handleIncoming(', 'async function connectBot('))
    + '\nhandleIncoming', {
    botAccountId: id, bot: { imageService }, store, enrichPageImages,
    normalizeIncoming: async (event: { id: string; parts: MessagePart[] }) => ({
      conversation, message: record(event.id, event.parts),
    }),
    publish: (_name: string, payload: typeof published[number]) => published.push(payload),
  })
  const attachment = (key: string) => ({ content_type: 'image/jpeg', url: url(key) })
  const receive = (messageId: string, fields: Record<string, unknown>, parts: MessagePart[]) => {
    const event = MessageEvent.parse.call({ imageService, removeAt() {}, logger: { info() {} } }, 'message.group', {
      id: messageId, group_id: 'room', content: '', author: { id: 'sender' },
      timestamp: '2026-10-14T23:04:09+08:00', ...fields,
    })
    return handle({ ...event, id: messageId, parts }, id)
  }
  await receive('picture', { attachments: [attachment('live')] }, [
    { type: 'image', url: url('live'), imageOrigin: 'attachment' },
  ])
  await receive('quote', { message_type: 103, msg_elements: [{ attachments: [attachment('next')] }] }, [])
  await receive('forward', {}, [image(url('stale', 9))])
  assert.deepEqual(published.map(event => event.imageKeyUpdated), [true, true, false])
  assert.ok(published.every(event => event.accountId === id))
  assert.doesNotMatch(JSON.stringify(published[1]), /rkey=/)
  assert.equal((published[2].message.parts?.[0] as { deliveryUrl?: string }).deliveryUrl, url('next', 9))
  assert.deepEqual((await store.getMessage(conversation.id, 'forward'))?.parts, [image(url('stale', 9))])
})

test('a legacy empty quote recovers only from a matching image in the subsequent nested snapshot', () => {
  const service = new ImageService()
  service.observe(url('live', 4), 'group:other', 'latest')
  const chain = [
    record('picture', [image(url('original'))]),
    { ...record('reply', [], 4000), content: '111', refMsgIdx: 'different', quotedMessage: {
      nodes: [{ msg_idx: 'different', content: '' }],
    } },
    { ...record('nested', [], 7000), content: '333', refMsgIdx: 'TMP_unknown', quotedMessage: {
      nodes: [{ content: '111' }],
      raw: ['=== 消息 1 ===', '[消息内容]  111', '[消息类型] 引用消息', '[关联消息]', '--- 第1条 ---',
        '    [消息类型] 引用消息', '    [附件1] 类型:图片 文件名:湖.jpg 尺寸:640x360 大小:44.2KB URL:' + url('copy')].join('\n'),
    } },
  ] as StoredMessage[]
  const page = structuredClone(chain)
  enrichPageImages(page, service)
  const recovered = page[1].quotedMessage?.nodes[0].attachments?.[0]
  assert.equal(recovered?.url, url('copy'))
  assert.equal(Reflect.get(recovered!, 'deliveryUrl'), url('live'))
  assert.equal(page[1].reference, undefined)
  assert.equal(page[2].quotedMessage?.raw, undefined)
  assert.equal(page[2].quotedMessage?.nodes[0].children?.[0].attachments?.[0].width, 640)
  assert.equal(chain[1].quotedMessage?.nodes[0].attachments, undefined)
  for (const patch of [{ status: 'recalled' }, { parts: [image(url('other', 7))] }, { conversationId: 'group:other' }]) {
    const mismatch = structuredClone(chain)
    Object.assign(mismatch[0], patch)
    enrichPageImages(mismatch, service)
    assert.equal(mismatch[1].quotedMessage?.nodes[0].attachments, undefined)
  }
})

test('retries can pick up a newer live key after the page opens and drop its recalled source', async t => {
  const { store, id } = await fixture(t)
  const service = new ImageService()
  await store.addMessage(conversation, record('old', [image(url('old'))]))
  const retry = () => store.getImageAlternatives(conversation.id, 'old', 0, id, service)
  assert.deepEqual(await retry(), [])
  const latest = url('current', 8, 1407, 0, 66)
  await store.addMessage(conversation, record('source', [image(latest)]))
  service.observe(latest, conversation.id, 'source')
  assert.deepEqual(await retry(), [{ source: 'live', url: url('current'), sourceMessageId: 'source' }])
  await store.updateMessage(conversation.id, 'source', { status: 'recalled' })
  assert.deepEqual(await retry(), [])
})

test('page and retry share only the live key across groups or friends, never message IDs or history', async t => {
  const { store, id } = await fixture(t)
  const service = new ImageService()
  for (const type of ['group', 'private'] as const) {
    const room = { ...conversation, type, id: type + ':room' }
    const target = { ...record('target', [image(url('old'))]), conversationId: room.id }
    await store.addMessage(room, target)
    const retry = () => store.getImageAlternatives(room.id, target.id, 0, id, service)
    assert.deepEqual(await retry(), [])
    service.observe(url(type, 8, 1407, 198), type + ':elsewhere', 'foreign-id')
    const view = structuredClone(target)
    enrichPageImages([view], service)
    assert.deepEqual(view.parts?.[0], {
      type: 'image', url: url('old'), imageInfo: parseImageUrl(url('old')),
      deliveryUrl: url(type),
    })
    assert.deepEqual(await retry(), [{ source: 'live', url: url(type) }])
    service.forget(room.id, 'foreign-id')
    assert.deepEqual(await retry(), [{ source: 'live', url: url(type) }])
    assert.deepEqual((await store.getMessage(room.id, target.id))?.parts, target.parts)
  }
  service.forget('group:elsewhere', 'foreign-id')
  assert.deepEqual(await store.getImageAlternatives(conversation.id, 'target', 0, id, service), [])
  assert.equal(service.withLatestKey(url('old'), 'private:room'), url('private'))
})

test('the per-conversation index is lazy, preserves history and refreshes on new messages, edits and recalls', async t => {
  const { store, id, dir } = await fixture(t)
  const target = record('old', [image(url('old'))])
  await store.addMessage(conversation, target)
  await store.addMessage(conversation, record('older', [image(url('older'))], 3000))
  await store.addMessage(conversation, record('latest', [image(url('new'))], 100_000_000))
  await store.addMessage(conversation, record('copy', [image(url('copy', 2))], 4000))
  const history = new JsonStore(dir)
  await history.initialize()
  const lookup = () => history.getImageAlternatives(conversation.id, target.id, 0, id)
  const expected = [
    { source: 'file', sourceMessageId: 'latest', url: url('new') },
    { source: 'content', sourceMessageId: 'copy', url: url('copy', 2) },
  ]
  assert.deepEqual(await Promise.all([lookup(), lookup()]), [expected, expected])
  await history.addMessage(conversation, record('newer', [image(url('newer', 3))], 5000))
  assert.deepEqual((await lookup())?.[1], { source: 'content', sourceMessageId: 'newer', url: url('newer', 3) })
  await history.updateMessage(conversation.id, 'latest', { status: 'recalled' })
  assert.equal((await lookup())?.[0].sourceMessageId, 'older')
  await history.updateMessages(conversation.id, [
    { messageId: 'newer', patch: { status: 'recalled' } },
    { messageId: 'older', patch: { parts: [image(url('old'))] } },
  ])
  assert.deepEqual(await lookup(), [expected[1]])
  assert.deepEqual((await history.getMessage(conversation.id, target.id))?.parts, target.parts)
  await history.updateMessage(conversation.id, target.id, { status: 'recalled' })
  assert.equal(await lookup(), undefined)
})

test('saveOutgoingImages controls local copies and cleans temporary uploads on success and failure', async t => {
  const { dir, store, id } = await fixture(t)
  await store.addMessage(conversation, record('start', []))
  const mediaCache = new MediaCache(dir)
  let sequence = 0
  let fail = false
  const bytes = Buffer.from([255, 216, 255, 0])
  const url = 'https://example.org/photo.jpeg?size=large'
  const context = {
    dataDirectory: dir, applicationDirectory: dir, process: { env: {} }, saveOutgoingImages: true,
    store, mediaCache, handleMediaRequest: async () => false, publish() {}, connectionState: 'connected',
    openMediaSource: async (source: URL) => {
      assert.equal(source.href, url)
      return Object.assign(Readable.from([bytes]), { statusCode: 200, headers: {} })
    },
    bot: { async sendGroupMessage(_id: string, parts: Parameters<MessageBuilder['build']>[0]) {
      const { filePayload } = await new MessageBuilder('test').build(parts)
      assert.equal(filePayload.file_type, 1)
      const path = filePayload.local_path!
      assert.equal(extname(path), '.jpg')
      assert.equal(extname(filePayload.file_name || basename(path)), '.jpg')
      assert.deepEqual(await readFile(path), bytes)
      if (fail) throw new Error('failed upload')
      return { id: 'out-' + ++sequence }
    } },
    segment,
    readFile, mkdir, open, unlink, extname, join, randomUUID, Buffer, URL, AbortSignal,
  }
  const functions = section('async function loadServerConfig(', 'const { host, port, imageDelivery')
    + section('interface SendMessageInput', 'async function recallMessage(')
    + section('function sendJson(', 'async function handleQrLogin(')
    + section('async function handleApi(', 'const mimeTypes')
  const api = runInNewContext(stripTypeScriptTypes(functions) + '\n({ handleApi, loadServerConfig, safeUploadName })', context)
  const res = { writeHead(status: number) { assert.equal(status, 201) }, end() {} }
  const upload = async (filename = 'image.jpg') => {
    const req = Object.assign(Readable.from([bytes]), {
      method: 'POST', headers: { 'content-type': 'image/jpeg' },
    })
    const endpoint = new URL('http://localhost/api/conversations/group%3Aroom/messages?type=text&content=test')
    endpoint.searchParams.set('filename', filename)
    await api.handleApi(req, res, endpoint)
    return (await store.getMessage(conversation.id, 'out-' + sequence))?.parts?.[1]
  }
  assert.equal((await api.loadServerConfig()).saveOutgoingImages, true)
  await writeFile(join(dir, 'server.config.json'), JSON.stringify({ saveOutgoingImages: false }))
  context.saveOutgoingImages = (await api.loadServerConfig()).saveOutgoingImages
  assert.deepEqual(await upload(), { type: 'image', name: 'image.jpg', localCopyDisabled: true })
  assert.deepEqual(await readdir(join(dir, 'tmp')), [])
  await assert.rejects(readdir(join(dir, 'bots', id, 'media')), { code: 'ENOENT' })
  fail = true
  await assert.rejects(upload(), /failed upload/)
  assert.deepEqual(await readdir(join(dir, 'tmp')), [])
  fail = false
  context.saveOutgoingImages = true
  const sent = await upload()
  assert.ok(sent?.type === 'image' && sent.localUrl?.startsWith('/media/' + id + '/'))
  const jpeg = await upload('照片.JPEG')
  assert.ok(jpeg?.type === 'image' && jpeg.name === '照片.jpg' && jpeg.localUrl === sent.localUrl)
  assert.equal(api.safeUploadName('file', '照片.jpeg'), '照片.jpeg')
  const sendUrl = async () => {
    const req = Object.assign(Readable.from([JSON.stringify({ type: 'image', content: url })]), {
      method: 'POST', headers: { 'content-type': 'application/json' },
    })
    await api.handleApi(req, res, new URL('http://localhost/api/conversations/group%3Aroom/messages'))
    return (await store.getMessage(conversation.id, 'out-' + sequence))?.parts?.[0]
  }
  assert.deepEqual(await sendUrl(), { type: 'image', name: 'photo.jpg', url })
  assert.deepEqual(await readdir(join(dir, 'tmp')), [])
  fail = true
  await assert.rejects(sendUrl(), /failed upload/)
  assert.deepEqual(await readdir(join(dir, 'tmp')), [])
})

test('nested attachments count placeholders, only siblings in the same message can supply a forwarded file link', async t => {
  const { store, id } = await fixture(t)
  const part = normalizeForwardData({ title: 'Mixed', nodes: [{
    sender_name: 'A', attachments: [{ type: 'image' }, { type: 'video', url: url('video') }],
    children: [{ sender_name: 'B', attachments: [{ type: 'image', url: url('target') }] }],
  }, { sender_name: 'C', attachments: [{ type: 'image', url: url('other') }] }] })!
  await store.addMessage(conversation, record('multi', [image(), part, image(url('different', 2))]))
  await store.addMessage(conversation, record('single', [image(url('single'))]))
  const lookup = (index: number) => store.getImageAlternatives(conversation.id, 'multi', index, id)
  assert.deepEqual(await lookup(0), [])
  assert.deepEqual(await lookup(1), [])
  assert.deepEqual(await lookup(2), [
    { source: 'file', sourceMessageId: 'multi', url: url('other') },
    { source: 'content', sourceMessageId: 'multi', url: url('different', 2) },
  ])
  assert.equal((await lookup(3))?.[0].url, url('target'))
  assert.equal((await lookup(4))?.[0].url, url('single'))
  assert.equal(await lookup(5), undefined)
  assert.deepEqual(await store.getImageAlternatives(conversation.id, 'single', 0, id),
    [{ source: 'content', sourceMessageId: 'multi', url: url('different', 2) }])
})

test('rejects other accounts, conversations, specs, sizes, appids, malformed URLs and inline images', async t => {
  const { store, id } = await fixture(t)
  const original = record('old', [image(url('old'))])
  await store.addMessage(conversation, original)
  await store.addMessage(conversation, record('ineligible', [
    image(url('other', 2, 1406)), image(url('other', 2, 1407, 1)), image(url('other', 2, 1407, 0, 43)),
    image(url('other') + '&rkey=duplicate'), image(url('other').replace('multimedia.nt.qq.com.cn', 'example.org')),
    { type: 'image', url: url('spoof'), imageOrigin: 'inline' },
    { type: 'image', url: 'not-a-url', imageInfo: parseImageUrl(url('forged')) },
  ]))
  await store.addMessage(conversation, { ...record('bot', [image(url('sent'))]), direction: 'outgoing', status: 'sent' })
  const other = { ...conversation, id: 'group:other', targetId: 'other' }
  await store.addMessage(other, { ...record('other', [image(url('other'))]), conversationId: other.id })
  const lookup = () => store.getImageAlternatives(conversation.id, 'old', 0, id)
  assert.deepEqual(await lookup(), [])
  const second = await store.saveAccount({ appid: 'second', secret: 'fixture', name: 'test' })
  await store.addMessage(conversation, original)
  await store.addMessage(conversation, record('same', [image(url('secret'))]))
  await assert.rejects(lookup(), /账号已切换/)
  assert.equal((await store.getImageAlternatives(conversation.id, 'old', 0, second.id))?.[0].url, url('secret'))
  await store.selectAccount(id)
  assert.deepEqual(await lookup(), [])
})

test('image endpoint only accepts a current account and stored message positions, never caches the response', async t => {
  const { store, id } = await fixture(t)
  await store.addMessage(conversation, record('id/1', [image(url('first'))]))
  await store.addMessage(conversation, record('id/2', [image(url('second'))]))
  const functions = section('function sendJson(', 'async function readJson(') + section('async function handleApi(', 'const mimeTypes')
  const imageService = new ImageService()
  const handler = runInNewContext(stripTypeScriptTypes(functions) + '\nhandleApi', {
    store, botAccountId: id, bot: { imageService }, handleMediaRequest: async () => false,
  })
  const server = createServer((req, res) => handler(req, res, new URL(req.url!, 'http://localhost'))
    .catch((error: Error) => res.destroy(error)))
  await new Promise<void>(ok => server.listen(0, '127.0.0.1', ok))
  t.after(() => { server.close() })
  const endpoint = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/conversations/group%3Aroom/messages/id%2F1/images`
  const get = (query: string, index = 0) => fetch(`${endpoint}/${index}/alternatives?${query}`)
  const ok = await get('accountId=' + id)
  assert.equal(ok.status, 200)
  assert.equal(ok.headers.get('cache-control'), 'no-store')
  assert.deepEqual(await ok.json(), { alternatives: [{ source: 'file', sourceMessageId: 'id/2', url: url('second') }] })
  imageService.observe(url('second'), conversation.id, 'id/2')
  assert.deepEqual(await (await get('accountId=' + id)).json(), {
    alternatives: [{ source: 'live', sourceMessageId: 'id/2', url: url('second') }],
  })
  assert.equal((await get('')).status, 400)
  assert.equal((await get('accountId=' + id + '&url=arbitrary')).status, 400)
  assert.equal((await get('accountId=stale')).status, 409)
  assert.equal((await get('accountId=' + id, 1)).status, 404)
  await store.updateMessage(conversation.id, 'id/1', { status: 'recalled' })
  assert.equal((await get('accountId=' + id)).status, 404)
})
