import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { mkdir, open, readFile, unlink } from 'node:fs/promises'
import { extname, join, normalize } from 'node:path'
import { fileURLToPath } from 'node:url'
import { randomUUID } from 'node:crypto'
import { Bot, type Message, RawMessageType, ReceiverMode, segment } from 'qq-official-bot'
import { MediaCache } from './media-cache.ts'
import { enrichPageImages } from './image-alternatives.ts'
import { handleMediaRequest, openMediaSource } from './media-download.ts'
import { imageMetadata, messageElementUrl, normalizeMediaPart } from './message-media.ts'
import { QrLoginError, waitForQrLogin } from './qr-login.ts'
import { checkForUpdates, performUpdate, type UpdateProgress, type UpdateResult } from './update.ts'
import { restart, restartConnected, supervise } from './supervisor.ts'
import {
  cacheForwardImages,
  hasUncachedForwardImages,
  normalizeForwardData,
  parseForwardText,
} from './forward-message.ts'
import { JsonStore } from './store.ts'
import type { Conversation, ConversationType, ForwardMessagePart, GroupBotState, IncomingMessageLike, MessagePage, MessagePart, SenderRole, StoredMessage } from './types.ts'

type ConnectionState = 'disconnected' | 'connecting' | 'connected' | 'error'

if (!process.send || process.env.WEB_QQ_SUPERVISED !== '1') {
  process.exit(await supervise(new URL(import.meta.url), process.argv.slice(2)))
}

const instanceId = randomUUID()
const applicationDirectory = fileURLToPath(new URL('..', import.meta.url))
const publicDirectory = join(applicationDirectory, 'public')
const dataDirectory = join(applicationDirectory, 'data')
const store = new JsonStore(dataDirectory)
const mediaCache = new MediaCache(dataDirectory)
const sseClients = new Set<ServerResponse>()

interface ServerConfig {
  host: string
  port: number
  imageDelivery: 'direct' | 'cache'
  saveOutgoingImages: boolean
}

async function loadServerConfig(): Promise<ServerConfig> {
  let fileConfig: Record<string, unknown> = {}
  try {
    const parsed: unknown = JSON.parse(await readFile(join(applicationDirectory, 'server.config.json'), 'utf8'))
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('配置内容必须是 JSON 对象')
    fileConfig = parsed as Record<string, unknown>
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      throw new Error(`读取 server.config.json 失败：${error instanceof Error ? error.message : String(error)}`)
    }
  }

  const host = process.env.WEB_QQ_HOST?.trim() || String(fileConfig.host ?? '127.0.0.1').trim()
  const port = Number(process.env.WEB_QQ_PORT?.trim() || fileConfig.port || 3210)
  if (!host) throw new Error('WEB_QQ_HOST 或 server.config.json 中的 host 不能为空')
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('WEB_QQ_PORT 或 server.config.json 中的 port 必须是 1 到 65535 之间的整数')
  }
  const imageDelivery = process.env.WEB_QQ_IMAGE_DELIVERY?.trim() || (fileConfig.imageDelivery ?? 'direct')
  if (imageDelivery !== 'direct' && imageDelivery !== 'cache') {
    throw new Error('WEB_QQ_IMAGE_DELIVERY 或 server.config.json 中的 imageDelivery 必须是 direct 或 cache')
  }
  const { saveOutgoingImages = true } = fileConfig
  if (typeof saveOutgoingImages !== 'boolean') throw new Error('server.config.json 中的 saveOutgoingImages 必须是布尔值')
  return { host, port, imageDelivery, saveOutgoingImages }
}

const { host, port, imageDelivery, saveOutgoingImages } = await loadServerConfig()

let bot: Bot | null = null
let botAppid = ''
let botAccountId = ''
let connectionState: ConnectionState = 'disconnected'
let connectionError = ''
let connectionOperation = 0
let pendingQrLogin: AbortController | null = null
let shuttingDown = false
let shutdownPromise: Promise<void> | null = null
let updatePromise: Promise<UpdateResult> | null = null
let updateState: {
  state: 'idle' | 'running' | 'completed' | 'failed'
  phase: UpdateProgress['phase'] | null
  message: string
  startedAt: number | null
  finishedAt: number | null
} = {
  state: 'idle',
  phase: null,
  message: '',
  startedAt: null,
  finishedAt: null,
}
const botStops = new WeakMap<Bot, Promise<void>>()
const pendingBotStops = new Set<Promise<void>>()
const failedBotStops = new Set<Bot>()
const pendingMessages = new Set<Promise<void>>()
const groupProfileRequests = new Map<string, Promise<Partial<Conversation>>>()
const groupBotStateRequests = new Map<string, Promise<GroupBotState>>()
const forwardCacheRequests = new Map<string, Promise<void>>()
const userProfileRequests = new Map<string, Promise<Conversation>>()
const memberRemovalRequests = new Set<string>()
const userProfileCallTimes = new WeakMap<Bot, number>()
const memberRemovalCallTimes = new WeakMap<Bot, number>()

await store.initialize()

function statusPayload() {
  const account = store.getActiveAccount()
  return {
    state: connectionState,
    error: connectionError,
    selfId: bot?.self_id ?? null,
    account: account ? { id: account.id, appid: account.appid, name: account.name, avatarUrl: account.avatarUrl } : null,
  }
}

function publish(event: string, data: unknown): void {
  const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`
  for (const client of sseClients) client.write(payload)
}

function publishUpdateState(): void {
  publish('update', updateState)
}

function setConnectionState(state: ConnectionState, error = ''): void {
  connectionState = state
  const secret = store.getActiveAccount()?.secret
  connectionError = secret ? error.replaceAll(secret, '***') : error
  publish('status', statusPayload())
}

function shortId(value: string): string {
  if (value.length <= 12) return value
  return `${value.slice(0, 6)}…${value.slice(-4)}`
}

function openidAvatarUrl(openid: string): string | undefined {
  if (!botAppid || !openid) return undefined
  return `https://thirdqq.qlogo.cn/qqapp/${encodeURIComponent(botAppid)}/${encodeURIComponent(openid)}/100`
}

function senderRoles(event: IncomingMessageLike): SenderRole[] {
  const values = new Set<string>(
    (event.sender?.permissions ?? []).map((permission) => String(permission).toLowerCase()),
  )
  const explicitRole = event.sender?.member_role ?? event.member_role ?? event.author?.member_role
  if (explicitRole) values.add(explicitRole)

  const roles: SenderRole[] = []
  // SDK 的 User.Permission 枚举中 owner=4、admin=2；同时兼容官方字符串角色。
  if (values.has('owner') || values.has('4')) roles.push('owner')
  if (values.has('admin') || values.has('2') || values.has('channeladmin') || values.has('5')) roles.push('admin')
  return roles
}

async function normalizeMessagePart(
  element: NonNullable<IncomingMessageLike['message']>[number],
  accountId: string,
): Promise<MessagePart | undefined> {
  if (!element?.type) return undefined
  const type = String(element.type ?? '').toLowerCase()
  const data = element.data && typeof element.data === 'object' ? element.data : {}
  switch (type) {
    case 'text': {
      const text = String(data.text ?? '')
      return text ? { type: 'text', text } : undefined
    }
    case 'image': {
      const url = messageElementUrl(data)
      const metadata = imageMetadata(data)
      // SDK 标记正文图片。普通附件即使没有 QQNT 元数据，也保留其附件来源。
      const inline = data.imageSource === 'inline' || data.imageinfo != null
        || (data.imageInfo != null && !metadata.imageInfo)
      const localUrl = !inline && imageDelivery === 'cache' && url ? await mediaCache.cacheImage(accountId, url) : undefined
      const name = typeof data.name === 'string' ? data.name : undefined
      const description = typeof data.description === 'string' && data.description.trim()
        ? data.description.trim()
        : undefined
      return {
        type: 'image',
        ...(url ? { url } : {}),
        ...metadata,
        imageOrigin: inline ? 'inline' : 'attachment',
        ...(localUrl ? { localUrl } : {}),
        ...(name ? { name } : {}),
        ...(description ? { description } : {}),
      }
    }
    case 'face': {
      const id = String(data.id ?? '')
      const text = typeof data.text === 'string' && data.text.trim() ? data.text.trim() : undefined
      if (!id && text) return { type: 'text', text }
      return { type: 'face', id, ...(text ? { text } : {}) }
    }
    case 'at': {
      const userId = String(data.user_id ?? '')
      const nameValue = data.user_name ?? data.username ?? data.name
      const name = typeof nameValue === 'string' && nameValue.trim() ? nameValue.trim() : undefined
      return { type: 'at', userId, ...(name ? { name } : {}) }
    }
    case 'reply':
      return { type: 'reply', messageId: String(data.message_id ?? data.id ?? '') }
    case 'video':
    case 'audio':
    case 'file':
      return normalizeMediaPart(type, data)
    case 'markdown': {
      const text = String(data.content ?? '')
      return text ? { type: 'markdown', text } : { type: 'unsupported', label: '[Markdown 消息]' }
    }
    case 'forward':
      {
        const forward = normalizeForwardData(data)
        if (!forward) return { type: 'unsupported', label: '[合并转发消息]' }
        return imageDelivery === 'cache' ? cacheForwardImages(forward, accountId, mediaCache) : forward
      }
    default:
      return type ? { type: 'unsupported', label: `[${type} 消息]` } : undefined
  }
}

