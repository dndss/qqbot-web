import sdk from 'qq-official-bot'
import type { MediaCache } from './media-cache.ts'
import type { ForwardAttachmentPart, ForwardMessagePart, ForwardNodePart } from './types.ts'
import { imageMetadata, messageElementUrl } from './message-media.ts'

if (typeof sdk.parseForwardMessage !== 'function' || typeof sdk.parseForwardReference !== 'function') {
  throw new Error('当前 qq-official-bot 缺少合并转发接口。请先确认仓库内置 SDK 包含完整的合并转发构建产物，再执行 pnpm update qq-official-bot --save=false。')
}

const MAX_CACHED_IMAGES_PER_FORWARD = 20

function recordValue(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined
}

function optionalString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined
}

function optionalNumber(value: unknown): number | undefined {
  const number = Number(value)
  return Number.isFinite(number) && number >= 0 ? number : undefined
}

function normalizeAttachment(value: unknown): ForwardAttachmentPart | undefined {
  const attachment = recordValue(value)
  if (!attachment) return undefined
  const rawType = optionalString(attachment.raw_type) ?? '文件'
  const rawKind = optionalString(attachment.type)
  const kind = ['image', 'video', 'audio', 'file'].includes(rawKind ?? '')
    ? rawKind as ForwardAttachmentPart['kind']
    : 'file'
  const wavUrl = kind === 'audio' ? messageElementUrl({ url: attachment.voice_wav_url }) : undefined
  const url = optionalString(attachment.url)
  return {
    index: optionalNumber(attachment.index) ?? 0,
    kind,
    rawType,
    ...(optionalString(attachment.file_name) ? { name: optionalString(attachment.file_name) } : {}),
    ...(optionalNumber(attachment.width) !== undefined ? { width: optionalNumber(attachment.width) } : {}),
    ...(optionalNumber(attachment.height) !== undefined ? { height: optionalNumber(attachment.height) } : {}),
    ...(optionalString(attachment.size_text) ? { sizeText: optionalString(attachment.size_text) } : {}),
    ...(url ? { url } : {}),
    ...(kind === 'image' ? imageMetadata(attachment) : {}),
    ...(wavUrl ? { wavUrl } : {}),
    ...(attachment.animated === true ? { animated: true } : {}),
  }
}

function normalizeNode(value: unknown): ForwardNodePart | undefined {
  const node = recordValue(value)
  if (!node) return undefined
  const senderName = optionalString(node.sender_name)
  if (!senderName) return undefined
  const attachments = Array.isArray(node.attachments)
    ? node.attachments.map(normalizeAttachment).filter((item): item is ForwardAttachmentPart => Boolean(item))
    : []
  const children = Array.isArray(node.children)
    ? node.children.map(normalizeNode).filter((item): item is ForwardNodePart => Boolean(item))
    : []
  return {
    index: optionalNumber(node.index) ?? 0,
    senderName,
    content: typeof node.content === 'string' ? node.content : '',
    ...(Array.isArray(node.quotes) && node.quotes.length ? { quotes: node.quotes } : {}),
    ...(attachments.length ? { attachments } : {}),
    ...(children.length ? { children } : {}),
  }
}

export function normalizeForwardData(value: unknown): ForwardMessagePart | undefined {
  const data = recordValue(value)
  if (!data || !Array.isArray(data.nodes)) return undefined
  const title = optionalString(data.title)
  const nodes = data.nodes.map(normalizeNode).filter((item): item is ForwardNodePart => Boolean(item))
  if (!title || !nodes.length) return undefined
  return { type: 'forward', title, nodes }
}

export function parseForwardText(content: string): ForwardMessagePart | undefined {
  return normalizeForwardData(sdk.parseForwardMessage(content))
}

export function forwardAttachments(nodes: ForwardNodePart[]): ForwardAttachmentPart[] {
  return nodes.flatMap((node) => [
    ...(node.attachments ?? []),
    ...forwardAttachments(node.children ?? []),
  ])
}

export function hasUncachedForwardImages(part: ForwardMessagePart): boolean {
  return forwardAttachments(part.nodes).some((attachment) => attachment.kind === 'image' && attachment.url && !attachment.localUrl)
}

export async function cacheForwardImages(
  part: ForwardMessagePart,
  accountId: string,
  mediaCache: MediaCache,
): Promise<ForwardMessagePart> {
  const cached = structuredClone(part)
  const images = forwardAttachments(cached.nodes)
    .filter((attachment) => attachment.kind === 'image' && attachment.url && !attachment.localUrl)
    .slice(0, MAX_CACHED_IMAGES_PER_FORWARD)
  await Promise.all(images.map(async (attachment) => {
    attachment.localUrl = await mediaCache.cacheImage(accountId, attachment.url!)
  }))
  return cached
}
