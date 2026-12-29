import type { QQImageInfo } from 'qq-official-bot'
import type { MessagePart } from './types.ts'

export function messageElementUrl(data: Record<string, unknown>): string | undefined {
  const value = typeof data.url === 'string'
    ? data.url
    : typeof data.file === 'string'
      ? data.file
      : ''
  if (!value) return undefined
  try {
    const url = new URL(value)
    return ['http:', 'https:'].includes(url.protocol) ? url.href : undefined
  } catch {
    return undefined
  }
}

/** 保留 SDK 提供的尺寸，不为获取尺寸下载图片。内联文本的属性是字符串，不能标为正式附件。 */
export function imageMetadata(data: Record<string, unknown>) {
  const info = data.imageSource !== 'inline' && data.imageinfo == null
    && data.imageInfo && typeof data.imageInfo === 'object' && !Array.isArray(data.imageInfo)
    ? data.imageInfo as QQImageInfo : undefined
  const width = Number(data.width)
  const height = Number(data.height)
  return {
    ...(info ? { imageInfo: info } : {}),
    ...(Number.isSafeInteger(width) && width > 0 ? { width } : {}),
    ...(Number.isSafeInteger(height) && height > 0 ? { height } : {}),
  }
}

/** Consume SDK audio metadata here; attachment classification remains in the SDK. */
export function normalizeMediaPart(type: 'video' | 'audio' | 'file', data: Record<string, unknown>): MessagePart {
  const url = messageElementUrl(data)
  const wavUrl = type === 'audio' ? messageElementUrl({ url: data.voice_wav_url }) : undefined
  const nameValue = data.name ?? data.filename
  const name = typeof nameValue === 'string' && nameValue.trim() ? nameValue.trim() : undefined
  const description = typeof data.description === 'string' && data.description.trim() ? data.description.trim() : undefined
  return {
    type,
    ...(url ? { url } : {}),
    ...(wavUrl ? { wavUrl } : {}),
    ...(name ? { name } : {}),
    ...(description ? { description } : {}),
  }
}
