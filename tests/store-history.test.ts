import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { test, type TestContext } from 'node:test'
import { JsonStore } from '../src/store.ts'
import type { Conversation, StoredMessage } from '../src/types.ts'

const midnight = Date.parse('2026-12-12T00:00:00+08:00')
const conversation: Conversation = {
  id: 'group:archive', type: 'group', targetId: 'archive', title: 'Archive',
  subtitle: 'Group', lastMessage: '', unread: 0, updatedAt: midnight,
}

function message(id: string, timestamp: number): StoredMessage {
  return { id, conversationId: conversation.id, direction: 'incoming', senderId: 'sender',
    senderName: 'Sender', content: id, timestamp, status: 'received' }
}

async function temporaryStore(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'web-qq-store-history-'))
  t.after(() => {
    assert.equal(dirname(resolve(root)), resolve(tmpdir()))
    assert.ok(basename(root).startsWith('web-qq-store-history-'))
    return rm(root, { recursive: true, force: true })
  })
  return new JsonStore(root)
}

async function fixture(t: TestContext) {
  const store = await temporaryStore(t)
  const root = store.dataDirectory
  await store.initialize()
  const account = await store.saveAccount({ appid: 'history', secret: 'test', name: 'History' })
  const bot = join(root, 'bots', account.id)
  const source = join(bot, 'messages', 'groups', 'id_archive')
  await mkdir(source, { recursive: true })
  await writeFile(join(bot, 'conversations.json'), JSON.stringify([conversation]))
  return { store, account, root, bot, source }
}

test('startup removes the retired setting from all accounts without changing selection or credentials', async (t) => {
  const store = await temporaryStore(t)
  const first = { id: 'first', appid: 'a', secret: 'secret-a', name: 'First' }
  const second = { id: 'second', appid: 'b', secret: 'secret-b', name: 'Second' }
  await writeFile(store.accountsPath, JSON.stringify({
    selectedAccountId: second.id,
    accounts: [{ ...first, sandbox: false }, { ...second, sandbox: true }],
  }))

  await store.initialize()
  assert.deepEqual(store.getActiveAccount(), second)
  assert.deepEqual(await store.getConfig(), { appid: 'b', secret: 'secret-b' })
  assert.deepEqual(store.listAccounts(), [
    { id: 'first', appid: 'a', name: 'First', secretConfigured: true, selected: false },
    { id: 'second', appid: 'b', name: 'Second', secretConfigured: true, selected: true },
  ])
  assert.deepEqual(JSON.parse(await readFile(store.accountsPath, 'utf8')), {
    selectedAccountId: second.id, accounts: [first, second],
  })
})

test('bot avatar persists per account and is cleared when its AppID changes', async (t) => {
  const store = await temporaryStore(t)
  await store.initialize()
  const first = await store.saveAccount({ appid: 'a', secret: 'secret-a', name: 'First' })
  const avatarUrl = 'https://example.org/first.png'
  assert.equal(await store.updateBotAvatar(first.id, first.appid, avatarUrl), true)
  assert.equal(await store.updateBotAvatar(first.id, first.appid, avatarUrl), false)
  const reopened = new JsonStore(store.dataDirectory)
  await reopened.initialize()
  assert.deepEqual(reopened.getActiveAccount(), { ...first, avatarUrl })
  await reopened.saveAccount({ appid: 'b', secret: 'secret-b', name: 'Second' })
  assert.equal(await reopened.updateBotAvatar(first.id, first.appid, 'https://example.org/late.png'), false)
  assert.equal(reopened.getActiveAccount()?.avatarUrl, undefined)
  assert.deepEqual(await reopened.selectAccount(first.id), { ...first, avatarUrl })
  await reopened.saveAccount({ ...first, appid: 'c' }, first.id)
  assert.equal(await reopened.updateBotAvatar(first.id, first.appid, avatarUrl), false)
  assert.equal(reopened.getActiveAccount()?.avatarUrl, undefined)
})

