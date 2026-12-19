import { createHash } from 'node:crypto'
import { parseImageUrl, type QQImageInfo } from 'qq-official-bot'
import { forwardAttachments } from './forward-message.ts'
import type { StoredMessage } from './types.ts'

export type ImageAlternative = {
  url: string
  source: 'file' | 'content'
  sourceMessageId: string
}

type Image = { url?: string; forwarded: boolean; inline?: boolean }
type Locator = { messageId: string; index: number; timestamp: number; urlHash: string; fileId: string }
type ReadMessage = (path: string, messageId: string) => Promise<StoredMessage | undefined>

/** 仅补充本次分页返回的副本，旧消息也能参与前端的同图重试。 */
export function enrichPageImages(messages: StoredMessage[]): void {
  function enrich(image: { url?: string; imageInfo?: QQImageInfo }) {
    if (!image.url || image.imageInfo) return
    const info = parseImageUrl(image.url)
    if (info) image.imageInfo = info
  }
  for (const message of messages) {
    if (message.direction !== 'incoming' || message.status === 'recalled') continue
    for (const part of message.parts ?? []) {
      if (part.type === 'image' && part.imageOrigin !== 'inline') enrich(part)
      if (part.type === 'forward') {
        for (const attachment of forwardAttachments(part.nodes)) {
          if (attachment.kind === 'image') enrich(attachment)
        }
      }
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

  async alternatives(messageId: string, index: number, read: ReadMessage): Promise<ImageAlternative[] | undefined> {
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
    return alternatives
  }
}
