async function* loginEvents(accountId, signal) {
  const response = await fetch('/api/qr-login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ accountId }),
    signal,
  })
  if (!response.ok) {
    const body = await response.json().catch(() => ({}))
    throw new Error(body.error || '无法发起扫码登录')
  }

  // 一个网络分块可能包含多条通知，也可能只包含一条通知的一部分。
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader()
  let pending = ''
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      const lines = (pending + value).split('\n')
      pending = lines.pop()
      for (const line of lines) {
        if (line) yield JSON.parse(line)
      }
    }
  } finally {
    reader.releaseLock()
  }
}

export function setupQrLogin(elements, { onSaved, onConnected, showToast }) {
  let active = null

  function reset() {
    active?.abort()
    active = null
    elements.qrImage.removeAttribute('src')
    elements.qrImage.classList.add('hidden')
    elements.qrPlaceholder.classList.remove('hidden')
    elements.qrSettings.classList.remove('failed')
    elements.manualMethod.disabled = false
    elements.refreshQr.disabled = true
    elements.cancelQr.textContent = '取消'
  }

  function showStatus(text, image) {
    elements.qrStatus.textContent = text
    elements.qrImage.classList.toggle('hidden', !image)
    elements.qrPlaceholder.classList.toggle('hidden', Boolean(image))
    if (image) elements.qrImage.src = image
    else elements.qrImage.removeAttribute('src')
  }

  async function start() {
    reset()
    const controller = new AbortController()
    active = controller
    let saved = false
    showStatus('正在获取二维码…')
    try {
      for await (const event of loginEvents(elements.accountIdInput.value, controller.signal)) {
        if (active !== controller || !elements.settingsDialog.open) return
        switch (event.type) {
          case 'qr':
            showStatus('请使用手机 QQ 扫码并确认授权', event.image)
            elements.refreshQr.disabled = false
            break
          case 'refreshing':
            showStatus('二维码已过期，正在自动刷新…')
            elements.refreshQr.disabled = true
            break
          case 'authorized':
            showStatus('授权成功，正在保存账号…')
            elements.refreshQr.disabled = true
            elements.manualMethod.disabled = true
            elements.cancelQr.textContent = '关闭'
            break
          case 'saved':
            saved = true
            onSaved(event.snapshot)
            showStatus('账号已保存，正在连接机器人…')
            break
          case 'connected':
            onConnected(event.status)
            elements.settingsDialog.close()
            showToast('扫码登录成功，机器人已连接')
            return
          case 'error':
            throw new Error(event.message)
        }
      }
      throw new Error('扫码连接已中断，请重试。')
    } catch (error) {
      if (active !== controller || !elements.settingsDialog.open) return
      const message = error instanceof TypeError ? '无法连接工作台，请检查网络后重试。' : error.message
      if (saved) {
        elements.settingsDialog.close()
        showToast(message, true)
        return
      }
      elements.qrSettings.classList.add('failed')
      elements.manualMethod.disabled = false
      elements.refreshQr.disabled = false
      showStatus(message)
    } finally {
      controller.abort()
      if (active === controller) active = null
    }
  }

  function selectMethod(qr) {
    elements.manualSettings.disabled = qr
    elements.manualSettings.classList.toggle('hidden', qr)
    elements.qrSettings.classList.toggle('hidden', !qr)
    elements.manualMethod.setAttribute('aria-pressed', String(!qr))
    elements.qrMethod.setAttribute('aria-pressed', String(qr))
    if (qr) void start()
    else reset()
  }

  elements.manualMethod.addEventListener('click', () => selectMethod(false))
  elements.qrMethod.addEventListener('click', () => {
    if (!elements.manualSettings.disabled) selectMethod(true)
  })
  elements.refreshQr.addEventListener('click', start)
  elements.cancelQr.addEventListener('click', () => elements.settingsDialog.close())
  elements.settingsDialog.addEventListener('close', () => {
    if (elements.settingsDialog.open) return
    reset()
    elements.secretInput.value = ''
  })
  window.addEventListener('pagehide', () => {
    reset()
    elements.settingsDialog.close()
  })
  return selectMethod
}
