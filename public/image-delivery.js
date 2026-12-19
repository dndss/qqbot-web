// A view owns only the images in its current conversation. Keep the same DOM
// nodes across list rebuilds so a new chat message cannot restart a failed load.
const RETRY_DELAY = 5 * 60_000

export function createMessageImages({ api, safeMediaUrl, mediaFallback, missingImages }) {
  const images = new Map()

  function discard(key, entry) {
    images.delete(key)
    entry.request?.abort()
  }

  function clear() {
    for (const [key, entry] of images) discard(key, entry)
  }

  function invalidate(messageId) {
    let visible = false
    for (const [key, entry] of images) {
      // A response still in flight must not reintroduce a withdrawn source.
      if (entry.request) entry.excluded.add(messageId)
      if (entry.id !== messageId && !entry.sources.has(messageId)) continue
      visible ||= entry.node.isConnected
      discard(key, entry)
    }
    return visible
  }

  function observe(message) {
    if (message.direction !== 'incoming' || message.status === 'recalled') return
    const incoming = message.parts?.filter(part => part.type === 'image' && part.imageInfo) || []
    if (!incoming.length) return
    // This is only a hint to end the cooldown. The server rechecks scopes and
    // attachment origins before it can offer any replacement URL.
    for (const entry of images.values()) {
      const old = entry.info
      if (!entry.failedAt || !old) continue
      if (incoming.some(({ imageInfo: next }) => old.mediaAppId === next.mediaAppId && old.spec === next.spec &&
        (old.fileId === next.fileId || (old.sha1 && old.sha1 === next.sha1 && old.size === next.size)))) {
        if (entry.node.isConnected) entry.retry()
        else entry.failedAt = Date.now() - RETRY_DELAY
      }
    }
  }

  function render(container, part, context) {
    const index = context ? context.imageIndex++ : 0
    const { message, accountId } = context || {}
    const key = message && JSON.stringify([accountId, message.conversationId, message.id, index])
    const local = missingImages.has(part.localUrl) ? null : safeMediaUrl(part.localUrl)
    const remote = safeMediaUrl(part.url)
    const previous = images.get(key)
    if (previous) {
      if (previous.local === local && previous.remote === remote) {
        container.append(previous.node)
        if (previous.failedAt && Date.now() - previous.failedAt >= RETRY_DELAY) previous.retry()
        return
      }
      discard(key, previous)
    }
    if (!local && !remote) {
      const unavailable = missingImages.has(part.localUrl) ? '[本地图片已失效]' : '[图片地址无效]'
      container.append(mediaFallback(part.localCopyDisabled ? (part.name || '图片') + '（未保留本地副本）' : unavailable))
      return
    }

    const link = document.createElement('a')
    link.className = 'message-image-link'
    link.target = '_blank'
    link.rel = 'noopener noreferrer'
    const image = document.createElement('img')
    image.className = 'message-image'
    image.alt = part.description || part.name || '消息图片'
    if (part.description) image.title = part.description
    image.loading = 'lazy'
    image.decoding = 'async'
    image.referrerPolicy = 'no-referrer'
    if ([part.width, part.height].every(n => Number.isSafeInteger(n) && n > 0 && n <= 65535)) {
      image.width = part.width
      image.height = part.height
      image.style.width = Math.min(part.width, 360, 420 * part.width / part.height) + 'px'
    }
    link.append(image)
    container.append(link)

    const entry = { id: message?.id, info: part.imageInfo, node: link, retry, local, remote, sources: new Set(), excluded: new Set() }
    if (key) images.set(key, entry)
    const active = () => !key || images.get(key) === entry
    const tried = new Set()
    let candidates

    function show(url) {
      tried.add(url)
      link.href = url
      image.src = url
    }

    function retry() {
      if (!active() || !entry.failedAt) return
      entry.node.replaceWith(link)
      entry.node = link
      entry.failedAt = 0
      entry.sources.clear()
      entry.excluded.clear()
      tried.clear()
      candidates = undefined
      show(remote || local)
    }

    function fail() {
      entry.failedAt = Date.now()
      const note = mediaFallback('图片暂时无法加载')
      const button = document.createElement('button')
      button.type = 'button'
      button.className = 'image-retry'
      button.textContent = '重试'
      button.addEventListener('click', retry)
      note.append(button)
      entry.node = note
      link.replaceWith(note)
    }

    image.addEventListener('error', async () => {
      if (!active() || entry.request || entry.failedAt) return
      if (image.src === local) {
        missingImages.add(part.localUrl)
        entry.local = null
        if (remote && remote !== local) return show(remote)
      }
      if (!accountId || message?.direction !== 'incoming' || part.imageOrigin === 'inline' ||
        !remote || !navigator.onLine) return fail()
      if (!candidates) {
        const params = new URLSearchParams({ accountId })
        const path = '/api/conversations/' + encodeURIComponent(message.conversationId) +
          '/messages/' + encodeURIComponent(message.id) + '/images/' + index + '/alternatives?' + params
        entry.request = new AbortController()
        try {
          const response = await api(path, { signal: entry.request.signal, cache: 'no-store' })
          candidates = Array.isArray(response.alternatives) ? response.alternatives.slice(0, 2) : []
        } catch {
          candidates = []
        } finally {
          entry.request = null
        }
        if (!active()) return
        candidates = candidates.filter(candidate => candidate && !entry.excluded.has(candidate.sourceMessageId))
        for (const candidate of candidates) entry.sources.add(candidate.sourceMessageId)
      }
      while (candidates.length) {
        const candidate = candidates.shift()
        const url = safeMediaUrl(candidate?.url)
        if (url?.startsWith('https:') && !tried.has(url)) return show(url)
      }
      fail()
    })
    show(local || remote)
  }

  window.addEventListener('online', () => {
    for (const entry of images.values()) if (entry.node.isConnected) entry.retry()
  })
  return { render, clear, invalidate, observe }
}
