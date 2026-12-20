import { randomUUID } from 'node:crypto'
import { isUtf8 } from 'node:buffer'
import { createReadStream, createWriteStream } from 'node:fs'
import { mkdir, open, readdir, readFile, rename, unlink, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { ConversationImageIndex, type ImageAlternative } from './image-alternatives.ts'
import type { ImageService } from 'qq-official-bot'
import type {
  AccountRegistry,
  BotAccount,
  BotConfig,
  Conversation,
  PublicBotAccount,
  MessagePage,
  StoredMessage,
  MessageReference,
} from './types.ts'

const EMPTY_REGISTRY: AccountRegistry = { selectedAccountId: null, accounts: [] }
const RECENT_INCOMING_LIMIT = 99
const MAX_HISTORY_WARNINGS = 100
const REFERENCE_DEPTH = 16
const IMAGE_INDEX_LIMIT = 8
type MessageLocation = { path: string; message: StoredMessage }
type MessagePartition = { path: string; conversationId: string }
type MessageIndexes = {
  byId: Map<string, StoredMessage>
  byIdx: Map<string, StoredMessage>
}
const MESSAGE_DATE_FORMATTER = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Asia/Shanghai',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
})

function compareMessages(left: StoredMessage, right: StoredMessage): number {
  return left.timestamp - right.timestamp || left.id.localeCompare(right.id)
}

// 保留原始字节和行尾，更新同一天的其他消息时也能原样写回损坏的行。
async function* historyLines(path: string): AsyncGenerator<Buffer> {
  const pending: Buffer[] = []
  for await (const chunk of createReadStream(path)) {
    let start = 0
    let end: number
    while ((end = chunk.indexOf(10, start)) !== -1) {
      const line = chunk.subarray(start, end + 1)
      if (pending.length) {
        pending.push(line)
        yield Buffer.concat(pending)
        pending.length = 0
      } else {
        yield line
      }
      start = end + 1
    }
    if (start < chunk.length) pending.push(chunk.subarray(start))
  }
  if (pending.length) yield Buffer.concat(pending)
}

function parseHistoryLine(raw: Buffer): StoredMessage | undefined {
  if (!isUtf8(raw)) return
  const line = raw.toString('utf8').trim()
  if (!line) return
  let message: StoredMessage
  try {
    message = JSON.parse(line)
  } catch {
    return
  }
  if (!message || typeof message.id !== 'string' || !message.id) return
  if (typeof message.conversationId !== 'string' || !Number.isFinite(message.timestamp)) return
  if (typeof message.content !== 'string') return
  if (message.parts != null) {
    if (!Array.isArray(message.parts)) return
    if (message.parts.some((part) => !part || typeof part.type !== 'string')) return
  }
  return message
}

function referenceKey(message: StoredMessage): { index: string; allowId: boolean } | undefined {
  if (message.refMsgIdx) return { index: message.refMsgIdx, allowId: false }
  const reply = message.parts?.find((part) => part.type === 'reply' && part.messageId)
  if (reply?.type === 'reply') return { index: reply.messageId, allowId: true }
}

function resolveReference(source: StoredMessage, indexes: MessageIndexes): StoredMessage | undefined {
  const key = referenceKey(source)
  if (!key) return
  const target = indexes.byIdx.get(key.index) ?? (key.allowId ? indexes.byId.get(key.index) : undefined)
  return target?.id !== source.id ? target : undefined
}

function referenceSnapshot(message: StoredMessage, indexes: MessageIndexes, seen: Set<string>): MessageReference | undefined {
  if (seen.size >= REFERENCE_DEPTH) return
  const target = resolveReference(message, indexes)
  if (!target || seen.has(target.id)) return
  seen.add(target.id)
  const image = target.status !== 'recalled' && seen.size === 2 && target.parts?.find(part => part.type === 'image')
  const reference = target.status === 'recalled' ? undefined : referenceSnapshot(target, indexes, seen)
  return {
    id: target.id,
    senderName: target.senderName,
    timestamp: target.timestamp,
    content: target.status === 'recalled' ? '[消息已撤回]' : target.content,
    status: target.status,
    ...(image ? { image: { ...image } } : {}),
    ...(target.status !== 'recalled' && target.quotedMessage ? { quotedMessage: target.quotedMessage } : {}),
    ...(reference ? { reference } : {}),
  }
}