test('legacy import and account edits persist only supported settings', async (t) => {
  const store = await temporaryStore(t)
  const oldConfig = { appid: 'legacy', secret: 'test-only', sandbox: true }
  await writeFile(store.legacyConfigPath, JSON.stringify(oldConfig))
  await store.initialize()
  const id = store.getActiveAccount()!.id
  const account = { id, appid: 'legacy', secret: 'test-only', name: 'Bot legacy' }
  assert.deepEqual(store.getActiveAccount(), account)
  await store.saveAccount({ ...oldConfig, name: 'Updated' }, id)
  assert.deepEqual(JSON.parse(await readFile(store.accountsPath, 'utf8')), {
    selectedAccountId: id, accounts: [{ ...account, name: 'Updated' }],
  })
})

test('startup skips conversation and history files, and the latest page stops at the required date', async (t) => {
  const warn = t.mock.method(console, 'warn', () => {})
  const { root, bot, source } = await fixture(t)
  const summary = join(bot, 'conversations.json')
  const older = join(source, '2026-12-11.jsonl')
  await writeFile(summary, 'malformed summary')
  await writeFile(older, 'malformed history')
  const reloaded = new JsonStore(root)
  await reloaded.initialize()
  await assert.rejects(reloaded.listConversations(), SyntaxError)
  await writeFile(summary, JSON.stringify([conversation]))

  const latest = [message('latest', midnight + 2), message('earliest', midnight), message('middle', midnight + 1)]
  await writeFile(join(source, '2026-12-12.jsonl'), latest.map((item) => JSON.stringify(item)).join('\n'))
  const page = await reloaded.listMessagesPage(conversation.id, 2)
  assert.deepEqual(page.messages.map((item) => item.id), ['middle', 'latest'])
  assert.equal(page.nextCursor, 'middle')
  assert.equal(warn.mock.callCount(), 0)
  const partial = await reloaded.listMessagesPage(conversation.id, 2, page.nextCursor!)
  assert.deepEqual(partial.messages.map((item) => item.id), ['earliest'])
  assert.equal(partial.hasMore, false)
  assert.match(String(warn.mock.calls[0].arguments[0]), /2026-12-11\.jsonl:1$/)
  await writeFile(older, JSON.stringify(message('yesterday', midnight - 1)))
  const next = await reloaded.listMessagesPage(conversation.id, 2, page.nextCursor!)
  assert.deepEqual(next.messages.map((item) => item.id), ['yesterday', 'earliest'])
  assert.equal(next.hasMore, false)
})

test('history skips damaged rows without losing their bytes on recall, batch updates or append', async (t) => {
  const warn = t.mock.method(console, 'warn', () => {})
  const { store, source } = await fixture(t)
  const path = join(source, '2026-12-12.jsonl')
  const original = { ...message('first', midnight), msgIdx: 'one', content: '一'.repeat(50000) }
  const reply = { ...message('second', midnight + 1), refMsgIdx: 'one' }
  const damaged = Buffer.concat([
    Buffer.from('\r\n'.repeat(1368) + '{"content":"private text"\r\nnull\n{}\n'),
    Buffer.from([0xc3, 0x28, 0x0a]),
  ])
  const raw = Buffer.concat([
    Buffer.from(JSON.stringify(original) + '\r\n'), damaged,
    Buffer.from(JSON.stringify(reply) + '\n{"truncated":'),
  ])
  await writeFile(path, raw)

  const page = await store.listMessagesPage(conversation.id, 1)
  assert.equal(page.messages[0].reference?.id, original.id)
  assert.equal(page.nextCursor, reply.id)
  assert.equal((await store.getMessageReference(conversation.id, reply.id))?.id, original.id)
  assert.equal((await store.listMessagesPage(conversation.id, 1, reply.id)).messages[0].content, original.content)
  assert.deepEqual(await readFile(path), raw)
  assert.equal(warn.mock.callCount(), 5)
  assert.match(String(warn.mock.calls[0].arguments[0]), /2026-12-12\.jsonl:1370$/)
  assert.doesNotMatch(JSON.stringify(warn.mock.calls.map((call) => call.arguments)), /private text|truncated/)

  await store.updateMessage(conversation.id, original.id, { status: 'recalled' })
  await store.updateMessages(conversation.id, [{ messageId: reply.id, patch: { content: 'updated' } }])
  await store.addMessage(conversation, message('third', midnight + 2))
  const result = await readFile(path)
  assert.ok(result.includes(damaged))
  assert.ok(result.includes('\n{"truncated":\n'))
  assert.deepEqual((await store.listMessages(conversation.id)).map((row) => [row.id, row.status]), [
    ['first', 'recalled'], ['second', 'received'], ['third', 'received'],
  ])
  assert.equal((await store.getMessage(conversation.id, reply.id))?.content, 'updated')
})

