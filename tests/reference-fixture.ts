import { mkdtemp, mkdir, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { JsonStore } from '../src/store.ts'
import type { Conversation, StoredMessage } from '../src/types.ts'
import { parseReferenceMessage } from 'qq-official-bot'

export async function createReferenceFixture() {
  const directory = await mkdtemp(join(tmpdir(), 'web-qq-reference-'))
  const store = new JsonStore(directory)
  await store.initialize()
  const account = await store.saveAccount({ appid: 'test', secret: 'test-only', name: 'Test Bot' })
  const timestamp = Date.UTC(2026, 9, 10, 8)
  const conversation: Conversation = {
    id: 'group:fixture',
    type: 'group',
    targetId: 'fixture',
    title: 'Reference test',
    subtitle: 'Group',
    unread: 0,
    updatedAt: timestamp,
    lastMessage: 'Reference',
  }
  const otherConversation = { ...conversation, id: 'group:other', targetId: 'other', title: 'Other conversation' }
  const messages: StoredMessage[] = Array.from({ length: 450 }, (_, index) => ({
    id: `message-${String(index).padStart(3, '0')}`,
    msgIdx: `index-${index}`,
    conversationId: conversation.id,
    direction: index % 2 ? 'outgoing' : 'incoming',
    senderId: 'sender',
    senderName: 'Test sender',
    content: `Message ${index}`,
    timestamp: timestamp + index * 1000,
    status: 'received',
  }))
  messages[440].refMsgIdx = 'index-30'
  messages[441].parts = [{ type: 'reply', messageId: 'index-31' }, { type: 'text', text: 'Indexed reply' }]
  messages[442].parts = [{ type: 'reply', messageId: 'message-032' }, { type: 'text', text: 'Legacy reply' }]
  messages[443].refMsgIdx = 'missing'
  messages[444].refMsgIdx = 'index-40'
  messages[40].status = 'recalled'
  messages[445].refMsgIdx = 'index-430'
  messages[446].refMsgIdx = 'other-only'
  messages[447].refMsgIdx = 'index-447'
  messages[448].refMsgIdx = 'missing'
  messages[448].parts = [{ type: 'reply', messageId: 'message-032' }]
  // 群消息依次引用前一条。第二条能精确定位，第三条只带临时索引和嵌套快照。
  for (const index of [410, 411, 412]) {
    const content = '消息' + (index - 409)
    Object.assign(messages[index], { direction: 'incoming', senderName: '小林同学', content, parts: [{ type: 'text', text: content }] })
  }
  messages[410].msgIdx = 'REFIDX_first'
  messages[411].refMsgIdx = 'REFIDX_first'
  messages[411].msgIdx = 'REFIDX_second'
  messages[411].quotedMessage = parseReferenceMessage({
    message_type: 103,
    msg_elements: [{ content: '消息1', message_type: 103, msg_idx: 'REFIDX_first' }],
    parallel_message: { msg_nodes: [{ content: '消息1', message_type: 0 }] },
  })
  messages[412].refMsgIdx = 'TMP_nested'
  messages[412].quotedMessage = parseReferenceMessage({
    message_type: 103,
    msg_elements: [{
      content: '=== 消息 1 ===\n[消息内容]  消息2\n[消息类型] 引用消息\n[关联消息]\n--- 第1条 ---\n    [消息内容] 消息1\n    [消息类型] 引用消息\n',
    }],
    parallel_message: { msg_nodes: [{ content: '消息2', message_type: 0 }] },
  })
  messages[413].quotedMessage = parseReferenceMessage({
    message_type: 103,
    parallel_message: { msg_nodes: [{ content: '长文本'.repeat(200) + '\n第二行', message_type: 0 }] },
  })
  const imageUrl = '/test-markdown-image.svg'
  messages[414].content = '[图片]'
  messages[414].parts = [{ type: 'image', url: imageUrl }]
  messages[415].refMsgIdx = 'index-414'
  messages[416].content = '111'
  messages[416].quotedMessage = parseReferenceMessage({
    message_type: 103, msg_elements: [{ content: '', attachments: [{ content_type: 'image/jpeg', url: 'https://qqbot.ugcimg.cn/fixture.jpg' }] }],
  })
  messages[418].content = '333'
  messages[418].quotedMessage = parseReferenceMessage({
    message_type: 103, msg_elements: [{ content: [
      '=== 消息 1 ===', '[消息内容]  111', '[消息类型] 引用消息', '[关联消息]', '--- 第1条 ---',
      '    [消息类型] 引用消息', '    [附件1] 类型:图片 文件名:photo.jpg 尺寸:640x360 URL:' + imageUrl,
    ].join('\n') }],
    parallel_message: { msg_nodes: [{ content: '111' }] },
  })
  messages[437].content = '4'
  messages[437].refMsgIdx = 'TMP-deep'
  messages[437].quotedMessage = parseReferenceMessage({
    message_type: 103,
    msg_elements: [{
      content: '=== 消息 1 ===\n[消息内容]  3\n[消息类型] 引用消息\n[关联消息]\n--- 第1条 ---\n    [消息内容]  2\n    [消息类型] 引用消息\n    [关联消息]\n    --- 第1条 ---\n        [消息内容] 1\n        [消息类型] 引用消息\n',
    }],
    parallel_message: { msg_nodes: [{ content: '3', message_type: 0 }] },
  })
  messages[438].content = '2'
  messages[438].refMsgIdx = 'different-index'
  messages[438].quotedMessage = parseReferenceMessage({
    message_type: 103, msg_elements: [{ content: '1', message_type: 103, msg_idx: 'different-index' }],
  })
  messages[439].content = '5'
  messages[439].refMsgIdx = 'index-437'
  messages[434].content = '<script>unsafe()</script>'
  messages[434].quotedMessage = parseReferenceMessage({
    message_type: 103, msg_elements: [{ content: '<img src=x onerror="unsafe()">', message_type: 103 }],
  })
  const otherMessages: StoredMessage[] = [
    { ...messages[30], id: 'foreign-original', conversationId: otherConversation.id },
    { ...messages[30], id: 'foreign-only', msgIdx: 'other-only', conversationId: otherConversation.id },
  ]
  const botDirectory = join(directory, 'bots', account.id)
  await mkdir(botDirectory, { recursive: true })
  await writeFile(join(botDirectory, 'conversations.json'), JSON.stringify([conversation, otherConversation]))
  for (const [target, entries] of [['fixture', messages], ['other', otherMessages]] as const) {
    const path = join(botDirectory, 'messages', 'groups', `id_${target}`)
    await mkdir(path, { recursive: true })
    await writeFile(join(path, '2026-10-10.jsonl'), entries.map((message) => JSON.stringify(message)).join('\n'))
  }
  await store.initialize()
  return { directory, store, conversation, otherConversation, messages }
}