function nudgeName(user: Message.NudgeUser | undefined, group: boolean): string | undefined {
  return (group && user?.member_nickname?.trim()) || user?.username?.trim() || undefined
}

function nudgePart(event: IncomingMessageLike, senderName: string, botMemberId?: string): MessagePart {
  const { from, to, action } = event.nudge ?? {}
  const group = event.message_type === 'group'
  const targetId = (group && to?.member_openid) || to?.id || to?.user_openid
  // 群内可能有多个机器人，不能仅凭 bot 标志判断目标是自己。
  const targetsBot = to?.is_you ?? (group
    ? Boolean(botMemberId && targetId === botMemberId)
    : to?.bot ?? !from?.is_you)
  const verb = typeof action === 'string' && action.trim()
  return {
    type: 'nudge',
    from: from?.is_you ? '你' : senderName,
    action: !verb || /^(poke|nudge|戳一戳)$/i.test(verb) ? '戳了戳' : verb,
    to: targetsBot ? '你' : nudgeName(to, group) || (targetId ? `用户 ${shortId(targetId)}` : '某人'),
  }
}

async function normalizeMessageParts(event: IncomingMessageLike, accountId: string): Promise<MessagePart[]> {
  if (!Array.isArray(event.message)) return []
  const parts = await Promise.all(event.message.map((element) => normalizeMessagePart(element, accountId)))
  return parts.filter((part): part is MessagePart => Boolean(part))
}

function messagePreview(parts: MessagePart[]): string {
  return parts.map((part) => {
    switch (part.type) {
      case 'text':
      case 'markdown': return part.text
      case 'nudge': return `${part.from} ${part.action} ${part.to}`
      case 'image': return part.description || '[图片]'
      case 'face': return part.text || `[表情${part.id ? ` ${part.id}` : ''}]`
      case 'at': return `@${part.name || (part.userId === 'all' ? '所有人' : shortId(part.userId))}`
      case 'reply': return ''
      case 'video': return part.description || '[视频]'
      case 'audio': return part.description || '[音频]'
      case 'file': return `[文件${part.name ? `：${part.name}` : ''}]`
      case 'forward': return `[${part.title}]`
      case 'unsupported': return part.label
    }
  }).join('').trim()
}

function forwardPart(message: StoredMessage): ForwardMessagePart | undefined {
  return message.parts?.find((part): part is ForwardMessagePart => part.type === 'forward')
}

function scheduleForwardImageCache(conversationId: string, accountId: string, latestMessages?: StoredMessage[]): void {
  const key = `${accountId}:${conversationId}`
  if (forwardCacheRequests.has(key)) return
  const request = (async () => {
    const updates: Array<{ messageId: string; patch: Partial<StoredMessage> }> = []
    const messages = latestMessages ?? await store.listMessages(conversationId, 200)
    for (const message of messages) {
      if (store.getActiveAccount()?.id !== accountId) return
      const forward = forwardPart(message)
      if (!forward || !hasUncachedForwardImages(forward)) continue
      const cached = await cacheForwardImages(forward, accountId, mediaCache)
      updates.push({
        messageId: message.id,
        patch: {
          parts: message.parts?.map((part) => part === forward ? cached : part) ?? [cached],
        },
      })
    }
    if (!updates.length || store.getActiveAccount()?.id !== accountId) return
    const changed = await store.updateMessages(conversationId, updates, accountId)
    if (store.getActiveAccount()?.id !== accountId) return
    for (const message of changed) publish('message-update', message)
  })().catch((error) => {
    console.warn(`[ForwardCache] 缓存会话 ${conversationId} 的合并消息图片失败：${errorMessage(error)}`)
  }).finally(() => forwardCacheRequests.delete(key))
  forwardCacheRequests.set(key, request)
}

async function prepareConversationMessages(
  conversationId: string,
  limit: number,
  before?: string,
  through?: string,
  accountId = store.getActiveAccount()?.id ?? null,
): Promise<MessagePage> {
  let page = await store.listMessagesPage(conversationId, limit, before, through, accountId)
  if (!accountId) return page
  const upgrades = page.messages.flatMap((message) => {
    // 只迁移老版本留下的纯文本记录，避免将新消息中的示例文本改写为转发。
    if (message.direction !== 'incoming' || message.rawMessageType !== undefined
      || message.parts?.some(part => part.type !== 'text')) return []
    const parsed = parseForwardText(message.content)
    return parsed ? [{ messageId: message.id, patch: { parts: [parsed] } }] : []
  })
  if (store.getActiveAccount()?.id !== accountId) throw new Error('Bot 账号已切换，请重新操作')
  if (upgrades.length) {
    await store.updateMessages(conversationId, upgrades, accountId)
    page = await store.listMessagesPage(conversationId, limit, before, through, accountId)
  }
  const missingImages = await mediaCache.missingMessageImages(accountId, page.messages, publicDirectory)
  if (missingImages.length) page.missingImages = missingImages
  if (store.getActiveAccount()?.id !== accountId) throw new Error('Bot 账号已切换，请重新操作')
  if (imageDelivery === 'cache') {
    // 缓存任务可能写回消息，不能把用于本次展示的临时凭证传给它。
    scheduleForwardImageCache(conversationId, accountId, !before && !through && limit === 200 ? structuredClone(page.messages) : undefined)
  }
  enrichPageImages(page.messages, accountId === botAccountId ? bot?.imageService : undefined)
  return page
}

function messageSceneIndexes(event: IncomingMessageLike): { msgIdx?: string; refMsgIdx?: string } {
  let msgIdx = event.msg_idx
  let refMsgIdx: string | undefined
  const scene = event.message_scene ?? event.messagescene
  const ext = Array.isArray(scene?.ext) ? scene.ext : []
  for (const value of ext) {
    if (typeof value !== 'string') continue
    if (value.startsWith('msg_idx=')) msgIdx = value.slice('msg_idx='.length)
    else if (value.startsWith('msgidx=')) msgIdx = value.slice('msgidx='.length)
    else if (value.startsWith('ref_msg_idx=')) refMsgIdx = value.slice('ref_msg_idx='.length)
    else if (value.startsWith('refmsgidx=')) refMsgIdx = value.slice('refmsgidx='.length)
  }
  return { ...(msgIdx ? { msgIdx } : {}), ...(refMsgIdx ? { refMsgIdx } : {}) }
}

async function getGroupProfile(
  groupOpenid: string,
  options: { force?: boolean } = {},
): Promise<Partial<Conversation>> {
  const existing = await store.getConversation(`group:${groupOpenid}`)
  if (!options.force && (existing?.groupMemberCount !== undefined || existing?.description || existing?.category || existing?.tags?.length)) {
    return {
      title: existing.title,
      groupMemberCount: existing.groupMemberCount,
      description: existing.description,
      category: existing.category,
      tags: existing.tags,
    }
  }

  const pending = groupProfileRequests.get(groupOpenid)
  if (pending) return pending

  const request = (async (): Promise<Partial<Conversation>> => {
    if (!bot) return {}
    try {
      const info = await bot.getGroupInfo(groupOpenid)
      return {
        title: info.group_name || undefined,
        groupMemberCount: info.group_member_num,
        description: info.group_finger_memo || undefined,
        category: info.group_class_text || undefined,
        tags: Array.isArray(info.group_tags) ? info.group_tags : [],
      }
    } catch (error) {
      console.warn(`[GroupProfile] 获取群 ${shortId(groupOpenid)} 资料失败：${errorMessage(error)}`)
      return {}
    } finally {
      groupProfileRequests.delete(groupOpenid)
    }
  })()
  groupProfileRequests.set(groupOpenid, request)
  return request
}

async function getGroupBotState(
  groupOpenid: string,
  options: { force?: boolean; tolerateFailure?: boolean } = {},
): Promise<GroupBotState | undefined> {
  const existing = (await store.getConversation(`group:${groupOpenid}`))?.botState
  if (existing && !options.force) return existing

  const pending = groupBotStateRequests.get(groupOpenid)
  if (pending) return pending
  if (!bot) {
    if (options.tolerateFailure) return undefined
    throw new Error('机器人尚未连接')
  }

  const request = (async (): Promise<GroupBotState> => {
    const state = await bot!.getGroupBotState(groupOpenid)
    return {
      memberOpenid: state.member_openid,
      joinedAt: state.joined_at,
      allowProactiveMsg: state.allow_proactive_msg,
      recvMsgSetting: state.recv_msg_setting,
      memberRole: state.member_role,
      updatedAt: Date.now(),
    }
  })()
  groupBotStateRequests.set(groupOpenid, request)

  try {
    return await request
  } catch (error) {
    if (!options.tolerateFailure) throw error
    console.warn(`[GroupBotState] 获取群 ${shortId(groupOpenid)} 中的机器人状态失败：${errorMessage(error)}`)
    return undefined
  } finally {
    groupBotStateRequests.delete(groupOpenid)
  }
}