function withReference(message: StoredMessage, indexes: MessageIndexes): StoredMessage {
  const reference = referenceSnapshot(message, indexes, new Set([message.id]))
  return reference ? { ...message, reference } : message
}

export class JsonStore {
  readonly dataDirectory: string
  readonly accountsPath: string
  readonly legacyConfigPath: string
  #registry: AccountRegistry = structuredClone(EMPTY_REGISTRY)
  #recentIncoming = new Set<string>()
  #imageIndexes = new Map<string, ConversationImageIndex>()
  #historyWarnings = new Set<string>()
  #diskQueue: Promise<void> = Promise.resolve()

  constructor(dataDirectory: string) {
    this.dataDirectory = dataDirectory
    this.accountsPath = join(dataDirectory, 'accounts.json')
    this.legacyConfigPath = join(dataDirectory, 'config.json')
  }

  async initialize(): Promise<void> {
    await mkdir(this.dataDirectory, { recursive: true })
    this.#registry = await this.#readJson<AccountRegistry>(this.accountsPath, EMPTY_REGISTRY)
    this.#registry.accounts ??= []
    this.#registry.selectedAccountId ??= null

    let registryChanged = false
    for (const account of this.#registry.accounts) {
      if ('sandbox' in account) {
        delete account.sandbox
        registryChanged = true
      }
    }

    if (this.#registry.accounts.length === 0) {
      const legacyConfig = await this.#readJson<BotConfig | null>(this.legacyConfigPath, null)
      if (legacyConfig?.appid && legacyConfig.secret) {
        const account: BotAccount = {
          id: randomUUID(),
          appid: legacyConfig.appid,
          secret: legacyConfig.secret,
          name: `Bot ${legacyConfig.appid}`,
        }
        this.#registry.accounts.push(account)
        this.#registry.selectedAccountId = account.id
        registryChanged = true
      }
    }

    if (
      this.#registry.selectedAccountId &&
      !this.#registry.accounts.some((account) => account.id === this.#registry.selectedAccountId)
    ) {
      this.#registry.selectedAccountId = this.#registry.accounts[0]?.id ?? null
      registryChanged = true
    }
    if (registryChanged) await this.#writeJson(this.accountsPath, this.#registry)
    this.#recentIncoming.clear()
    this.#imageIndexes.clear()
  }

  getActiveAccount(): BotAccount | null {
    const id = this.#registry.selectedAccountId
    if (!id) return null
    return this.#registry.accounts.find((account) => account.id === id) ?? null
  }

  getAccount(accountId: string): BotAccount | undefined {
    const account = this.#registry.accounts.find((item) => item.id === accountId)
    return account ? structuredClone(account) : undefined
  }

  async getConfig(): Promise<BotConfig | null> {
    const account = this.getActiveAccount()
    if (!account) return null
    return { appid: account.appid, secret: account.secret }
  }