test('append and recall preserve every message across day boundaries and concurrent writes', async (t) => {
  const { store, source } = await fixture(t)
  const old = message('old', midnight - 2)
  const olderPath = join(source, '2026-12-11.jsonl')
  await writeFile(olderPath, JSON.stringify(old))
  const later = message('later', midnight + 1)
  const sameDay = message('same-day', midnight - 1)
  const newest = message('newest', midnight + 2)
  await Promise.all([
    store.addMessage(conversation, later),
    store.addMessage(conversation, sameDay),
    store.updateMessage(conversation.id, old.id, { status: 'recalled' }),
    store.addMessage(conversation, newest),
  ])
  const rows = (await store.listMessagesPage(conversation.id)).messages
  assert.deepEqual(rows.map((item) => [item.id, item.status]), [
    ['old', 'recalled'], ['same-day', 'received'], ['later', 'received'], ['newest', 'received'],
  ])
  assert.equal((await store.getConversation(conversation.id))?.unread, 3)
  assert.equal((await readFile(olderPath, 'utf8')).trim().split('\n').length, 2)
})

test('99 inbound IDs are retained for deduplication and the archive remains authoritative', async (t) => {
  const { store, account, root, source } = await fixture(t)
  const messages = Array.from({ length: 100 }, (_, index) => message('incoming-' + index, midnight + index))
  for (const entry of messages) await store.addMessage(conversation, entry)
  const [evicted, oldestCached] = messages
  assert.equal(await store.addMessage(conversation, evicted), undefined)
  assert.equal((await store.getConversation(conversation.id))?.unread, 100)
  assert.equal((await store.listMessagesPage(conversation.id)).messages.length, 100)

  const probe = join(source, '2026-12-12.jsonl')
  // 模拟磁盘历史已移走，只有最近的 99 条仍能通过内存去重。
  await writeFile(probe, '')
  assert.equal(await store.addMessage(conversation, oldestCached), undefined)
  assert.equal(await store.getMessage(conversation.id, oldestCached.id), undefined)
  assert.ok(await store.addMessage(conversation, evicted))

  const reloaded = new JsonStore(root)
  await reloaded.initialize()
  assert.ok(await reloaded.addMessage(conversation, oldestCached))
  await writeFile(probe, '')
  assert.equal(await store.addMessage(conversation, evicted), undefined)
  const other = await store.saveAccount({ appid: 'other', secret: 'test', name: 'Other' })
  await store.selectAccount(account.id)
  assert.ok(await store.addMessage(conversation, evicted))
  const switched = store.selectAccount(other.id)
  const stale = store.addMessage(conversation, message('stale', midnight), account.id)
  await assert.rejects(stale, /Bot 账号已切换/)
  await switched
  assert.equal(await store.getMessage(conversation.id, 'stale'), undefined)
  assert.ok(await store.addMessage(conversation, oldestCached))
})