async function getGroupDetails(
  groupOpenid: string,
  options: { force?: boolean; tolerateBotStateFailure?: boolean } = {},
): Promise<Partial<Conversation>> {
  const [profile, botState] = await Promise.all([
    getGroupProfile(groupOpenid, { force: options.force }),
    getGroupBotState(groupOpenid, {
      force: options.force,
      tolerateFailure: options.tolerateBotStateFailure,
    }),
  ])
  return { ...profile, ...(botState ? { botState } : {}) }
}

async function normalizeIncoming(event: IncomingMessageLike, accountId: string): Promise<{ conversation: Conversation; message: StoredMessage } | null> {
  const isNudge = event.raw_message_type === RawMessageType.Nudge
  const from = isNudge ? event.nudge?.from : undefined
  const group = event.message_type === 'group'
  const nudgeOpenid = (group && from?.member_openid) || from?.user_openid || from?.id
  const peerId = event.user_id || (isNudge ? event.sender?.user_openid || nudgeOpenid : undefined)
  const senderId = event.sender?.user_id || peerId || 'unknown'
  const senderName = (group && event.sender?.member_nickname)
    || (from && nudgeName(from, group))
    || event.sender?.user_name || (isNudge && senderId === 'unknown' ? '有人' : `用户 ${shortId(senderId)}`)
  const senderOpenid = event.sender?.user_openid || nudgeOpenid || (senderId === 'unknown' ? undefined : senderId)
  const senderAvatarUrl = senderOpenid && openidAvatarUrl(senderOpenid)
  let type: ConversationType
  let targetId: string
  let title: string
  let subtitle: string
  let profile: Partial<Conversation> = {}

  if (event.message_type === 'group' && event.group_id) {
    type = 'group'
    targetId = event.group_id
    profile = await getGroupDetails(targetId, { tolerateBotStateFailure: true })
    title = profile.title || event.group_name || `群聊 ${shortId(targetId)}`
    subtitle = 'QQ群聊'
  } else if (event.message_type === 'private' && peerId) {
    type = 'private'
    targetId = peerId
    title = senderName
    subtitle = 'C2C私聊'
  } else {
    return null
  }

  const conversationId = `${type}:${targetId}`
  const userProfile = type === 'private' ? (await store.getConversation(conversationId))?.userProfile : undefined
  if (userProfile) title = userProfile.username || title
  const timestamp = event.timestamp ? event.timestamp * 1000 : Date.now()
  const parts = isNudge
    ? [nudgePart(event, userProfile?.username || senderName, profile.botState?.memberOpenid)]
    : await normalizeMessageParts(event, accountId)
  const content = messagePreview(parts) || event.raw_message?.trim() || '[暂不支持展示的消息]'
  const indexes = messageSceneIndexes(event)
  return {
    conversation: {
      id: conversationId,
      type,
      targetId,
      subtitle,
      updatedAt: timestamp,
      unread: 0,
      lastMessage: content,
      ...(type === 'private' && (userProfile?.avatar || senderAvatarUrl)
        ? { avatarUrl: userProfile?.avatar || senderAvatarUrl } : {}),
      ...profile,
      title,
    },
    message: {
      id: event.message_id || event.id || randomUUID(),
      conversationId,
      direction: 'incoming',
      rawMessageType: event.raw_message_type ?? null,
      senderId,
      senderOpenid,
      senderName,
      avatarUrl: senderAvatarUrl,
      roles: senderRoles(event),
      content,
      ...(parts.length ? { parts } : {}),
      ...(event.quoted_message ? { quotedMessage: structuredClone(event.quoted_message) } : {}),
      ...indexes,
      timestamp,
      status: 'received',
    },
  }
}

async function handleIncoming(event: IncomingMessageLike, accountId: string): Promise<void> {
  if (accountId !== botAccountId || accountId !== store.getActiveAccount()?.id) return
  const normalized = await normalizeIncoming(event, accountId)
  if (accountId !== botAccountId || accountId !== store.getActiveAccount()?.id) return
  if (!normalized) return
  const conversation = await store.addMessage(normalized.conversation, normalized.message, accountId)
  if (!conversation || accountId !== store.getActiveAccount()?.id) return
  const message = await store.withMessageReference(normalized.message, accountId)
  if (accountId !== botAccountId || accountId !== store.getActiveAccount()?.id) return
  const service = bot?.imageService
  // 凭证归属由 SDK 判断。引用附件也能更新凭证，无需把引用原文传给浏览器。
  const isSource = (url?: string) => !!url && service?.latestImage(url, message.conversationId)?.sourceId === message.id
  const imageKeyUpdated = message.parts?.some(part => part.type === 'image' && part.imageOrigin === 'attachment' && isSource(part.url))
    || (Array.isArray(event.msg_elements) && event.msg_elements.some(element =>
      Array.isArray(element?.attachments) && element.attachments.some(item => isSource(item?.url))))
  enrichPageImages([message], service)
  publish('message', { conversation, message, accountId, imageKeyUpdated })
}

async function connectBot(): Promise<void> {
  if (shuttingDown) throw new Error('服务正在关闭')
  const operation = ++connectionOperation
  let nextBot: Bot | null = null
  try {
    const account = store.getActiveAccount()
    const config = await store.getConfig()
    if (!account || !config?.appid || !config.secret) throw new Error('请先添加并选择 Bot 账号')
    if (operation !== connectionOperation) throw new Error('连接操作已取消')
    await stopCurrentBot()
    if (operation !== connectionOperation || shuttingDown) throw new Error('连接操作已取消')

    setConnectionState('connecting')
    nextBot = new Bot({
      appid: config.appid,
      secret: config.secret,
      removeAt: false,
      logLevel: 'info',
      maxRetry: 10,
      intents: ['GROUP_AND_C2C_EVENT'],
      mode: ReceiverMode.WEBSOCKET,
    })
    const accountId = account.id
    for (const eventType of ['message.group', 'message.private.friend'] as const) {
      nextBot.on(eventType, (event: Message) => receiveMessage(event as IncomingMessageLike, accountId, eventType))
    }
    bot = nextBot
    botAppid = config.appid
    botAccountId = accountId
    await nextBot.start()
    if (operation !== connectionOperation || bot !== nextBot || shuttingDown) throw new Error('连接操作已取消')
    setConnectionState('connected')
    void refreshBotAvatar(nextBot, accountId, config.appid, operation)
  } catch (error) {
    if (nextBot) {
      if (bot === nextBot) clearCurrentBot()
      try {
        await stopBot(nextBot)
      } catch (cleanupError) {
        console.error(`[Bot] 启动失败后清理失败：${errorMessage(cleanupError)}`)
      }
    }
    if (operation === connectionOperation) setConnectionState('error', errorMessage(error))
    throw error
  }
}

// Avatar lookup must not hold up connection, QR login or message delivery.
async function refreshBotAvatar(instance: Bot, accountId: string, appid: string, operation: number): Promise<void> {
  try {
    const { avatar } = await instance.getSelfInfo()
    assertCurrentOperation(instance, accountId, operation)
    if (!avatar) return
    const url = new URL(avatar)
    if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password) return
    if (!await store.updateBotAvatar(accountId, appid, url.href)) return
    assertCurrentOperation(instance, accountId, operation)
    publish('status', statusPayload())
  } catch {
    if (operation === connectionOperation && bot === instance && !shuttingDown) {
      console.warn('[Bot] 暂时无法更新机器人头像，将继续使用缓存或默认头像。')
    }
  }
}

function receiveMessage(event: IncomingMessageLike, accountId: string, eventType: string): void {
  if (shuttingDown) return
  const task = Promise.resolve().then(() => handleIncoming(event, accountId)).catch((error) => {
    console.error(`[IncomingMessage] ${eventType} account=${accountId} message=${event.message_id || event.id || 'unknown'}：${errorMessage(error)}`)
  })
  pendingMessages.add(task)
  void task.then(() => pendingMessages.delete(task), () => pendingMessages.delete(task))
}

function clearCurrentBot(): void {
  bot = null
  botAppid = ''
  botAccountId = ''
  groupProfileRequests.clear()
  groupBotStateRequests.clear()
}

