import { createHash } from 'node:crypto'
import sdk, { type ImageService, type QQImageInfo, type ReferenceMessageNode } from 'qq-official-bot'
import { forwardAttachments } from './forward-message.ts'
import type { ForwardNodePart, StoredMessage } from './types.ts'

const { parseForwardReference, parseImageUrl, parseReferenceMessage } = sdk

export type ImageAlternative =
  | { url: string; source: 'file' | 'content'; sourceMessageId: string }
  | { url: string; source: 'live'; sourceMessageId?: string }

type Image = { url?: string; forwarded: boolean; inline?: boolean }
type Locator = { messageId: string; index: number; timestamp: number; urlHash: string; fileId: string }
type ReadMessage = (path: string, messageId: string) => Promise<StoredMessage | undefined>

// 旧版会丢弃纯图片附件，但下一条嵌套快照可能仍保留原图。只补全展示副本，不推断引用 ID。
function restoreEmptyQuote(original: StoredMessage, reply: StoredMessage, next: StoredMessage) {
  const empty = reply.quotedMessage?.nodes
  const nodes = next.quotedMessage?.nodes
  if (!reply.refMsgIdx || reply.reference || empty?.length !== 1 || empty[0].content.trim() ||
      empty[0].attachments?.length || empty[0].children?.length || empty[0].msg_idx !== reply.refMsgIdx ||
      nodes?.length !== 1 || nodes[0].content.trim() !== reply.content.trim() || !reply.content.trim() ||
      nodes[0].children?.length !== 1) return
  if ([original, reply, next].some(item => item.status === 'recalled' || item.direction !== 'incoming' ||
      item.conversationId !== next.conversationId) || reply.senderId !== next.senderId ||
      next.timestamp - original.timestamp > 60_000) return
  const child = nodes[0].children[0]
  const source = original.parts?.[0]
  if (child.content.trim() || child.attachments?.length !== 1 || child.attachments[0].type !== 'image' ||
      original.parts?.length !== 1 || source?.type !== 'image' || !source.url || source.imageOrigin === 'inline') return
  const file = parseImageUrl(source.url)
  const quoted = parseImageUrl(child.attachments[0].url ?? '')
  if (file && quoted && fileKey(file) === fileKey(quoted)) empty[0].attachments = child.attachments
}

/** 仅补充本次分页返回的副本，旧消息也能参与前端的同图重试。 */
export function enrichPageImages(messages: StoredMessage[], service?: ImageService): void {
  function enrich(image: { url?: string; imageInfo?: QQImageInfo; deliveryUrl?: string; deliverySourceId?: string }, scope: string) {
    if (!image.url) return
    const info = image.imageInfo ?? parseImageUrl(image.url)
    if (!info) return
    image.imageInfo = info
    const preferred = service?.latestImage(image.url, scope)
    if (preferred && preferred.url !== image.url) {
      image.deliveryUrl = preferred.url
      if (preferred.sourceId) image.deliverySourceId = preferred.sourceId
    }
  }
  function enrichQuotes(nodes: ReferenceMessageNode[], scope: string) {
    for (const node of nodes) {
      for (const attachment of node.attachments ?? []) {
        if (attachment.type === 'image') enrich(attachment, scope)
      }
      if (node.children) enrichQuotes(node.children, scope)
    }
  }
  function enrichForwardNodes(nodes: ForwardNodePart[], scope: string) {
    for (const node of nodes) {
      // 旧记录将引用区保存在正文里。只还原分页副本，保留已有的媒体地址和序号。
      if (!node.quotes && node.content) {
        const reference = parseForwardReference(node.content)
        if (reference) Object.assign(node, reference)
      }
      if (node.quotes) enrichQuotes(node.quotes, scope)
      for (const attachment of node.attachments ?? []) {
        if (attachment.kind === 'image') enrich(attachment, scope)
      }
      if (node.children) enrichForwardNodes(node.children, scope)
    }
  }
  for (const [index, message] of messages.entries()) {
    if (message.status === 'recalled') continue
    if (message.reference?.image) enrich(message.reference.image, message.conversationId)
    if (message.direction !== 'incoming') continue
    const snapshot = message.quotedMessage
    // 旧版可能只还原了第一层文字，仍需从原文恢复图片和嵌套引用。
    if (snapshot?.raw && message.rawMessageType === undefined) {
      const parsed = parseReferenceMessage({ message_type: sdk.RawMessageType.Reference, msg_elements: [{ content: snapshot.raw }] })
      if (parsed?.nodes.length && !parsed.raw) {
        message.quotedMessage = snapshot.truncated ? { ...parsed, truncated: true } : parsed
      }
    }
    if (message.quotedMessage) {
      enrichQuotes(message.quotedMessage.nodes, message.conversationId)
      if (index >= 2) restoreEmptyQuote(messages[index - 2], messages[index - 1], message)
    }
    for (const part of message.parts ?? []) {
      if (part.type === 'image' && part.imageOrigin !== 'inline') enrich(part, message.conversationId)
      if (part.type === 'forward') enrichForwardNodes(part.nodes, message.conversationId)
    }
  }
}

