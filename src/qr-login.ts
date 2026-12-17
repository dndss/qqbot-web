import { startQrConnect } from '@tencent-connect/qqbot-connector'
import QRCode from 'qrcode'
import type { BotConfig } from './types.ts'

type QrUpdate = { type: 'qr'; image: string } | { type: 'refreshing' }

export class QrLoginError extends Error {}

// 只把二维码图片交给发起扫码的页面。授权结果直接留在服务端。
export async function waitForQrLogin(
  signal: AbortSignal,
  update: (event: QrUpdate) => void,
  start = startQrConnect,
): Promise<BotConfig> {
  signal.throwIfAborted()
  let stop: (() => void) | undefined
  let revision = 0
  let closed = false
  let onAbort: (() => void) | undefined
  try {
    return await new Promise<BotConfig>((resolve, reject) => {
      onAbort = () => reject(signal.reason)
      signal.addEventListener('abort', onAbort, { once: true })
      stop = start({
        onQrDisplayed(url) {
          if (closed || signal.aborted) return
          const current = ++revision
          // 旧图片可能在二维码过期、授权完成或页面关闭后才生成。
          void QRCode.toDataURL(url, { width: 480, margin: 4 }).then((image) => {
            if (!closed && current === revision) update({ type: 'qr', image })
          }).catch(() => {
            if (!closed && current === revision) reject(new QrLoginError('二维码生成失败，请刷新重试。'))
          })
        },
        onQrExpired() {
          revision++
          if (!closed) update({ type: 'refreshing' })
        },
        onSuccess(credentials) {
          const credential = credentials.length === 1 ? credentials[0] : undefined
          const appid = credential?.appId?.trim()
          const secret = credential?.appSecret?.trim()
          if (!appid || !secret) return reject(new QrLoginError('请在手机 QQ 中选择一个机器人并完成授权。'))
          resolve({ appid, secret })
        },
        onFailure() {
          // 上游错误可能包含任务地址或响应正文。
          reject(new QrLoginError('无法完成 QQ 扫码授权，请检查网络后重试。'))
        },
      }, { displayQrCodeToConsole: false, signal })
    })
  } finally {
    closed = true
    if (onAbort) signal.removeEventListener('abort', onAbort)
    stop?.()
  }
}