function stopBot(current: Bot): Promise<void> {
  const previous = botStops.get(current)
  if (previous) return previous
  const stopping = Promise.resolve().then(() => current.stop())
  botStops.set(current, stopping)
  pendingBotStops.add(stopping)
  void stopping.then(() => {
    pendingBotStops.delete(stopping)
    failedBotStops.delete(current)
  }, () => {
    pendingBotStops.delete(stopping)
    botStops.delete(current)
    failedBotStops.add(current)
  })
  return stopping
}

async function stopCurrentBot(): Promise<void> {
  pendingQrLogin?.abort()
  const current = bot
  clearCurrentBot()
  for (const failed of failedBotStops) stopBot(failed)
  if (current) stopBot(current)
  const results = await Promise.allSettled([...pendingBotStops])
  const errors = results.flatMap((result) => result.status === 'rejected' ? [result.reason] : [])
  if (errors.length === 1) throw errors[0]
  if (errors.length > 1) throw new AggregateError(errors, '机器人停止失败')
}

async function disconnectBot(): Promise<number> {
  const operation = ++connectionOperation
  try {
    await stopCurrentBot()
    if (operation === connectionOperation) setConnectionState('disconnected')
    return operation
  } catch (error) {
    if (operation === connectionOperation) setConnectionState('error', errorMessage(error))
    throw error
  }
}

interface SendMessageInput {
  type: 'text' | 'markdown' | 'image' | 'video' | 'audio' | 'file'
  content: string
  media?: {
    type: 'image' | 'video' | 'audio' | 'file'
    source: string
    name?: string
    local?: boolean
  }
  reply?: { messageId: string; quote: boolean }
}

type MediaMessageType = NonNullable<SendMessageInput['media']>['type']

const mediaUploadLimits: Record<MediaMessageType, { label: string; extensions?: string[]; hardLimit: number }> = {
  image: { label: '图片', extensions: ['.png', '.jpg', '.jpeg'], hardLimit: 200 * 1024 * 1024 },
  video: { label: '视频', extensions: ['.mp4'], hardLimit: 200 * 1024 * 1024 },
  audio: { label: '语音', extensions: ['.silk', '.mp3', '.wav', '.ogg'], hardLimit: 200 * 1024 * 1024 },
  file: { label: '文件', hardLimit: 200 * 1024 * 1024 },
}

function isMediaMessageType(value: string): value is MediaMessageType {
  return ['image', 'video', 'audio', 'file'].includes(value)
}

function safeUploadName(type: MediaMessageType, value: string): string {
  const name = value.split(/[/\\]/).pop()?.replace(/[\u0000-\u001f]/g, '').trim().slice(0, 255) || 'file'
  return type === 'image' ? name.replace(/\.jpeg$/i, '.jpg') : name
}

function validateMediaName(type: MediaMessageType, name: string): void {
  const allowed = mediaUploadLimits[type].extensions
  if (!allowed) return
  const extension = extname(name).toLowerCase()
  if (!allowed.includes(extension)) {
    throw new Error(`${mediaUploadLimits[type].label}仅支持 ${allowed.join(' / ')} 格式`)
  }
}

function validateMediaUrl(type: MediaMessageType, value: string): string {
  let parsed: URL
  try {
    parsed = new URL(value)
  } catch {
    throw new Error('媒体 URL 格式无效')
  }
  if (!['http:', 'https:'].includes(parsed.protocol)) throw new Error('媒体 URL 仅支持 HTTP 或 HTTPS')
  validateMediaName(type, decodeURIComponent(parsed.pathname))
  return parsed.href
}

async function receiveMediaUpload(request: IncomingMessage, type: MediaMessageType, originalName: string): Promise<string> {
  const { hardLimit } = mediaUploadLimits[type]
  const declaredSize = Number(request.headers['content-length'] ?? 0)
  if (Number.isFinite(declaredSize) && declaredSize > hardLimit) throw new Error('文件超过 200 MB 硬限制')

  const temporaryDirectory = join(dataDirectory, 'tmp')
  await mkdir(temporaryDirectory, { recursive: true })
  const temporaryPath = join(temporaryDirectory, `${randomUUID()}${extname(originalName).toLowerCase()}`)
  const handle = await open(temporaryPath, 'wx')
  let size = 0
  try {
    for await (const chunk of request) {
      const buffer = Buffer.from(chunk)
      size += buffer.length
      if (size > hardLimit) {
        request.resume()
        throw new Error('文件超过 200 MB 硬限制')
      }
      let offset = 0
      while (offset < buffer.length) {
        const { bytesWritten } = await handle.write(buffer, offset)
        if (bytesWritten === 0) throw new Error('写入临时文件失败')
        offset += bytesWritten
      }
    }
    if (size === 0) throw new Error('上传文件不能为空')
    return temporaryPath
  } catch (error) {
    await handle.close().catch(() => undefined)
    await unlink(temporaryPath).catch(() => undefined)
    throw error
  } finally {
    await handle.close().catch(() => undefined)
  }
}

// 保留原始 URL（包括签名参数），仅将上传给 QQ 的临时文件命名为 .jpg。
async function downloadJpegForUpload(url: URL): Promise<string> {
  const response = await openMediaSource(url, AbortSignal.timeout(120_000))
  try {
    if (response.statusCode !== 200) throw new Error(`读取 JPEG 图片失败（HTTP ${response.statusCode}）`)
    return await receiveMediaUpload(response, 'image', 'image.jpg')
  } finally {
    response.destroy()
  }
}

async function sendMessage(
  conversation: Conversation,
  input: SendMessageInput,
  accountId = store.getActiveAccount()?.id ?? null,
): Promise<StoredMessage> {
  if (!bot || connectionState !== 'connected') throw new Error('机器人尚未连接')
  const instance = bot
  const replyTarget = input.reply ? await store.getMessage(conversation.id, input.reply.messageId, accountId) : undefined
  if (bot !== instance || accountId !== store.getActiveAccount()?.id) throw new Error('Bot 账号已切换，请重新操作')
  if (input.reply && !replyTarget) throw new Error('回复的消息不存在')
  if (input.reply?.quote && !replyTarget?.msgIdx) throw new Error('该消息没有引用索引，无法引用回复')
  const source = replyTarget ? { id: replyTarget.id, msg_idx: replyTarget.msgIdx } : undefined
  const imageUrl = input.media?.type === 'image' && !input.media.local ? new URL(input.media.source) : undefined
  const jpegPath = imageUrl && /\.jpeg$/i.test(decodeURIComponent(imageUrl.pathname))
    ? await downloadJpegForUpload(imageUrl) : undefined
  let result: { id?: string; timestamp?: number; ext_info?: { ref_idx?: string } }
  try {
    if (jpegPath && (bot !== instance || accountId !== store.getActiveAccount()?.id)) throw new Error('Bot 账号已切换，请重新操作')
    const sendable = input.type === 'markdown'
      ? segment.markdown(input.content)
      : [
          ...(input.content ? [segment.text(input.content)] : []),
          ...(input.media ? [segment[input.media.type](
            jpegPath ?? input.media.source,
            input.media.name ? { name: input.media.name } : undefined,
          )] : []),
        ]
    switch (conversation.type) {
      case 'private':
        result = await instance.sendPrivateMessage(conversation.targetId, sendable, source, { quote: input.reply?.quote === true })
        break
      case 'group':
        result = await instance.sendGroupMessage(conversation.targetId, sendable, source, { quote: input.reply?.quote === true })
        break
    }
  } finally {
    if (jpegPath) await unlink(jpegPath).catch(() => undefined)
  }

  const localImage = input.media?.type === 'image' && input.media.local ? input.media : undefined
  const localUrl = localImage && saveOutgoingImages && accountId
    ? await mediaCache.storeLocalImage(accountId, localImage.source)
    : undefined
  const mediaLabel = input.media
    ? `[${mediaUploadLimits[input.media.type].label}${input.media.name ? `：${input.media.name}` : ''}]`
    : ''
  const parts: MessagePart[] = [
    ...(input.content ? [{ type: input.type === 'markdown' ? 'markdown' as const : 'text' as const, text: input.content }] : []),
    ...(input.media ? [{
      type: input.media.type,
      ...(!input.media.local && input.media.source.startsWith('http') ? { url: input.media.source } : {}),
      ...(localUrl ? { localUrl } : {}),
      ...(localImage && !saveOutgoingImages ? { localCopyDisabled: true } : {}),
      ...(input.media.name ? { name: input.media.name } : {}),
    } as MessagePart] : []),
  ]

  const message: StoredMessage = {
    id: result.id || randomUUID(),
    conversationId: conversation.id,
    direction: 'outgoing',
    senderId: instance.self_id || 'bot',
    senderName: '机器人',
    content: [input.content, mediaLabel].filter(Boolean).join(' ').trim(),
    parts,
    ...(result.ext_info?.ref_idx ? { msgIdx: result.ext_info.ref_idx } : {}),
    ...(input.reply?.quote && replyTarget?.msgIdx ? { refMsgIdx: replyTarget.msgIdx } : {}),
    timestamp: result.timestamp ? result.timestamp * 1000 : Date.now(),
    status: 'sent',
  }
  const saved = await store.addMessage(conversation, message, accountId)
  if (saved && accountId === store.getActiveAccount()?.id) publish('message', { conversation: saved, message })
  return message
}