/** 图片按渲染顺序编号，包括没有可用 URL 的占位附件。 */
function messageImages(message: StoredMessage): Image[] {
  const images: Image[] = []
  for (const part of message.parts ?? []) {
    if (part.type === 'image') images.push({ url: part.url, forwarded: false, inline: part.imageOrigin === 'inline' })
    if (part.type === 'forward') {
      for (const attachment of forwardAttachments(part.nodes)) {
        if (attachment.kind === 'image') images.push({ url: attachment.url, forwarded: true })
      }
    }
  }
  return images
}

// 一份索引只对应一个账号下的一个会话。协议解析与地址合法性校验由 SDK 完成。
function fileKey(info: QQImageInfo): string {
  return `${info.mediaAppId}:${info.spec}:${info.fileId}`
}

function contentKey(info: QQImageInfo): string | undefined {
  if (info.sha1 && info.size) return `${info.mediaAppId}:${info.spec}:${info.sha1}:${info.size}`
}

function urlHash(url: string): string {
  return createHash('sha256').update(url).digest('base64url')
}

function addLocator(bucket: Map<string, Locator[]>, key: string, locator: Locator): void {
  const items = bucket.get(key)
  if (items) items.push(locator)
  else bucket.set(key, [locator])
}

export class ConversationImageIndex {
  #paths = new Map<string, string>()
  #byFile = new Map<string, Locator[]>()
  #byContent = new Map<string, Locator[]>()

  add(path: string, message: StoredMessage): void {
    if (message.status === 'recalled') return
    const images = messageImages(message)
    if (!images.length) return
    this.#paths.set(message.id, path)
    if (message.direction !== 'incoming') return
    for (const [index, image] of images.entries()) {
      // 转发及内联文本不能向其他消息提供凭证，旧记录缺少来源标记时重新校验 URL。
      if (!image.url || image.forwarded || image.inline) continue
      const info = parseImageUrl(image.url)
      if (!info) continue
      const locator = { messageId: message.id, index, timestamp: message.timestamp, urlHash: urlHash(image.url), fileId: info.fileId }
      addLocator(this.#byFile, fileKey(info), locator)
      const content = contentKey(info)
      if (content) addLocator(this.#byContent, content, locator)
    }
  }

  async alternatives(messageId: string, index: number, read: ReadMessage, service?: ImageService): Promise<ImageAlternative[] | undefined> {
    const path = this.#paths.get(messageId)
    const message = path && await read(path, messageId)
    if (!message || message.status === 'recalled') return
    const images = messageImages(message)
    const target = images[index]
    if (!target) return
    if (message.direction !== 'incoming' || !target.url || target.inline) return []
    const info = parseImageUrl(target.url)
    if (!info) return []

    const file = fileKey(info)
    const content = contentKey(info)
    const original = urlHash(target.url)
    const alternatives: ImageAlternative[] = []
    // 同一个转发包内同一文件可能收到多个完整地址，允许它们互相回退。
    for (const image of images) {
      if (!image.forwarded || !image.url || image.url === target.url) continue
      const candidate = parseImageUrl(image.url)
      if (candidate && fileKey(candidate) === file) {
        alternatives.push({ source: 'file', sourceMessageId: messageId, url: image.url })
        break
      }
    }
    const find = async (locators: Locator[], source: ImageAlternative['source']) => {
      for (const locator of locators.sort((a, b) => b.timestamp - a.timestamp)) {
        if (locator.urlHash === original || (source === 'content' && locator.fileId === info.fileId)) continue
        const path = this.#paths.get(locator.messageId)
        if (!path) continue
        const record = locator.messageId === message.id ? message : await read(path, locator.messageId)
        if (!record || record.status === 'recalled' || record.direction !== 'incoming') continue
        const image = messageImages(record)[locator.index]
        if (!image?.url || image.forwarded || image.inline || urlHash(image.url) !== locator.urlHash) continue
        const candidate = parseImageUrl(image.url)
        if (!candidate) continue
        if (source === 'file' ? fileKey(candidate) !== file
          : fileKey(candidate) === file || contentKey(candidate) !== content) continue
        alternatives.push({ source, sourceMessageId: record.id, url: image.url })
        return
      }
    }
    if (!alternatives.length) await find(this.#byFile.get(file) ?? [], 'file')
    if (content) await find(this.#byContent.get(content) ?? [], 'content')
    // 页面打开后可能收到新凭证。SDK 只对同会话来源返回消息 ID，跨会话无需查另一份历史。
    const live = service?.latestImage(target.url, message.conversationId)
    if (!live || live.url === target.url) return alternatives
    const latest: ImageAlternative = { source: 'live', url: live.url }
    if (live.sourceId) {
      const sourcePath = this.#paths.get(live.sourceId)
      const source = sourcePath && await read(sourcePath, live.sourceId)
      if (!source || source.direction !== 'incoming' || source.status === 'recalled') return alternatives
      latest.sourceMessageId = live.sourceId
    }
    return [latest, ...alternatives.filter(item => item.url !== live.url)].slice(0, 2)
  }
}