  listAccounts(): PublicBotAccount[] {
    return this.#registry.accounts.map((account) => ({
      id: account.id,
      appid: account.appid,
      name: account.name,
      secretConfigured: Boolean(account.secret),
      selected: account.id === this.#registry.selectedAccountId,
    }))
  }

  async saveAccount({ appid, secret, name }: Omit<BotAccount, 'id'>, accountId?: string): Promise<BotAccount> {
    if (!appid || !secret) throw new Error('AppID 和 Secret 均为必填项')
    return this.#enqueue(async () => {
      const registry = structuredClone(this.#registry)
      const duplicate = registry.accounts.some((account) => account.appid === appid && account.id !== accountId)
      if (duplicate) throw new Error('该 AppID 已存在')

      let account: BotAccount
      if (accountId) {
        const index = registry.accounts.findIndex((item) => item.id === accountId)
        if (index < 0) throw new Error('Bot 账号不存在')
        account = { ...registry.accounts[index], appid, secret, name }
        if (registry.accounts[index].appid !== appid) delete account.avatarUrl
        registry.accounts[index] = account
      } else {
        account = { id: randomUUID(), appid, secret, name }
        registry.accounts.push(account)
      }
      registry.selectedAccountId = account.id
      await this.#saveRegistry(registry)
      return structuredClone(account)
    })
  }

  async updateBotAvatar(accountId: string, appid: string, avatarUrl: string): Promise<boolean> {
    return this.#enqueue(async () => {
      const active = this.getActiveAccount()
      if (!active || active.id !== accountId || active.appid !== appid || active.avatarUrl === avatarUrl) return false
      const accounts = this.#registry.accounts.map(account => account.id === accountId ? { ...account, avatarUrl } : account)
      await this.#saveRegistry({ ...this.#registry, accounts })
      return true
    })
  }

  async selectAccount(accountId: string): Promise<BotAccount> {
    return this.#enqueue(async () => {
      const account = this.#registry.accounts.find((item) => item.id === accountId)
      if (!account) throw new Error('Bot 账号不存在')
      if (this.#registry.selectedAccountId !== accountId) {
        await this.#saveRegistry({ ...this.#registry, selectedAccountId: accountId })
      }
      return structuredClone(account)
    })
  }

  async deleteAccount(accountId: string): Promise<void> {
    await this.#enqueue(async () => {
      const accounts = this.#registry.accounts.filter((item) => item.id !== accountId)
      if (accounts.length === this.#registry.accounts.length) throw new Error('Bot 账号不存在')
      const selectedAccountId = this.#registry.selectedAccountId === accountId
        ? accounts[0]?.id ?? null
        : this.#registry.selectedAccountId
      await this.#saveRegistry({ accounts, selectedAccountId })
    })
  }

  listConversations(): Promise<Conversation[]> {
    return this.#withAccount(async (accountId) => {
      const conversations = await this.#readConversations(accountId)
      return conversations.sort((a, b) => b.updatedAt - a.updatedAt)
    }, [])
  }

  getConversation(id: string, accountId = this.#registry.selectedAccountId): Promise<Conversation | undefined> {
    return this.#withAccount(async (activeId) => {
      const conversations = await this.#readConversations(activeId)
      return conversations.find((item) => item.id === id)
    }, undefined, accountId)
  }

  getMessage(conversationId: string, messageId: string, accountId = this.#registry.selectedAccountId): Promise<StoredMessage | undefined> {
    return this.#withAccount(async (activeId) => {
      const files = await this.#messageFiles(activeId, conversationId)
      return (await this.#findMessages(files, [messageId])).get(messageId)?.message
    }, undefined, accountId)
  }

  getImageAlternatives(
    conversationId: string, messageId: string, index: number, accountId: string, service?: ImageService,
  ): Promise<ImageAlternative[] | undefined> {
    return this.#withAccount(async (activeId) => {
      const files = await this.#messageFiles(activeId, conversationId)
      if (!files.length) return
      let images = this.#imageIndexes.get(conversationId)
      if (!images) {
        // 与写入共用磁盘队列。同一会话首批并发查询只扫描一次，按日逐行读取。
        images = new ConversationImageIndex()
        for (const { path } of files) {
          for await (const message of this.#readMessageFile(path, conversationId)) images.add(path, message)
        }
      }
      this.#imageIndexes.delete(conversationId)
      this.#imageIndexes.set(conversationId, images)
      if (this.#imageIndexes.size > IMAGE_INDEX_LIMIT) this.#imageIndexes.delete(this.#imageIndexes.keys().next().value!)

      // URL 始终从当前会话仍存在的消息读取。只回读目标和候选所在的日期分区。
      const partitions = new Map(files.map((file) => [file.path, file]))
      return images.alternatives(messageId, index, async (path, id) => {
        const file = partitions.get(path)
        if (file) return (await this.#findMessages([file], [id])).get(id)?.message
      }, service)
    }, undefined, accountId)
  }

  getMessageReference(conversationId: string, messageId: string, accountId = this.#registry.selectedAccountId): Promise<StoredMessage | undefined> {
    return this.#withAccount(async (activeId) => {
      const files = await this.#messageFiles(activeId, conversationId)
      const source = (await this.#findMessages(files, [messageId])).get(messageId)?.message
      if (!source) return
      return resolveReference(source, await this.#referenceIndexes(files, [source], 1))
    }, undefined, accountId)
  }

  withMessageReference(message: StoredMessage, accountId = this.#registry.selectedAccountId): Promise<StoredMessage> {
    if (!referenceKey(message)) return Promise.resolve(message)
    return this.#withAccount(async (id) => {
      const files = await this.#messageFiles(id, message.conversationId)
      return withReference(message, await this.#referenceIndexes(files, [message]))
    }, message, accountId)
  }

  async listMessages(conversationId: string, limit = 200): Promise<StoredMessage[]> {
    return (await this.listMessagesPage(conversationId, limit)).messages
  }

  listMessagesPage(
    conversationId: string,
    limit = 200,
    before?: string,
    through?: string,
    accountId = this.#registry.selectedAccountId,
  ): Promise<MessagePage> {
    return this.#withAccount(async (activeId) => {
      const files = await this.#messageFiles(activeId, conversationId)
      const locations = await this.#findMessages(files, [before, through].filter((id): id is string => Boolean(id)))
      const cursor = before ? locations.get(before) : undefined
      if (before && !cursor) throw new Error('消息分页游标已失效，请重新打开会话')
      const target = through ? locations.get(through) : undefined
      if (through && !target) throw new Error('原消息未保存在当前会话中')

      const pageSize = Math.min(Math.max(Number.isInteger(limit) ? limit : 200, 1), 200)
      const latest = await this.#readLatest(files, pageSize + 1, cursor)
      let page = latest.slice(0, pageSize)
      let hasMore = latest.length > pageSize

      if (target && page.length) {
        const earlier = await this.#readLatest(files, 21, target)
        const first = earlier[Math.min(19, earlier.length - 1)] ?? target
        const pageStart = page.at(-1)!
        if (compareMessages(first.message, pageStart.message) < 0) {
          page = page.concat(await this.#readRange(files, first, pageStart))
          hasMore = earlier.length === 21
        }
      }

      const messages = page.reverse().map(({ message }) => message)
      const indexes = await this.#referenceIndexes(files, messages)
      return {
        messages: messages.map((message) => withReference(message, indexes)),
        hasMore,
        nextCursor: hasMore ? messages[0]?.id ?? null : null,
      }
    }, { messages: [], hasMore: false, nextCursor: null }, accountId)
  }

  async addMessage(
    conversation: Conversation,
    message: StoredMessage,
    accountId = this.#registry.selectedAccountId,
  ): Promise<Conversation | undefined> {
    if (!accountId) throw new Error('尚未选择 Bot 账号')
    return this.#withAccount(async (id) => {
      const incoming = message.direction === 'incoming'
      const key = JSON.stringify([conversation.id, message.id])
      if (incoming && this.#recentIncoming.has(key)) return

      const conversations = await this.#readConversations(id)
      const existingIndex = conversations.findIndex((item) => item.id === conversation.id)
      const existing = conversations[existingIndex]
      const directory = this.#messageDirectory(id, existing ?? conversation)
      const files = await this.#messageFilesIn(directory, conversation.id)
      if ((await this.#findMessages(files, [message.id])).size) return

      const nextConversation: Conversation = {
        ...existing,
        ...conversation,
        // 手动刷新的联系人资料独立于消息快照，后续消息不能覆盖它。
        ...(conversation.type === 'private' && existing?.userProfile ? {
          userProfile: existing.userProfile,
          title: existing.userProfile.username || conversation.title,
          avatarUrl: existing.userProfile.avatar || conversation.avatarUrl,
        } : {}),
        unread: (existing?.unread ?? 0) + (incoming ? 1 : 0),
        lastMessage: message.content,
        updatedAt: message.timestamp,
      }
      if (existingIndex >= 0) conversations[existingIndex] = nextConversation
      else conversations.push(nextConversation)

      const path = join(directory, this.#messageDate(message.timestamp) + '.jsonl')
      await this.#appendMessage(path, message, id, conversations)
      this.#imageIndexes.get(conversation.id)?.add(path, message)
      if (incoming) {
        this.#recentIncoming.add(key)
        if (this.#recentIncoming.size > RECENT_INCOMING_LIMIT) {
          this.#recentIncoming.delete(this.#recentIncoming.values().next().value!)
        }
      }
      return nextConversation
    }, undefined, accountId)
  }

  async markRead(conversationId: string, accountId = this.#registry.selectedAccountId): Promise<void> {
    await this.#withAccount(async (activeId) => {
      const conversations = await this.#readConversations(activeId)
      const conversation = conversations.find((item) => item.id === conversationId)
      if (!conversation || conversation.unread === 0) return
      conversation.unread = 0
      await this.#writeJson(this.#conversationsPath(activeId), conversations)
    }, undefined, accountId)
  }

  async updateMessage(
    conversationId: string,
    messageId: string,
    patch: Partial<StoredMessage>,
    accountId = this.#registry.selectedAccountId,
  ): Promise<StoredMessage> {
    if (!accountId) throw new Error('尚未选择 Bot 账号')
    const updated = await this.#withAccount<StoredMessage | undefined>(async (id) => {
      const conversations = await this.#readConversations(id)
      const conversation = conversations.find((item) => item.id === conversationId)
      if (!conversation) throw new Error('消息不存在')
      const files = await this.#messageFilesIn(this.#messageDirectory(id, conversation), conversationId)
      const location = (await this.#findMessages(files, [messageId])).get(messageId)
      if (!location) throw new Error('消息不存在')

      const updated = this.#mergeMessage(location.message, patch)
      const [latest] = updated.content === conversation.lastMessage ? [] : await this.#readLatest(files, 1)
      await this.#rewriteMessages(location.path, new Map([[messageId, updated]]))
      this.#imageIndexes.delete(conversationId)
      if (latest?.message.id === messageId && conversation.lastMessage !== updated.content) {
        conversation.lastMessage = updated.content
        await this.#writeJson(this.#conversationsPath(id), conversations)
      }
      return updated
    }, undefined, accountId)
    if (!updated) throw new Error('尚未选择 Bot 账号')
    return updated
  }

  async updateMessages(
    conversationId: string,
    updates: Array<{ messageId: string; patch: Partial<StoredMessage> }>,
    accountId = this.#registry.selectedAccountId,
  ): Promise<StoredMessage[]> {
    if (!accountId) throw new Error('尚未选择 Bot 账号')
    return this.#withAccount(async (id) => {
      const files = await this.#messageFiles(id, conversationId)
      const locations = await this.#findMessages(files, updates.map((update) => update.messageId))
      const replacements = new Map<string, Map<string, StoredMessage>>()
      const changed: StoredMessage[] = []
      for (const { messageId, patch } of updates) {
        const location = locations.get(messageId)
        if (!location) continue
        const messages = replacements.get(location.path) ?? new Map<string, StoredMessage>()
        const updated = this.#mergeMessage(messages.get(messageId) ?? location.message, patch)
        messages.set(messageId, updated)
        replacements.set(location.path, messages)
        changed.push(updated)
      }
      if (replacements.size) this.#imageIndexes.delete(conversationId)
      for (const [path, messages] of replacements) await this.#rewriteMessages(path, messages)
      return changed
    }, [], accountId)
  }

  async updateConversation(
    id: string,
    patch: Partial<Conversation>,
    accountId = this.#registry.selectedAccountId,
  ): Promise<Conversation> {
    if (!accountId) throw new Error('尚未选择 Bot 账号')
    const updated = await this.#withAccount<Conversation | undefined>(async (activeId) => {
      const conversations = await this.#readConversations(activeId)
      const conversation = conversations.find((item) => item.id === id)
      if (!conversation) throw new Error('会话不存在')
      Object.assign(conversation, patch, { id })
      await this.#writeJson(this.#conversationsPath(activeId), conversations)
      return conversation
    }, undefined, accountId)
    if (!updated) throw new Error('尚未选择 Bot 账号')
    return updated
  }

  async #saveRegistry(registry: AccountRegistry): Promise<void> {
    await this.#writeJson(this.accountsPath, registry)
    if (registry.selectedAccountId !== this.#registry.selectedAccountId) {
      this.#recentIncoming.clear()
      this.#imageIndexes.clear()
    }
    this.#registry = registry
  }

  #withAccount<T>(
    task: (accountId: string) => Promise<T>,
    empty: NoInfer<T>,
    accountId = this.#registry.selectedAccountId,
  ): Promise<T> {
    return this.#enqueue(async () => {
      if (accountId !== this.#registry.selectedAccountId) throw new Error('Bot 账号已切换，请重新操作')
      return accountId ? task(accountId) : empty
    })
  }

  #enqueue<T>(task: () => Promise<T>): Promise<T> {
    // 查询会读取多个文件，和本地写入串行以免读到半条追加记录。
    const result = this.#diskQueue.then(task)
    this.#diskQueue = result.then(() => undefined, () => undefined)
    return result
  }

  #conversationsPath(accountId: string): string {
    return join(this.dataDirectory, 'bots', accountId, 'conversations.json')
  }

  #readConversations(accountId: string): Promise<Conversation[]> {
    return this.#readJson(this.#conversationsPath(accountId), [])
  }

  #messageDirectory(accountId: string, conversation: Conversation): string {
    const category = conversation.type === 'group' ? 'groups' : 'users'
    return join(this.dataDirectory, 'bots', accountId, 'messages', category, 'id_' + encodeURIComponent(conversation.targetId))
  }

  async #messageFiles(accountId: string, conversationId: string): Promise<MessagePartition[]> {
    const conversations = await this.#readConversations(accountId)
    const conversation = conversations.find((item) => item.id === conversationId)
    return conversation ? this.#messageFilesIn(this.#messageDirectory(accountId, conversation), conversationId) : []
  }

  async #messageFilesIn(directory: string, conversationId: string): Promise<MessagePartition[]> {
    try {
      const entries = await readdir(directory, { withFileTypes: true })
      return entries
        .filter((entry) => entry.isFile() && /^\d{4}-\d{2}-\d{2}\.jsonl$/.test(entry.name))
        .map((entry) => entry.name)
        .sort()
        .reverse()
        .map((name) => ({ path: join(directory, name), conversationId }))
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
      throw error
    }
  }

  #messageDate(timestamp: number): string {
    const date = new Date(timestamp)
    if (Number.isNaN(date.getTime())) throw new Error('消息时间无效：' + timestamp)
    const parts = Object.fromEntries(
      MESSAGE_DATE_FORMATTER.formatToParts(date).map((part) => [part.type, part.value]),
    )
    return parts.year + '-' + parts.month + '-' + parts.day
  }

  async *#readMessageFile(path: string, conversationId: string): AsyncGenerator<StoredMessage> {
    let lineNumber = 0
    for await (const raw of historyLines(path)) {
      lineNumber += 1
      const message = parseHistoryLine(raw)
      if (!message) {
        if (!raw.toString('utf8').trim()) continue
        const location = path + ':' + lineNumber
        if (!this.#historyWarnings.has(location) && this.#historyWarnings.size < MAX_HISTORY_WARNINGS) {
          this.#historyWarnings.add(location)
          console.warn('[History] 已跳过异常聊天记录，原始数据保留在 ' + location)
          if (this.#historyWarnings.size === MAX_HISTORY_WARNINGS) console.warn('[History] 异常记录过多，停止逐行提示')
        }
        continue
      }
      if (message.conversationId !== conversationId) continue
      if (message.direction === 'incoming' && !message.senderOpenid && message.senderId !== 'unknown') {
        message.senderOpenid = message.senderId
      }
      yield message
    }
  }

  async #findMessages(files: MessagePartition[], ids: string[]): Promise<Map<string, MessageLocation>> {
    const remaining = new Set(ids)
    const found = new Map<string, MessageLocation>()
    for (const { path, conversationId } of files) {
      if (!remaining.size) break
      for await (const message of this.#readMessageFile(path, conversationId)) {
        if (!remaining.delete(message.id)) continue
        found.set(message.id, { path, message })
        if (!remaining.size) break
      }
    }
    return found
  }

  async #readLatest(files: MessagePartition[], count: number, before?: MessageLocation): Promise<MessageLocation[]> {
    const result: MessageLocation[] = []
    for (const { path, conversationId } of files) {
      if (before && path > before.path) continue
      const remaining = count - result.length
      const batch: StoredMessage[] = []
      for await (const message of this.#readMessageFile(path, conversationId)) {
        if (before && path === before.path && compareMessages(message, before.message) >= 0) continue
        batch.push(message)
        // 网关事件是异步保存的，同一天的行顺序可能和消息时间不同。
        if (batch.length === remaining * 2) {
          batch.sort((a, b) => compareMessages(b, a))
          batch.length = remaining
        }
      }
      batch.sort((a, b) => compareMessages(b, a))
      result.push(...batch.slice(0, remaining).map((message) => ({ path, message })))
      if (result.length === count) break
    }
    return result
  }

  async #readRange(files: MessagePartition[], first: MessageLocation, before: MessageLocation): Promise<MessageLocation[]> {
    const result: MessageLocation[] = []
    for (const { path, conversationId } of files) {
      if (path > before.path || path < first.path) continue
      for await (const message of this.#readMessageFile(path, conversationId)) {
        if (compareMessages(message, first.message) >= 0 && compareMessages(message, before.message) < 0) {
          result.push({ path, message })
        }
      }
    }
    return result.sort((a, b) => compareMessages(b.message, a.message))
  }

  async #referenceIndexes(files: MessagePartition[], sources: StoredMessage[], depth = REFERENCE_DEPTH - 1): Promise<MessageIndexes> {
    const indexes: MessageIndexes = { byId: new Map(), byIdx: new Map() }
    const searchedIndexes = new Set<string>()
    const searchedIds = new Set<string>()
    for (let level = 0; level < depth && sources.length; level += 1) {
      const pendingIndexes = new Set<string>()
      const pendingIds = new Set<string>()
      for (const source of sources) {
        const key = referenceKey(source)
        if (!key) continue
        if (!searchedIndexes.has(key.index)) pendingIndexes.add(key.index)
        if (key.allowId && !searchedIds.has(key.index) && !indexes.byIdx.has(key.index)) pendingIds.add(key.index)
      }
      if (!pendingIndexes.size && !pendingIds.size) break
      for (const key of pendingIndexes) searchedIndexes.add(key)
      for (const key of pendingIds) searchedIds.add(key)

      for (const { path, conversationId } of files) {
        if (!pendingIndexes.size && !pendingIds.size) break
        const matchedIndexes = new Set<string>()
        for await (const message of this.#readMessageFile(path, conversationId)) {
          if (message.msgIdx && pendingIndexes.has(message.msgIdx)) {
            const previous = indexes.byIdx.get(message.msgIdx)
            if (!previous || compareMessages(message, previous) > 0) indexes.byIdx.set(message.msgIdx, message)
            matchedIndexes.add(message.msgIdx)
          }
          if (pendingIds.delete(message.id)) indexes.byId.set(message.id, message)
        }
        for (const index of matchedIndexes) {
          pendingIndexes.delete(index)
          pendingIds.delete(index)
        }
      }
      sources = sources.flatMap((source) => {
        const target = resolveReference(source, indexes)
        return target && target.status !== 'recalled' ? [target] : []
      })
    }
    return indexes
  }

  #mergeMessage(message: StoredMessage, patch: Partial<StoredMessage>): StoredMessage {
    return { ...message, ...patch, id: message.id, conversationId: message.conversationId, timestamp: message.timestamp }
  }

  async #appendMessage(path: string, message: StoredMessage, accountId: string, conversations: Conversation[]): Promise<void> {
    await mkdir(dirname(path), { recursive: true })
    const file = await open(path, 'a+', 0o600)
    try {
      const { size } = await file.stat()
      const tail = Buffer.alloc(1)
      if (size) await file.read(tail, 0, 1, size - 1)
      const separator = size && tail[0] !== 10 ? '\n' : ''
      try {
        await file.appendFile(separator + JSON.stringify(message) + '\n', 'utf8')
        await this.#writeJson(this.#conversationsPath(accountId), conversations)
      } catch (error) {
        try {
          await file.truncate(size)
        } catch (rollbackError) {
          throw new AggregateError([error, rollbackError], '追加消息失败且无法恢复原文件长度')
        }
        throw error
      }
    } finally {
      await file.close()
    }
  }

  async *#updatedLines(path: string, replacements: Map<string, StoredMessage>): AsyncGenerator<Buffer | string> {
    for await (const raw of historyLines(path)) {
      const message = parseHistoryLine(raw)
      const replacement = message && replacements.get(message.id)
      yield replacement && replacement.conversationId === message?.conversationId
        ? JSON.stringify(replacement) + '\n'
        : raw
    }
  }

  async #rewriteMessages(path: string, replacements: Map<string, StoredMessage>): Promise<void> {
    const temporaryPath = path + '.' + randomUUID() + '.tmp'
    try {
      const lines = Readable.from(this.#updatedLines(path, replacements))
      await pipeline(lines, createWriteStream(temporaryPath, { flags: 'wx', mode: 0o600 }))
      await rename(temporaryPath, path)
    } finally {
      await unlink(temporaryPath).catch(() => undefined)
    }
  }

  async #readJson<T>(path: string, fallback: T): Promise<T> {
    try {
      return JSON.parse(await readFile(path, 'utf8')) as T
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return structuredClone(fallback)
      throw error
    }
  }

  async #writeJson(path: string, value: unknown): Promise<void> {
    await mkdir(dirname(path), { recursive: true })
    const temporaryPath = path + '.' + randomUUID() + '.tmp'
    try {
      await writeFile(temporaryPath, JSON.stringify(value, null, 2) + '\n', { encoding: 'utf8', mode: 0o600, flag: 'wx' })
      await rename(temporaryPath, path)
    } finally {
      await unlink(temporaryPath).catch(() => undefined)
    }
  }
}