async function recallMessage(
  conversation: Conversation,
  messageId: string,
  accountId = store.getActiveAccount()?.id ?? null,
): Promise<StoredMessage> {
  if (!bot || connectionState !== 'connected') throw new Error('机器人尚未连接')
  const instance = bot
  const message = await store.getMessage(conversation.id, messageId, accountId)
  if (bot !== instance || accountId !== store.getActiveAccount()?.id) throw new Error('Bot 账号已切换，请重新操作')
  if (!message) throw new Error('消息不存在')
  if (message.status === 'recalled') return message
  if (message.direction === 'incoming') {
    if (conversation.type !== 'group') throw new Error('私聊中只能撤回当前 Bot 发送的消息')
    if (message.roles?.some((role) => role === 'owner' || role === 'admin')) {
      throw new Error('不能撤回群主或管理员的消息')
    }
    const botState = await getGroupBotState(conversation.targetId, { force: true })
    if (!botState || !['owner', 'admin'].includes(botState.memberRole)) {
      throw new Error('机器人不是该群的群主或管理员，无法撤回群成员消息')
    }
    const updatedConversation = await store.updateConversation(conversation.id, { botState }, accountId)
    if (accountId === store.getActiveAccount()?.id) publish('conversation', updatedConversation)
  }
  if (bot !== instance || accountId !== store.getActiveAccount()?.id) throw new Error('Bot 账号已切换，请重新操作')
  const recalled = conversation.type === 'private'
    ? await instance.recallPrivateMessage(conversation.targetId, message.id)
    : await instance.recallGroupMessage(conversation.targetId, message.id)
  if (!recalled) throw new Error('QQ 接口未确认消息撤回成功')
  instance.imageService?.forget(conversation.id, message.id)
  const updated = await store.updateMessage(conversation.id, message.id, {
    status: 'recalled',
    recalledAt: Date.now(),
  }, accountId)
  if (accountId === store.getActiveAccount()?.id) publish('message-update', updated)
  return updated
}

async function setMemberMute(
  conversation: Conversation,
  messageId: string,
  durationMinutes: number,
  accountId = store.getActiveAccount()?.id ?? null,
): Promise<{ ok: true; mutedUntil: string | null }> {
  if (!bot || connectionState !== 'connected') throw new Error('机器人尚未连接')
  if (conversation.type !== 'group') throw new Error('只有群聊支持成员禁言')
  const instance = bot
  const message = await store.getMessage(conversation.id, messageId, accountId)
  if (bot !== instance || accountId !== store.getActiveAccount()?.id) throw new Error('Bot 账号已切换，请重新操作')
  if (!message?.senderOpenid || message.direction !== 'incoming') throw new Error('无法确定该群成员的 OpenID')
  if (!Number.isFinite(durationMinutes) || durationMinutes < 0 || durationMinutes > 43_200) {
    throw new Error('禁言时长必须在 1 到 43200 分钟之间，解除禁言请使用 0')
  }

  const setting = await instance.getGroupRestrictChatSetting(conversation.targetId)
  const alreadyMuted = setting.members.some((member) => member.member_openid === message.senderOpenid)
  const mutedUntil = durationMinutes === 0
    ? null
    : new Date(Date.now() + durationMinutes * 60_000).toISOString()
  if (bot !== instance || accountId !== store.getActiveAccount()?.id) throw new Error('Bot 账号已切换，请重新操作')
  await instance.setGroupMemberMuteState(conversation.targetId, [{
    op: durationMinutes === 0 ? 'del' : alreadyMuted ? 'update' : 'add',
    member_openid: message.senderOpenid,
    mute_expire_at: mutedUntil ?? '',
  }])
  return { ok: true, mutedUntil }
}

function requireCurrentBot(accountId: string): Bot {
  if (!bot || connectionState !== 'connected' || shuttingDown) throw new Error('机器人尚未连接')
  if (!accountId || accountId !== botAccountId || accountId !== store.getActiveAccount()?.id) {
    throw new Error('Bot 账号已切换，请重新操作')
  }
  return bot
}

function assertCurrentOperation(instance: Bot, accountId: string, operation: number): void {
  if (operation !== connectionOperation || requireCurrentBot(accountId) !== instance) {
    throw new Error('Bot 连接已变化，请重新操作')
  }
}

function checkApiInterval(times: WeakMap<Bot, number>, instance: Bot, interval: number): void {
  const now = Date.now()
  const previous = times.get(instance)
  if (previous !== undefined && now - previous < interval) throw new Error('操作过于频繁，请稍后重试')
  times.set(instance, now)
}

function sdkOperationError(error: unknown): Error {
  const data = (error as { response?: { data?: { code?: number | string; message?: string } } })?.response?.data
  const messages: Record<string, string> = {
    '40184001': '用户与机器人没有好友关系，无法查询用户资料',
    '40103012': '群主尚未开启“移除群成员”开关',
    '40103011': '机器人管理端尚未开启“移除群成员”开关',
  }
  const code = data?.code === undefined ? '' : String(data.code)
  return new Error(code ? `${messages[code] || data?.message || errorMessage(error)}（${code}）` : errorMessage(error))
}

async function getGroupAnnouncements(conversation: Conversation, accountId: string, params: URLSearchParams) {
  const instance = requireCurrentBot(accountId)
  if (conversation.type !== 'group') throw new Error('只有群聊支持查询群公告')
  if (typeof instance.getGroupAnnouncements !== 'function') throw new Error('当前 SDK 不支持群公告，请刷新服务端依赖并重启工作台')
  const limit = Number(params.get('limit') ?? 10)
  if (!Number.isInteger(limit) || limit < 1 || limit > 50) throw new Error('limit 必须是 1 到 50 之间的整数')
  const cursor = params.get('cursor')
  const operation = connectionOperation
  const page = await instance.getGroupAnnouncements(conversation.targetId, {
    limit, ...(cursor ? { cursor } : {}),
  }).catch((error) => {
    const failure = sdkOperationError(error)
    if (error?.response?.status === 403 || /权限|白名单|forbidden/i.test(failure.message)) {
      throw new Error(`${failure.message}。请确认机器人已加入群公告接口白名单`)
    }
    throw failure
  })
  assertCurrentOperation(instance, accountId, operation)
  if (!Array.isArray(page?.announces)) throw new Error('QQ 返回的群公告列表格式异常')
  return {
    announcements: page.announces.map((item) => ({
      type: item.type,
      content: item.content,
      publishTime: item.publish_time,
      pinned: item.pinned,
      publisherOpenid: item.publisher_openid,
      publisherName: item.publisher_name,
      readCount: item.read_count,
      images: Array.isArray(item.images) ? item.images : [],
    })),
    nextCursor: page.next_cursor || '',
  }
}

async function refreshUserProfile(conversation: Conversation, accountId: string): Promise<Conversation> {
  const instance = requireCurrentBot(accountId)
  if (conversation.type !== 'private') throw new Error('只有私聊支持用户资料查询')
  const operation = connectionOperation
  const key = JSON.stringify([accountId, operation, conversation.id])
  const pending = userProfileRequests.get(key)
  if (pending) return pending
  checkApiInterval(userProfileCallTimes, instance, 100)
  const request = (async () => {
    let info
    try {
      info = await instance.getUserInfo(conversation.targetId)
    } catch (error) {
      throw sdkOperationError(error)
    }
    assertCurrentOperation(instance, accountId, operation)
    const updated = await store.updateConversation(conversation.id, {
      userProfile: {
        username: info.username,
        avatar: info.avatar,
        allowProactiveMsg: info.allow_proactive_msg,
        updatedAt: Date.now(),
      },
      ...(info.username ? { title: info.username } : {}),
      ...(info.avatar ? { avatarUrl: info.avatar } : {}),
    }, accountId)
    assertCurrentOperation(instance, accountId, operation)
    publish('conversation', updated)
    return updated
  })()
  userProfileRequests.set(key, request)
  try {
    return await request
  } finally {
    if (userProfileRequests.get(key) === request) userProfileRequests.delete(key)
  }
}

