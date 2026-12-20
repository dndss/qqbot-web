// A view owns only the images in its current conversation. Keep the same DOM
// nodes across list rebuilds so a new chat message cannot restart a failed load.
const RETRY_DELAY = 5 * 60_000

export function createMessageImages({ api, safeMediaUrl, mediaFallback, missingImages }) {
  const images = new Map()
  const invalidated = new Set()

  function discard(key, entry) {
    images.delete(key)
    entry.request?.abort()
  }

  function clear() {
    invalidated.clear()
    for (const [key, entry] of images) discard(key, entry)
  }

  function invalidate(messageId) {
    invalidated.add(messageId)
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

  function observe(message, imageKeyUpdated = false) {
    if (message.direction !== 'incoming' || message.status === 'recalled') return
    const incoming = message.parts?.filter(part => part.type === 'image' && part.imageOrigin !== 'inline' && part.imageInfo) || []
    if (!imageKeyUpdated && !incoming.length) return
    const scene = message.conversationId.split(':', 1)[0]
    // This is only a hint to end the cooldown. The server rechecks scopes and
    // attachment origins before it can offer any replacement URL.
    for (const entry of images.values()) {
      const old = entry.info
      if (!entry.failedAt || !old || entry.scene !== scene) continue
      if (imageKeyUpdated) {
        if (entry.node.isConnected) entry.refresh()
        else entry.failedAt = Date.now() - RETRY_DELAY
        continue
      }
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
    const preferred = (!invalidated.has(part.deliverySourceId) && safeMediaUrl(part.deliveryUrl)) || remote
    const previous = images.get(key)
    if (previous) {
      if (previous.local === local && previous.remote === remote && previous.preferred === preferred &&
          previous.deliverySourceId === part.deliverySourceId) {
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

    const entry = { id: message?.id, info: part.imageInfo, node: link, retry, local, remote, preferred, sources: new Set(), excluded: new Set() }
    entry.scene = message?.conversationId?.split(':', 1)[0]
    entry.refresh = refresh
    entry.deliverySourceId = part.deliverySourceId
    if (preferred !== remote && part.deliverySourceId) entry.sources.add(part.deliverySourceId)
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
      if (!active() || !entry.failedAt || entry.request) return
      entry.node.replaceWith(link)
      entry.node = link
      entry.failedAt = 0
      entry.sources.clear()
      if (preferred !== remote && part.deliverySourceId) entry.sources.add(part.deliverySourceId)
      entry.excluded.clear()
      tried.clear()
      candidates = undefined
      show(preferred || local)
    }

    // A new SDK key may arrive in another chat. Ask only for this image's
    // current candidates, without replaying previously failed downloads.
    async function refresh() {
      if (!active() || !entry.failedAt || entry.request || !canLookup()) return
      const updated = await lookup()
      if (!active() || !entry.failedAt) return
      for (const candidate of updated) {
        const url = safeMediaUrl(candidate.url)
        if (!url?.startsWith('https:') || tried.has(url)) continue
        entry.node.replaceWith(link)
        entry.node = link
        entry.failedAt = 0
        if (candidate.sourceMessageId) entry.sources.add(candidate.sourceMessageId)
        candidates = []
        return show(url)
      }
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

    function canLookup() {
      return accountId && message?.direction === 'incoming' && part.imageOrigin !== 'inline' && remote && navigator.onLine
    }

    async function lookup() {
      const params = new URLSearchParams({ accountId })
      const path = '/api/conversations/' + encodeURIComponent(message.conversationId) +
        '/messages/' + encodeURIComponent(message.id) + '/images/' + index + '/alternatives?' + params
      entry.request = new AbortController()
      try {
        const response = await api(path, { signal: entry.request.signal, cache: 'no-store' })
        const items = Array.isArray(response.alternatives) ? response.alternatives.slice(0, 2) : []
        return items.filter(candidate => candidate && !entry.excluded.has(candidate.sourceMessageId))
      } catch {
        return []
      } finally {
        entry.request = null
      }
    }

    image.addEventListener('error', async () => {
      if (!active() || entry.request || entry.failedAt) return
      if (image.src === local) {
        missingImages.add(part.localUrl)
        entry.local = null
        if (preferred && preferred !== local) return show(preferred)
      }
      if (remote && !tried.has(remote)) return show(remote)
      if (!canLookup()) return fail()
      if (!candidates) {
        candidates = await lookup()
        if (!active()) return
        for (const candidate of candidates) {
          if (candidate.sourceMessageId) entry.sources.add(candidate.sourceMessageId)
        }
      }
      while (candidates.length && tried.size - Number(tried.has(local)) < 3) {
        const candidate = candidates.shift()
        const url = safeMediaUrl(candidate?.url)
        if (url?.startsWith('https:') && !tried.has(url)) return show(url)
      }
      fail()
    })
    show(local || preferred)
  }

  window.addEventListener('online', () => {
    for (const entry of images.values()) if (entry.node.isConnected) entry.retry()
  })
  return { render, clear, invalidate, observe }
}
