import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { stripTypeScriptTypes } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { runInNewContext } from 'node:vm'
import { MessageEvent, RawMessageType } from 'qq-official-bot'
import { enrichPageImages } from '../src/image-alternatives.ts'
import { JsonStore } from '../src/store.ts'
import type { Conversation, StoredMessage } from '../src/types.ts'

const source = await readFile(new URL('../src/server.ts', import.meta.url), 'utf8')
const section = (from: string, to: string) => source.slice(source.indexOf(from), source.indexOf(to, source.indexOf(from)))
const incoming = stripTypeScriptTypes(
  section('function shortId(', 'function forwardPart(')
  + section('function messageSceneIndexes(', 'async function getGroupProfile(')
  + section('async function normalizeIncoming(', 'async function connectBot('),
)

test('SDK nudges reach group and C2C history, previews and live events as plain notices', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'web-qq-nudge-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const store = new JsonStore(directory)
  await store.initialize()
  const account = await store.saveAccount({ appid: 'test', secret: 'test', name: 'Test Bot' })
  const events: Array<{ conversation: Conversation; message: StoredMessage }> = []
  const handle = runInNewContext(incoming + '\nhandleIncoming', {
    store, bot: {}, botAppid: 'test', botAccountId: account.id, enrichPageImages, RawMessageType,
    getGroupDetails: async () => ({ botState: { memberOpenid: 'self' } }),
    publish: (_name: string, payload: typeof events[number]) => events.push(payload),
  })
  const receive = (id: string, fields: Record<string, unknown>, group = true) => {
    const event = MessageEvent.parse.call({ removeAt() {}, logger: { info() {} } },
      group ? 'message.group' : 'message.private.friend', {
        id, message_type: 104, timestamp: '2026-12-25T12:00:00+08:00',
        group_id: group ? 'g' : undefined, author: { id: 'u', username: '小林' }, ...fields,
      })
    return handle(event, account.id)
  }
  const fields = {
    content: '占位文本', msg_idx: 'idx',
    nudge: { from: { username: '小林', member_nickname: '林同学' }, to: { is_you: true, username: 'Bot' } },
  }
  await receive('first', fields)
  assert.equal(events.length, 1)
  assert.equal(events[0].conversation.lastMessage, '林同学 戳了戳 你')
  assert.equal(events[0].conversation.unread, 1)
  assert.equal(events[0].message.msgIdx, 'idx')
  const saved = await store.getMessage('group:g', 'first')
  assert.equal(saved?.rawMessageType, RawMessageType.Nudge)
  assert.deepEqual(saved?.parts, [{ type: 'nudge', from: '林同学', action: '戳了戳', to: '你' }])
  assert.equal(saved?.content, events[0].message.content)

  await receive('other', { nudge: { action: '拍了拍', to: { bot: true, member_nickname: '另一台机器人' } } })
  assert.equal(events[1].message.content, '小林 拍了拍 另一台机器人')
  await receive('self', { nudge: { to: { member_openid: 'self' } } })
  assert.equal(events[2].message.content, '小林 戳了戳 你')
  await receive('friend', {
    message_type: '104', author: { user_openid: 'friend' },
    nudge: { from: { username: '晴天', member_nickname: '群名片' }, to: { bot: true } },
  }, false)
  assert.equal(events[3].conversation.id, 'private:friend')
  assert.equal(events[3].conversation.lastMessage, '晴天 戳了戳 你')
  await receive('missing', {}, false)
  assert.equal(events[4].message.content, '小林 戳了戳 你')
  await receive('text', { ...fields, message_type: 0, content: '普通消息', messagescene: { ext: ['msgidx=compact', 'refmsgidx=old'] } })
  assert.equal(events[5].message.content, '普通消息')
  assert.equal(events[5].message.rawMessageType, 0)
  assert.equal(events[5].message.msgIdx, 'compact')
  assert.equal(events[5].message.refMsgIdx, 'old')
  assert.equal(events[5].message.parts?.[0].type, 'text')
  await receive('sparse', { author: undefined, nudge: { to: { bot: true } } })
  assert.equal(events[6].message.content, '有人 戳了戳 某人')
  assert.equal(events[6].message.senderOpenid, undefined)
  await receive('card', {
    author: { id: 'member', member_nickname: '群名片' },
    nudge: { from: { username: '昵称' }, to: { is_you: false, username: '小北' } },
  })
  assert.equal(events[7].message.content, '群名片 戳了戳 小北')

  await receive('first', fields)
  assert.equal(events[8].message.id, 'first')
  assert.equal(events[8].conversation.unread, events[7].conversation.unread + 1)
  await receive('reply', { message_type: 0, content: '回复', messagescene: { ext: ['refmsgidx=idx'] } })
  assert.equal(events[9].message.refMsgIdx, 'idx')
  assert.equal(events[9].message.reference, undefined)
  assert.equal((await store.getMessageReference('group:g', 'reply'))?.id, 'first')
})