async function removeGroupMember(conversation: Conversation, messageId: string, accountId: string): Promise<{ ok: true }> {
  const instance = requireCurrentBot(accountId)
  if (conversation.type !== 'group') throw new Error('只有群聊支持移除成员')
  const operation = connectionOperation
  const message = await store.getMessage(conversation.id, messageId, accountId)
  assertCurrentOperation(instance, accountId, operation)
  if (!message?.senderOpenid || message.direction !== 'incoming') throw new Error('无法确定该群成员的 OpenID')
  if (message.roles?.some((role) => role === 'owner' || role === 'admin')) throw new Error('不能移除群主或管理员')
  if (message.senderOpenid === conversation.botState?.memberOpenid) throw new Error('不能移除机器人自己')
  const key = JSON.stringify([accountId, conversation.targetId, message.senderOpenid])
  if (memberRemovalRequests.has(key)) throw new Error('正在移除该成员，请勿重复操作')
  checkApiInterval(memberRemovalCallTimes, instance, 2_000)
  memberRemovalRequests.add(key)
  try {
    const result = await instance.batchRemoveGroupMembers(conversation.targetId, [message.senderOpenid])
    assertCurrentOperation(instance, accountId, operation)
    if (result.remove_members_result !== 'success') throw new Error('QQ 接口未确认成员移除成功，请核实群成员状态')
    return { ok: true }
  } catch (error) {
    throw sdkOperationError(error)
  } finally {
    memberRemovalRequests.delete(key)
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function sendJson(response: ServerResponse, status: number, value: unknown): void {
  response.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  })
  response.end(JSON.stringify(value))
}

async function readJson(request: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of request) {
    const buffer = Buffer.from(chunk)
    size += buffer.length
    if (size > 64 * 1024) throw new Error('请求内容过大')
    chunks.push(buffer)
  }
  if (chunks.length === 0) return {}
  return JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>
}

async function handleQrLogin(request: IncomingMessage, response: ServerResponse): Promise<void> {
  if (request.headers['sec-fetch-site'] === 'cross-site' || request.headers['content-type']?.split(';')[0] !== 'application/json') {
    sendJson(response, 403, { error: '请从工作台发起扫码登录' })
    return
  }
  const payload = await readJson(request)
  const accountId = String(payload.accountId ?? '')
  if (accountId && accountId !== store.getActiveAccount()?.id) {
    sendJson(response, 409, { error: 'Bot 账号已切换，请重新打开设置' })
    return
  }
  if (response.destroyed) return
  if (shuttingDown) {
    sendJson(response, 503, { error: '服务正在关闭' })
    return
  }

  // 工作台同时只有一个待确认的登录。二维码不能通过全局 SSE 广播。
  pendingQrLogin?.abort()
  const controller = new AbortController()
  pendingQrLogin = controller
  const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(5 * 60_000)])
  const cancel = () => controller.abort()
  response.once('close', cancel)
  response.writeHead(200, {
    'Content-Type': 'application/x-ndjson; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Accel-Buffering': 'no',
    'X-Content-Type-Options': 'nosniff',
  })
  const send = (event: object) => {
    if (!response.destroyed) response.write(JSON.stringify(event) + '\n')
  }
  send({ type: 'starting' })
  let failure = '无法发起 QQ 扫码登录，请稍后重试。'
  try {
    const credentials = await waitForQrLogin(signal, send)
    signal.throwIfAborted()
    const existing = store.listAccounts().find((account) => account.appid === credentials.appid)
    if (accountId && existing?.id !== accountId) {
      send({ type: 'error', message: '扫码的机器人与当前账号不符。请重新扫码，或通过「添加 Bot」登录其他机器人。' })
      return
    }

    // 手机已确认，后续保存和连接独立于页面是否仍然打开。
    pendingQrLogin = null
    response.off('close', cancel)
    send({ type: 'authorized' })
    failure = '无法断开当前机器人，请稍后重试。'
    const operation = await disconnectBot()
    if (shuttingDown || connectionOperation !== operation) throw new QrLoginError('连接操作已取消。')
    failure = '授权成功，但账号保存失败。请检查数据目录的写入权限。'
    const saved = await store.saveAccount({
      ...credentials, name: existing?.name || `Bot ${credentials.appid}`,
    }, existing?.id)
    failure = '账号已保存，无法加载会话，请检查本地数据。'
    const snapshot = { accounts: store.listAccounts(), conversations: await store.listConversations(), status: statusPayload() }
    if (shuttingDown || connectionOperation !== operation || store.getActiveAccount()?.id !== saved.id) {
      send({ type: 'error', message: '账号已保存，连接操作已被其他请求取消。' })
      return
    }
    publish('reset', snapshot)
    send({ type: 'saved', snapshot })
    failure = '机器人账号已保存，连接失败。请检查连接状态后重试。'
    await connectBot()
    send({ type: 'connected', status: statusPayload() })
  } catch (error) {
    if (error instanceof QrLoginError) failure = error.message
    if (signal.aborted && error === signal.reason) {
      failure = signal.reason?.name === 'TimeoutError' ? '扫码已超时，请刷新二维码。' : '扫码已取消，请重新发起。'
    }
    send({ type: 'error', message: failure })
  } finally {
    response.off('close', cancel)
    if (pendingQrLogin === controller) pendingQrLogin = null
    response.end()
  }
}

async function handleApi(request: IncomingMessage, response: ServerResponse, url: URL): Promise<boolean> {
  if (await handleMediaRequest(request, response, url, store)) return true
  if (url.pathname === '/api/status' && request.method === 'GET') {
    sendJson(response, 200, statusPayload())
    return true
  }

  if (url.pathname === '/api/update/status' && request.method === 'GET') {
    sendJson(response, 200, { ...updateState, instanceId })
    return true
  }

  if (url.pathname === '/api/update/restart' && request.method === 'POST') {
    const site = request.headers['sec-fetch-site']
    if ((site && site !== 'same-origin') || request.headers['x-workbench-action'] !== 'restart') {
      sendJson(response, 403, { error: '请从工作台发起重启' })
      return true
    }
    if (updatePromise || shuttingDown) {
      sendJson(response, 409, { error: updatePromise ? '更新正在进行中，请稍候。' : '服务正在关闭' })
      return true
    }
    const reconnect = connectionState === 'connected' || connectionState === 'connecting'
    response.setHeader('Connection', 'close')
    sendJson(response, 202, { instanceId })
    void stopService(reconnect ? restartConnected : restart)
    return true
  }

  if (url.pathname === '/api/update/check' && request.method === 'GET') {
    sendJson(response, 200, await checkForUpdates(applicationDirectory))
    return true
  }

  if (url.pathname === '/api/update' && request.method === 'POST') {
    if (request.headers['sec-fetch-site'] === 'cross-site') {
      sendJson(response, 403, { error: '请从工作台发起更新' })
      return true
    }
    if (updatePromise) {
      sendJson(response, 409, { error: '更新正在进行中，请稍候。', status: updateState })
      return true
    }
    if (shuttingDown) {
      sendJson(response, 503, { error: '服务正在关闭' })
      return true
    }

    const startedAt = Date.now()
    updateState = {
      state: 'running',
      phase: 'git-pull',
      message: '正在拉取 Git 更新…',
      startedAt,
      finishedAt: null,
    }
    publishUpdateState()
    const operation = performUpdate(applicationDirectory, (progress) => {
      updateState = { ...updateState, phase: progress.phase, message: progress.message }
      publishUpdateState()
    })
    updatePromise = operation
    try {
      const result = await operation
      updateState = {
        state: result.ok ? 'completed' : 'failed',
        phase: null,
        message: result.message,
        startedAt: result.startedAt,
        finishedAt: result.finishedAt,
      }
      publishUpdateState()
      sendJson(response, result.ok ? 200 : 500, result)
    } catch (error) {
      const result: UpdateResult = {
        ok: false,
        startedAt,
        finishedAt: Date.now(),
        steps: [],
        message: `更新执行失败：${errorMessage(error)}`,
      }
      updateState = {
        state: 'failed',
        phase: null,
        message: result.message,
        startedAt: result.startedAt,
        finishedAt: result.finishedAt,
      }
      publishUpdateState()
      sendJson(response, 500, result)
    } finally {
      updatePromise = null
    }
    return true
  }

  if (url.pathname === '/api/qr-login' && request.method === 'POST') {
    await handleQrLogin(request, response)
    return true
  }

  if (url.pathname === '/api/config' && request.method === 'GET') {
    const account = store.getActiveAccount()
    sendJson(response, 200, {
      accountId: account?.id ?? null,
      name: account?.name ?? '',
      appid: account?.appid ?? '',
      secretConfigured: Boolean(account?.secret),
    })
    return true
  }

  if (url.pathname === '/api/config' && request.method === 'PUT') {
    const payload = await readJson(request)
    const accountId = payload.accountId ? String(payload.accountId) : undefined
    const current = accountId ? store.getAccount(accountId) : undefined
    const appid = String(payload.appid ?? '').trim()
    const providedSecret = String(payload.secret ?? '').trim()
    const existingSecret = current?.secret ?? ''
    const secret = providedSecret || existingSecret
    const name = String(payload.name ?? '').trim() || `Bot ${appid}`
    if (!appid || !secret) throw new Error('AppID 和 Secret 均为必填项')
    if (accountId && !current) throw new Error('Bot 账号不存在')
    await disconnectBot()
    const saved = await store.saveAccount({ appid, secret, name }, accountId)
    publish('reset', { accounts: store.listAccounts(), conversations: await store.listConversations(), status: statusPayload() })
    sendJson(response, 200, { ok: true, accountId: saved.id })
    return true
  }

  if (url.pathname === '/api/accounts' && request.method === 'GET') {
    sendJson(response, 200, store.listAccounts())
    return true
  }

  if (url.pathname === '/api/accounts/select' && request.method === 'POST') {
    const payload = await readJson(request)
    const accountId = String(payload.accountId ?? '')
    if (!accountId) throw new Error('缺少 Bot 账号 ID')
    await disconnectBot()
    await store.selectAccount(accountId)
    publish('reset', { accounts: store.listAccounts(), conversations: await store.listConversations(), status: statusPayload() })
    if (payload.connect !== false) {
      try {
        await connectBot()
      } catch {
        // 连接错误已写入 status，账号切换本身仍然成功。
      }
    }
    sendJson(response, 200, { accounts: store.listAccounts(), conversations: await store.listConversations(), status: statusPayload() })
    return true
  }

  const accountDeleteMatch = url.pathname.match(/^\/api\/accounts\/([^/]+)$/)
  if (accountDeleteMatch && request.method === 'DELETE') {
    const accountId = decodeURIComponent(accountDeleteMatch[1])
    if (store.getActiveAccount()?.id === accountId) await disconnectBot()
    await store.deleteAccount(accountId)
    publish('reset', { accounts: store.listAccounts(), conversations: await store.listConversations(), status: statusPayload() })
    sendJson(response, 200, { accounts: store.listAccounts(), conversations: await store.listConversations(), status: statusPayload() })
    return true
  }

  if (url.pathname === '/api/connect' && request.method === 'POST') {
    await connectBot()
    sendJson(response, 200, statusPayload())
    return true
  }

  if (url.pathname === '/api/disconnect' && request.method === 'POST') {
    await disconnectBot()
    sendJson(response, 200, statusPayload())
    return true
  }

  if (url.pathname === '/api/events' && request.method === 'GET') {
    response.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
    })
    response.write(`event: status\ndata: ${JSON.stringify(statusPayload())}\n\n`)
    response.write(`event: update\ndata: ${JSON.stringify(updateState)}\n\n`)
    sseClients.add(response)
    request.on('close', () => sseClients.delete(response))
    return true
  }

  if (url.pathname === '/api/conversations' && request.method === 'GET') {
    sendJson(response, 200, await store.listConversations())
    return true
  }

  const announcementsMatch = url.pathname.match(/^\/api\/conversations\/([^/]+)\/announcements$/)
  if (announcementsMatch && request.method === 'GET') {
    const accountId = url.searchParams.get('accountId') ?? ''
    requireCurrentBot(accountId)
    const conversation = await store.getConversation(decodeURIComponent(announcementsMatch[1]), accountId)
    if (!conversation) {
      sendJson(response, 404, { error: '会话不存在' })
      return true
    }
    sendJson(response, 200, await getGroupAnnouncements(conversation, accountId, url.searchParams))
    return true
  }

  const imageMatch = url.pathname.match(/^\/api\/conversations\/([^/]+)\/messages\/([^/]+)\/images\/(\d+)\/alternatives$/)
  if (imageMatch && request.method === 'GET') {
    const accountId = url.searchParams.get('accountId')
    const index = Number(imageMatch[3])
    if (!accountId || url.searchParams.size !== 1 || !Number.isSafeInteger(index)) {
      sendJson(response, 400, { error: '请提供图片位置和当前 Bot 账号 ID' })
      return true
    }
    if (accountId !== store.getActiveAccount()?.id) {
      sendJson(response, 409, { error: 'Bot 账号已切换，请重新操作' })
      return true
    }
    const conversationId = decodeURIComponent(imageMatch[1])
    const messageId = decodeURIComponent(imageMatch[2])
    const service = accountId === botAccountId ? bot?.imageService : undefined
    const alternatives = await store.getImageAlternatives(conversationId, messageId, index, accountId, service).catch((error) => {
      if (accountId === store.getActiveAccount()?.id) throw error
    })
    if (accountId !== store.getActiveAccount()?.id) sendJson(response, 409, { error: 'Bot 账号已切换，请重新操作' })
    else if (!alternatives) sendJson(response, 404, { error: '图片不存在或已撤回' })
    else sendJson(response, 200, { alternatives })
    return true
  }

  const referenceMatch = url.pathname.match(/^\/api\/conversations\/([^/]+)\/messages\/([^/]+)\/reference$/)
  if (referenceMatch && request.method === 'GET') {
    const accountId = store.getActiveAccount()?.id ?? null
    const conversationId = decodeURIComponent(referenceMatch[1])
    const messageId = decodeURIComponent(referenceMatch[2])
    const source = await store.getMessage(conversationId, messageId, accountId)
    if (!source) {
      sendJson(response, 404, { error: '引用消息不存在' })
      return true
    }
    const target = await store.getMessageReference(conversationId, messageId, accountId)
    if (!target) {
      sendJson(response, 404, { error: '原消息未保存在当前会话中，无法定位' })
      return true
    }
    const before = url.searchParams.get('before')?.trim() || undefined
    const page = await prepareConversationMessages(conversationId, 200, before, target.id, accountId)
    sendJson(response, 200, { ...page, messageId: target.id })
    return true
  }

  const conversationMatch = url.pathname.match(/^\/api\/conversations\/([^/]+)\/(messages|read)$/)
  if (conversationMatch) {
    const accountId = store.getActiveAccount()?.id ?? null
    const conversationId = decodeURIComponent(conversationMatch[1])
    const action = conversationMatch[2]
    const conversation = await store.getConversation(conversationId, accountId)
    if (!conversation) {
      sendJson(response, 404, { error: '会话不存在' })
      return true
    }
    if (action === 'messages' && request.method === 'GET') {
      const requestedLimit = Number(url.searchParams.get('limit') ?? 200)
      if (!Number.isInteger(requestedLimit) || requestedLimit < 1 || requestedLimit > 200) {
        throw new Error('limit 必须是 1 到 200 之间的整数')
      }
      const before = url.searchParams.get('before')?.trim() || undefined
      sendJson(response, 200, await prepareConversationMessages(
        conversationId,
        requestedLimit,
        before,
        undefined,
        accountId,
      ))
      return true
    }
    if (action === 'messages' && request.method === 'POST') {
      const requestedType = String(url.searchParams.get('type') ?? '')
      const contentType = String(request.headers['content-type'] ?? '')
      const uploadedMediaType = requestedType === 'text' ? 'image' : requestedType
      if (isMediaMessageType(uploadedMediaType) && !contentType.includes('application/json')) {
        const name = safeUploadName(uploadedMediaType, String(url.searchParams.get('filename') ?? ''))
        validateMediaName(uploadedMediaType, name)
        const content = requestedType === 'text' ? String(url.searchParams.get('content') ?? '').trim() : ''
        if (content.length > 2000) throw new Error('消息不能超过 2000 个字符')
        const replyMessageId = String(url.searchParams.get('replyMessageId') ?? '').trim()
        const temporaryPath = await receiveMediaUpload(request, uploadedMediaType, name)
        try {
          sendJson(response, 201, await sendMessage(conversation, {
            type: requestedType as SendMessageInput['type'],
            content,
            media: { type: uploadedMediaType, source: temporaryPath, name, local: true },
            ...(replyMessageId ? {
              reply: { messageId: replyMessageId, quote: url.searchParams.get('quote') === 'true' },
            } : {}),
          }, accountId))
        } finally {
          await unlink(temporaryPath).catch(() => undefined)
        }
        return true
      }

      const payload = await readJson(request)
      const messageType = String(payload.type ?? 'markdown')
      if (!['text', 'markdown'].includes(messageType) && !isMediaMessageType(messageType)) throw new Error('不支持的消息类型')
      const content = String(payload.content ?? '').trim()
      if (content.length > 2000) throw new Error('消息不能超过 2000 个字符')
      const replyValue = payload.reply
      const replyRecord = replyValue && typeof replyValue === 'object' && !Array.isArray(replyValue)
        ? replyValue as Record<string, unknown>
        : undefined
      const replyMessageId = String(replyRecord?.messageId ?? '').trim()
      let media: SendMessageInput['media']
      if (isMediaMessageType(messageType)) {
        const source = validateMediaUrl(messageType, content)
        const name = safeUploadName(messageType, String(payload.name ?? decodeURIComponent(new URL(source).pathname)))
        media = { type: messageType, source, name }
      } else if (messageType === 'text' && String(payload.imageUrl ?? '').trim()) {
        const source = validateMediaUrl('image', String(payload.imageUrl).trim())
        const name = safeUploadName('image', String(payload.imageName ?? decodeURIComponent(new URL(source).pathname)))
        media = { type: 'image', source, name }
      }
      if (!content && !media) throw new Error('消息内容不能为空')
      sendJson(response, 201, await sendMessage(conversation, {
        type: messageType as SendMessageInput['type'],
        content: isMediaMessageType(messageType) ? '' : content,
        ...(media ? { media } : {}),
        ...(replyMessageId ? { reply: { messageId: replyMessageId, quote: replyRecord?.quote === true } } : {}),
      }, accountId))
      return true
    }
    if (action === 'read' && request.method === 'POST') {
      await store.markRead(conversationId, accountId)
      sendJson(response, 200, { ok: true })
      return true
    }
  }

  const messageActionMatch = url.pathname.match(/^\/api\/conversations\/([^/]+)\/messages\/([^/]+)$/)
  if (messageActionMatch && request.method === 'DELETE') {
    const accountId = store.getActiveAccount()?.id ?? null
    const conversationId = decodeURIComponent(messageActionMatch[1])
    const messageId = decodeURIComponent(messageActionMatch[2])
    const conversation = await store.getConversation(conversationId, accountId)
    if (!conversation) {
      sendJson(response, 404, { error: '会话不存在' })
      return true
    }
    sendJson(response, 200, await recallMessage(conversation, messageId, accountId))
    return true
  }

  const userProfileMatch = url.pathname.match(/^\/api\/conversations\/([^/]+)\/user-profile$/)
  if (userProfileMatch && request.method === 'POST') {
    const conversation = await store.getConversation(decodeURIComponent(userProfileMatch[1]))
    if (!conversation) {
      sendJson(response, 404, { error: '会话不存在' })
      return true
    }
    const payload = await readJson(request)
    sendJson(response, 200, await refreshUserProfile(conversation, String(payload.accountId ?? '')))
    return true
  }

  const memberRemoveMatch = url.pathname.match(/^\/api\/conversations\/([^/]+)\/members\/([^/]+)\/remove$/)
  if (memberRemoveMatch && request.method === 'POST') {
    const conversation = await store.getConversation(decodeURIComponent(memberRemoveMatch[1]))
    if (!conversation) {
      sendJson(response, 404, { error: '会话不存在' })
      return true
    }
    const payload = await readJson(request)
    if (payload.confirmed !== true) throw new Error('请先确认移出群聊')
    sendJson(response, 200, await removeGroupMember(conversation, decodeURIComponent(memberRemoveMatch[2]), String(payload.accountId ?? '')))
    return true
  }

  const memberMuteMatch = url.pathname.match(/^\/api\/conversations\/([^/]+)\/members\/([^/]+)\/mute$/)
  if (memberMuteMatch && request.method === 'POST') {
    const accountId = store.getActiveAccount()?.id ?? null
    const conversationId = decodeURIComponent(memberMuteMatch[1])
    const messageId = decodeURIComponent(memberMuteMatch[2])
    const conversation = await store.getConversation(conversationId, accountId)
    if (!conversation) {
      sendJson(response, 404, { error: '会话不存在' })
      return true
    }
    const payload = await readJson(request)
    const durationMinutes = Number(payload.durationMinutes)
    sendJson(response, 200, await setMemberMute(conversation, messageId, durationMinutes, accountId))
    return true
  }

  const botStateMatch = url.pathname.match(/^\/api\/conversations\/([^/]+)\/bot-state$/)
  if (botStateMatch && request.method === 'POST') {
    const accountId = store.getActiveAccount()?.id ?? null
    const conversationId = decodeURIComponent(botStateMatch[1])
    const conversation = await store.getConversation(conversationId, accountId)
    if (!conversation) {
      sendJson(response, 404, { error: '会话不存在' })
      return true
    }
    if (conversation.type !== 'group') {
      sendJson(response, 400, { error: '只有群聊会话支持机器人群内状态' })
      return true
    }
    const details = await getGroupDetails(conversation.targetId, { force: true })
    const updated = await store.updateConversation(conversation.id, details, accountId)
    if (accountId === store.getActiveAccount()?.id) publish('conversation', updated)
    sendJson(response, 200, updated)
    return true
  }
  return false
}

const mimeTypes: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.gif': 'image/gif',
}

async function serveStatic(response: ServerResponse, pathname: string): Promise<void> {
  if (pathname === '/favicon.ico') pathname = '/favicon.svg'
  const requested = pathname === '/' ? 'index.html' : pathname.slice(1)
  const safePath = normalize(requested).replace(/^(\.\.[/\\])+/, '')
  const path = pathname === '/vendor/markdown-it.js'
    ? fileURLToPath(import.meta.resolve('markdown-it/browser'))
    : join(publicDirectory, safePath)
  try {
    const body = await readFile(path)
    response.writeHead(200, {
      'Content-Type': mimeTypes[extname(path)] ?? 'application/octet-stream',
      'Cache-Control': path.endsWith('index.html') ? 'no-cache' : 'public, max-age=3600',
    })
    response.end(body)
  } catch {
    sendJson(response, 404, { error: '资源不存在' })
  }
}

async function serveMedia(response: ServerResponse, pathname: string): Promise<void> {
  const match = pathname.match(/^\/media\/([^/]+)\/([^/]+)$/)
  const accountId = match ? decodeURIComponent(match[1]) : ''
  const filename = match ? decodeURIComponent(match[2]) : ''
  const path = mediaCache.mediaPath(accountId, filename)
  const contentType = mediaCache.contentType(filename)
  if (!path || !contentType) {
    sendJson(response, 404, { error: '媒体资源不存在' })
    return
  }
  try {
    const body = await readFile(path)
    response.writeHead(200, {
      'Content-Type': contentType,
      'Content-Length': body.length,
      'Cache-Control': 'public, max-age=31536000, immutable',
      'X-Content-Type-Options': 'nosniff',
    })
    response.end(body)
  } catch {
    sendJson(response, 404, { error: '媒体资源不存在' })
  }
}

const server = createServer(async (request, response) => {
  try {
    if (shuttingDown) {
      response.setHeader('Connection', 'close')
      sendJson(response, 503, { error: '服务正在关闭' })
      return
    }
    const url = new URL(request.url ?? '/', `http://${request.headers.host ?? 'localhost'}`)
    if (url.pathname.startsWith('/api/')) {
      if (!(await handleApi(request, response, url))) sendJson(response, 404, { error: '接口不存在' })
      return
    }
    if (url.pathname.startsWith('/media/')) {
      await serveMedia(response, url.pathname)
      return
    }
    await serveStatic(response, url.pathname)
  } catch (error) {
    console.error(error)
    sendJson(response, 400, { error: errorMessage(error) })
  }
})

if (!process.connected) process.exit(0)
server.listen(port, host, async () => {
  console.log(`QQ 官方机器人 Web 工作台已启动：http://${host}:${port}`)
  if (shuttingDown || !process.argv.slice(2).includes('--connect')) return
  if (!store.getActiveAccount()) {
    console.warn('[Bot] 未选择机器人，已跳过自动连接。请在工作台扫码登录或配置账号。')
    return
  }
  try {
    await connectBot()
    console.log('[Bot] 已自动连接当前机器人。')
  } catch {
    // connectBot 已更新工作台状态。手动断开或切换账号时，忽略已取消的启动请求。
    if (!shuttingDown && connectionState === 'error') {
      console.warn('[Bot] 自动连接失败，请在工作台查看原因并点击「连接」重试。')
    }
  }
})

function shutdown(): Promise<void> {
  if (shutdownPromise) return shutdownPromise
  shuttingDown = true
  shutdownPromise = (async () => {
    const serverClosed = new Promise<void>((resolve, reject) => {
      server.close((error) => error ? reject(error) : resolve())
    })
    const errors: unknown[] = []
    for (const client of sseClients) {
      try {
        client.shouldKeepAlive = false
        client.end()
      } catch (error) {
        errors.push(error)
      }
    }
    sseClients.clear()
    const results = await Promise.allSettled([
      disconnectBot(),
      serverClosed,
      ...pendingMessages,
      ...forwardCacheRequests.values(),
    ])
    for (const result of results) {
      if (result.status === 'rejected') {
        if (result.reason instanceof AggregateError) errors.push(...result.reason.errors)
        else errors.push(result.reason)
      }
    }
    if (errors.length) throw new AggregateError(errors, '服务关闭失败')
  })()
  return shutdownPromise
}

async function stopService(exitCode: number) {
  if (shuttingDown) return
  try {
    await shutdown()
  } catch (error) {
    const errors = error instanceof AggregateError ? error.errors : [error]
    for (const failure of errors) console.error(`[Shutdown] ${errorMessage(failure)}`)
    if (!exitCode) exitCode = 1
  }
  process.exit(exitCode)
}

for (const signal of ['SIGINT', 'SIGTERM', 'disconnect'] as const) {
  process.on(signal, () => { void stopService(0) })
}
