import { appendMarkdown } from './markdown.js?v=2'
import { setupQrLogin } from './qr-login.js?v=1'

const state = {
  accounts: [],
  accountGeneration: 0,
  detailRefresh: null,
  announcements: null,
  memberRemovals: new Set(),
  conversations: [],
  selectedId: null,
  messages: [],
  missingImages: new Set(),
  messagesHasMore: false,
  messagesCursor: null,
  loadingOlderMessages: false,
  messageLoadToken: 0,
  referenceNavigationToken: 0,
  locatingReference: false,
  highlightedMessageId: null,
  expandedReferences: new Set(),
  followLatestMessage: true,
  pendingLatestCount: 0,
  status: { state: 'disconnected', error: '', selfId: null },
  query: '',
  conversationFilter: 'all',
  desktopDetailOpen: true,
  replyTarget: null,
  composerFormat: 'text',
  markdownPreviewOpen: false,
  attachmentPreviewUrl: null,
  pendingMediaType: null,
  pendingMediaSource: null,
  uploadMessages: new Map(),
  uploadQueues: new Map(),
  sendShortcut: localStorage.getItem('qqbot-send-shortcut') === 'ctrl-enter' ? 'ctrl-enter' : 'enter',
}

const elements = Object.fromEntries(
  [...document.querySelectorAll('[id]')].map((element) => [element.id.replace(/-([a-z])/g, (_, letter) => letter.toUpperCase()), element]),
)

const phoneLayout = window.matchMedia('(max-width: 760px)')
const overlayDetails = window.matchMedia('(max-width: 1100px)')
const systemTheme = window.matchMedia('(prefers-color-scheme: dark)')
let fileDragDepth = 0
let themePreference
try { themePreference = localStorage.getItem('qqbot-theme') } catch {}

function applyTheme() {
  const dark = themePreference === 'dark' || (!themePreference && systemTheme.matches)
  document.documentElement.dataset.theme = dark ? 'dark' : 'light'
  document.querySelector('meta[name="theme-color"]').content = dark ? '#17212b' : '#ffffff'
  elements.themeToggle.setAttribute('aria-pressed', String(dark))
}

systemTheme.addEventListener('change', applyTheme)
elements.themeToggle.addEventListener('click', () => {
  themePreference = document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark'
  try { localStorage.setItem('qqbot-theme', themePreference) } catch {}
  applyTheme()
})
applyTheme()

// Keep media elements alive across message-list refreshes.
const audioPlayers = new Map()

function resetAudioPlayer(player, keepSource = true) {
  player.audio.pause()
  player.audio.removeAttribute('src')
  player.audio.load()
  if (keepSource) player.audio.src = player.url
  player.stop.disabled = true
  player.error.hidden = true
  player.retry.hidden = true
}

function stopAllAudioPlayers() {
  for (const player of audioPlayers.values()) resetAudioPlayer(player, false)
  audioPlayers.clear()
}

function pruneAudioPlayers() {
  for (const [key, player] of audioPlayers) {
    if (!player.container.isConnected) {
      resetAudioPlayer(player, false)
      audioPlayers.delete(key)
    }
  }
}

function renderAudioPlayer(container, part, context, index) {
  if (!safeMediaUrl(part.wavUrl) || !context?.accountId) {
    const note = document.createElement('span')
    note.className = 'message-audio-note'
    note.textContent = '暂无可播放版本'
    container.append(note)
    return
  }
  const message = context.message
  const params = new URLSearchParams({ accountId: context.accountId, format: 'wav' })
  const url = `/api/conversations/${encodeURIComponent(message.conversationId)}/messages/${encodeURIComponent(message.id)}/audios/${index}/stream?${params}`
  const key = JSON.stringify([context.accountId, message.conversationId, message.id, index])
  let player = audioPlayers.get(key)
  if (player && player.wavUrl !== part.wavUrl) {
    resetAudioPlayer(player, false)
    audioPlayers.delete(key)
    player = undefined
  }
  if (!player) {
    const wrapper = document.createElement('div')
    wrapper.className = 'message-audio'
    const audio = document.createElement('audio')
    audio.controls = true
    audio.preload = 'none'
    audio.src = url
    audio.setAttribute('aria-label', `语音播放器：${part.name || '音频'}`)
    const actions = document.createElement('div')
    actions.className = 'message-audio-actions'
    const stop = document.createElement('button')
    stop.type = 'button'
    stop.textContent = '停止'
    stop.setAttribute('aria-label', '停止语音')
    stop.disabled = true
    const retry = document.createElement('button')
    retry.type = 'button'
    retry.textContent = '重试播放'
    retry.hidden = true
    const error = document.createElement('span')
    error.className = 'message-audio-error'
    error.setAttribute('role', 'status')
    error.textContent = '语音播放失败，可重试或下载 WAV'
    error.hidden = true
    actions.append(stop, retry)
    wrapper.append(audio, actions, error)
    player = { container: wrapper, audio, stop, retry, error, url, wavUrl: part.wavUrl }
    audioPlayers.set(key, player)
    audio.addEventListener('play', () => {
      for (const other of audioPlayers.values()) {
        if (other !== player && (!other.audio.paused || other.audio.currentTime > 0 || other.audio.networkState === HTMLMediaElement.NETWORK_LOADING)) {
          resetAudioPlayer(other)
        }
      }
      stop.disabled = false
      error.hidden = true
      retry.hidden = true
    })
    audio.addEventListener('ended', () => { stop.disabled = true })
    audio.addEventListener('error', () => {
      if (!audio.error || !audio.getAttribute('src')) return
      error.hidden = false
      retry.hidden = false
    })
    stop.addEventListener('click', () => resetAudioPlayer(player))
    retry.addEventListener('click', () => {
      resetAudioPlayer(player)
      void audio.play().catch(() => { error.hidden = false; retry.hidden = false })
    })
  }
  container.append(player.container)
}

window.addEventListener('pagehide', stopAllAudioPlayers)

const typeLabels = {
  private: 'C2C 私聊',
  group: '群聊',
}

const botRoleLabels = {
  member: '普通成员',
  admin: '管理员',
  owner: '群主',
}

const receiveSettingLabels = {
  all: '全部消息',
  only_mention: '仅 @ 机器人',
  mention_and_context: '@ 机器人及上下文',
}

const messageBadgeLabels = {
  bot: 'BOT',
  owner: '群主',
  admin: '管理员',
}

const mediaTypeRules = {
  image: { label: '图片', accept: '.png,.jpg', extensions: ['png', 'jpg'], softLimitMb: 20 },
  video: { label: '视频', accept: '.mp4', extensions: ['mp4'], softLimitMb: 30 },
  audio: { label: '语音', accept: '.silk', extensions: ['silk'], softLimitMb: 20 },
  file: { label: '文件', accept: '', extensions: null, softLimitMb: 200 },
}

const mediaHardLimitBytes = 200 * 1024 * 1024

async function api(path, options = {}) {
  const response = await fetch(path, {
    ...options,
    headers: options.body ? { 'Content-Type': 'application/json', ...options.headers } : options.headers,
  })
  const data = await response.json().catch(() => ({}))
  if (!response.ok) throw new Error(data.error || `请求失败 (${response.status})`)
  return data
}

function formatTime(timestamp) {
  const date = new Date(timestamp)
  const now = new Date()
  if (date.toDateString() === now.toDateString()) {
    return date.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' })
  }
  return date.toLocaleDateString('zh-CN', { month: '2-digit', day: '2-digit' })
}

function avatarText(title) {
  return [...(title || 'Q')][0]?.toUpperCase() || 'Q'
}

function renderAvatar(element, title, avatarUrl) {
  element.replaceChildren()
  if (!avatarUrl) {
    element.textContent = avatarText(title)
    return
  }
  const image = document.createElement('img')
  image.src = avatarUrl
  image.alt = `${title || '用户'}头像`
  image.referrerPolicy = 'no-referrer'
  image.addEventListener('error', () => {
    element.replaceChildren()
    element.textContent = avatarText(title)
  }, { once: true })
  element.append(image)
}

function safeMediaUrl(value) {
  if (typeof value !== 'string' || !value) return null
  try {
    const url = new URL(value, window.location.href)
    return ['http:', 'https:'].includes(url.protocol) ? url.href : null
  } catch {
    return null
  }
}

function mediaFallback(label) {
  const fallback = document.createElement('span')
  fallback.className = 'message-media-fallback'
  fallback.textContent = label
  return fallback
}

function renderForwardAttachment(container, attachment, downloadContext) {
  const item = document.createElement('div')
  item.className = 'forward-attachment'
  if (attachment.kind === 'image') {
    renderMessagePart(item, {
      type: 'image',
      url: attachment.url,
      localUrl: attachment.localUrl,
      name: attachment.name,
    }, downloadContext)
  } else {
    renderMessagePart(item, {
      type: attachment.kind,
      url: attachment.url,
      wavUrl: attachment.wavUrl,
      name: attachment.name || attachment.rawType,
    }, downloadContext)
  }
  const details = [
    attachment.animated ? '动图' : attachment.rawType,
    attachment.width && attachment.height ? `${attachment.width}×${attachment.height}` : '',
    attachment.sizeText || '',
  ].filter(Boolean).join(' · ')
  if (details) {
    const meta = document.createElement('span')
    meta.className = 'forward-attachment-meta'
    meta.textContent = details
    item.append(meta)
  }
  container.append(item)
}

function appendForwardText(container, text) {
  let start = 0
  for (const match of text.matchAll(/https?:\/\/[^\s<>"'，。！？、；]+/gi)) {
    const url = safeMediaUrl(match[0])
    if (!url) continue
    const link = document.createElement('a')
    link.href = url
    link.target = '_blank'
    link.rel = 'noopener noreferrer'
    link.textContent = match[0]
    container.append(text.slice(start, match.index), link)
    start = match.index + match[0].length
  }
  container.append(text.slice(start))
}

function renderForwardNode(container, node, downloadContext, nested = false) {
  const item = document.createElement('article')
  item.className = nested ? 'forward-node nested' : 'forward-node'
  const avatar = document.createElement('span')
  avatar.className = 'message-avatar'
  avatar.setAttribute('aria-hidden', 'true')
  const sender = document.createElement('div')
  sender.className = 'forward-sender'
  sender.textContent = node.senderName || '匿名消息'
  renderAvatar(avatar, sender.textContent)
  let hue = 0
  for (const character of sender.textContent) hue = (hue * 31 + character.codePointAt(0)) % 360
  avatar.style.backgroundColor = `hsl(${hue} 40% 40%)`
  const bubble = document.createElement('div')
  bubble.className = 'forward-bubble'
  if (node.content) {
    const content = document.createElement('div')
    content.className = 'forward-content'
    appendForwardText(content, node.content)
    bubble.append(content)
  }
  for (const attachment of node.attachments || []) renderForwardAttachment(bubble, attachment, downloadContext)
  if (node.children?.length) {
    const label = document.createElement('div')
    label.className = 'forward-child-label'
    label.textContent = `转发的聊天记录 · ${node.children.length} 条`
    bubble.append(label)
  }
  if (!bubble.hasChildNodes()) bubble.textContent = '[空消息]'
  item.append(avatar, sender, bubble)
  container.append(item)
  for (const child of node.children || []) renderForwardNode(container, child, downloadContext, true)
}

function setForwardExpanded(expanded) {
  elements.forwardDialog.classList.toggle('expanded', expanded)
  elements.expandForward.title = expanded ? '还原' : '最大化'
  elements.expandForward.setAttribute('aria-label', elements.expandForward.title)
}

function closeForward() {
  if (!elements.forwardDialog.dataset.messageId) return
  elements.imageLightboxDialog.close()
  elements.forwardDialog.close()
  delete elements.forwardDialog.dataset.messageId
  elements.forwardList.replaceChildren()
  elements.forwardDialogTitle.textContent = ''
  setForwardExpanded(false)
  pruneAudioPlayers()
}

elements.closeForward.addEventListener('click', closeForward)
elements.expandForward.addEventListener('click', () => setForwardExpanded(!elements.forwardDialog.classList.contains('expanded')))
elements.forwardDialog.addEventListener('click', (event) => {
  if (event.target === elements.forwardDialog) closeForward()
})
elements.forwardDialog.addEventListener('close', () => {
  if (!elements.forwardDialog.open) closeForward()
})

function showForward(title, nodes, context) {
  const { message } = context
  elements.forwardDialog.dataset.messageId = message.id
  elements.forwardDialogTitle.textContent = title
  const time = document.createElement('time')
  time.className = 'date-divider'
  time.title = '转发消息接收时间'
  time.textContent = new Date(message.timestamp).toLocaleString('zh-CN', {
    year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false,
  })
  elements.forwardList.replaceChildren(time)
  for (const node of nodes) renderForwardNode(elements.forwardList, node, context)
  elements.forwardDialog.showModal()
  elements.forwardList.scrollTop = 0
}

// 弹窗按需创建媒体控件，先为转发内的音视频预留与服务端一致的下载序号。
function reserveForwardMedia(nodes, context) {
  for (const node of nodes) {
    for (const attachment of node.attachments || []) {
      if (attachment.kind === 'audio') context.audioIndex++
      if (attachment.kind === 'video') context.videoIndex++
    }
    if (node.children) reserveForwardMedia(node.children, context)
  }
}

function renderForwardMessage(container, part, downloadContext) {
  const nodes = part.nodes || []
  const start = { ...downloadContext }
  reserveForwardMedia(nodes, downloadContext)
  const card = document.createElement('button')
  card.type = 'button'
  card.className = 'forward-card'
  card.setAttribute('aria-haspopup', 'dialog')
  const title = document.createElement('strong')
  title.className = 'forward-title'
  title.textContent = part.title || '转发的聊天记录'
  card.append(title)
  for (const node of nodes.slice(0, 4)) {
    const line = document.createElement('span')
    line.className = 'forward-preview'
    const summary = node.content?.trim() || node.attachments?.map((item) => `[${item.rawType || '附件'}]`).join('') ||
      (node.children?.length ? '[聊天记录]' : '[空消息]')
    line.textContent = `${node.senderName || '匿名消息'}：${summary.slice(0, 120)}`
    card.append(line)
  }
  const count = document.createElement('span')
  count.className = 'forward-count'
  count.textContent = `查看${nodes.length}条转发消息`
  card.append(count)
  card.addEventListener('click', () => showForward(title.textContent, nodes, { ...start }))
  container.append(card)
}

function renderMessagePart(container, part, downloadContext) {
  if (!part || typeof part !== 'object') return
  switch (part.type) {
    case 'text':
      container.append(document.createTextNode(String(part.text || '')))
      break
    case 'markdown':
      appendMarkdown(container, String(part.text || ''), { onCommand: insertMarkdownCommand })
      break
    case 'image': {
      const cacheMissing = state.missingImages.has(part.localUrl)
      const localUrl = cacheMissing ? null : safeMediaUrl(part.localUrl)
      const remoteUrl = state.missingImages.has(part.url) ? null : safeMediaUrl(part.url)
      const initialUrl = localUrl || remoteUrl
      if (!initialUrl) {
        container.append(mediaFallback(cacheMissing ? '[本地图片已失效]' : '[图片地址无效]'))
        break
      }
      const link = document.createElement('a')
      link.className = 'message-image-link'
      link.href = initialUrl
      link.target = '_blank'
      link.rel = 'noopener noreferrer'
      const image = document.createElement('img')
      image.className = 'message-image'
      image.src = initialUrl
      image.alt = part.description || part.name || '消息图片'
      if (part.description) image.title = part.description
      image.loading = 'lazy'
      image.decoding = 'async'
      image.referrerPolicy = 'no-referrer'
      let triedRemote = !localUrl || localUrl === remoteUrl
      image.addEventListener('error', () => {
        if (image.isConnected && localUrl && image.src === localUrl) state.missingImages.add(part.localUrl)
        if (!triedRemote && remoteUrl) {
          triedRemote = true
          image.src = remoteUrl
          link.href = remoteUrl
          return
        }
        link.replaceWith(mediaFallback('[图片加载失败]'))
      })
      link.append(image)
      container.append(link)
      break
    }
    case 'face': {
      const id = String(part.id || '')
      const fallbackText = part.text || `[表情${id ? ` ${id}` : ''}]`
      const fallback = () => {
        const label = document.createElement('span')
        label.className = 'message-face-fallback'
        label.textContent = fallbackText
        return label
      }
      const faceUrl = '/qface/apng/' + id + '.png'
      if (!/^\d+$/.test(id) || state.missingImages.has(faceUrl)) {
        container.append(fallback())
        break
      }
      const face = document.createElement('img')
      face.className = 'message-face'
      face.src = faceUrl
      face.alt = fallbackText
      face.title = fallbackText
      face.loading = 'lazy'
      face.decoding = 'async'
      face.addEventListener('error', () => {
        if (face.isConnected) state.missingImages.add(faceUrl)
        face.replaceWith(fallback())
      })
      container.append(face)
      break
    }
    case 'at': {
      const mention = document.createElement('span')
      mention.className = 'message-mention'
      mention.textContent = `@${part.name || (part.userId === 'all' ? '所有人' : part.userId || '用户')}`
      container.append(mention)
      break
    }
    case 'reply': {
      const reply = document.createElement('span')
      reply.className = 'message-reference'
      reply.textContent = part.messageId ? `回复消息 ${part.messageId}` : '回复消息'
      container.append(reply)
      break
    }
    case 'video':
    case 'audio':
    case 'file': {
      const mediaKind = ['video', 'audio'].includes(part.type) ? part.type : undefined
      const mediaIndex = mediaKind && downloadContext ? downloadContext[`${mediaKind}Index`]++ : undefined
      const labels = { video: '视频', audio: '音频', file: '文件' }
      const label = part.name || labels[part.type]
      const url = safeMediaUrl(part.url)
      const wavUrl = part.type === 'audio' ? safeMediaUrl(part.wavUrl) : null
      if (!url && !wavUrl) {
        container.append(mediaFallback(`[${label}]`))
        break
      }
      const appendLink = (sourceUrl, format = 'original') => {
        const link = document.createElement('a')
        link.className = 'message-attachment'
        if (mediaIndex !== undefined && downloadContext.accountId) {
          const message = downloadContext.message
          const params = new URLSearchParams({ accountId: downloadContext.accountId })
          if (format === 'wav') params.set('format', 'wav')
          link.href = `/api/conversations/${encodeURIComponent(message.conversationId)}/messages/${encodeURIComponent(message.id)}/${mediaKind}s/${mediaIndex}/download?${params}`
        } else {
          link.href = sourceUrl
        }
        link.target = '_blank'
        link.rel = 'noopener noreferrer'
        link.referrerPolicy = 'no-referrer'
        link.textContent = format === 'wav' ? '下载 WAV' : `${mediaKind ? '下载' : '打开'}${label}`
        if (format === 'wav') link.title = `WAV 音频副本：${label}`
        container.append(link)
      }
      if (url) appendLink(url)
      if (wavUrl) appendLink(wavUrl, 'wav')
      if (part.type === 'audio') renderAudioPlayer(container, part, downloadContext, mediaIndex)
      break
    }
    case 'forward':
      renderForwardMessage(container, part, downloadContext)
      break
    case 'unsupported':
      container.append(mediaFallback(part.label || '[暂不支持的消息]'))
      break
  }
}

function renderMessageContent(container, message) {
  if (message.status === 'recalled') {
    container.classList.add('recalled')
    container.textContent = '[消息已撤回]'
    return
  }
  if (!Array.isArray(message.parts) || message.parts.length === 0) {
    if (message.direction === 'incoming') appendMarkdown(container, message.content, { onCommand: insertMarkdownCommand })
    else container.textContent = message.content
    return
  }
  container.classList.add('has-rich-content')
  const downloadContext = { message, accountId: state.status.account?.id, videoIndex: 0, audioIndex: 0 }
  let textParts = []
  const flushText = () => {
    if (!textParts.length) return
    appendMarkdown(container, textParts, { onCommand: insertMarkdownCommand, inline: message.parts.some((part) => part.type === 'face') })
    textParts = []
  }
  for (const part of message.parts) {
    if (part.type === 'reply' && (message.refMsgIdx || part.messageId)) continue
    if (message.direction === 'incoming' && ['text', 'markdown', 'at'].includes(part.type)) {
      textParts.push(part)
      continue
    }
    flushText()
    renderMessagePart(container, part, downloadContext)
  }
  flushText()
}

function insertMarkdownCommand(command) {
  const input = elements.messageInput
  const start = input.selectionStart ?? input.value.length
  const end = input.selectionEnd ?? start
  if (input.value.length - (end - start) + command.length > input.maxLength) {
    showToast('输入内容已达到长度限制', true)
    return
  }
  if (state.pendingMediaType && (state.pendingMediaType !== 'image' || state.composerFormat !== 'text')) {
    clearAttachmentFields()
    showToast('已切换到文字输入，媒体附件已移除')
  }
  input.setRangeText(command, start, end, 'end')
  updateComposerMode()
  input.focus()
  input.dispatchEvent(new Event('input', { bubbles: true }))
}

function uploadStatusText(message) {
  switch (message.uploadState) {
    case 'queued': return '等待上传'
    case 'uploading': return '正在上传到腾讯服务器…'
    case 'success': return '发送成功'
    case 'failed': return `发送失败${message.uploadError ? `：${message.uploadError}` : ''}`
    default: return ''
  }
}

function closeContextMenu() {
  elements.contextMenu.classList.add('hidden')
  elements.contextMenu.replaceChildren()
}

function showContextMenu(event, actions, anchor) {
  // 移动端只允许主动点击打开，长按仍使用浏览器的系统菜单。
  if (event.type === 'contextmenu' && (
    event.pointerType === 'touch' || window.matchMedia('(max-width: 760px), (pointer: coarse)').matches
  )) {
    closeContextMenu()
    return
  }
  event.preventDefault()
  event.stopPropagation()
  elements.contextMenu.replaceChildren()
  for (const action of actions) {
    if (!action) {
      const separator = document.createElement('div')
      separator.className = 'context-menu-separator'
      elements.contextMenu.append(separator)
      continue
    }
    const button = document.createElement('button')
    button.type = 'button'
    button.textContent = action.label
    button.disabled = action.disabled === true
    if (action.danger) button.classList.add('danger')
    button.addEventListener('click', async () => {
      closeContextMenu()
      try {
        await action.run()
      } catch (error) {
        showToast(error.message, true)
      }
    })
    elements.contextMenu.append(button)
  }
  elements.contextMenu.classList.remove('hidden')
  const rect = elements.contextMenu.getBoundingClientRect()
  const anchorRect = anchor?.getBoundingClientRect()
  const targetX = anchorRect ? anchorRect.right : event.clientX
  const targetY = anchorRect ? anchorRect.bottom + 4 : event.clientY
  elements.contextMenu.style.left = `${Math.max(6, Math.min(targetX, window.innerWidth - rect.width - 6))}px`
  elements.contextMenu.style.top = `${Math.max(6, Math.min(targetY, window.innerHeight - rect.height - 6))}px`
  elements.contextMenu.querySelector('button:not(:disabled)')?.focus({ preventScroll: true })
}

function selectedMessageText(row) {
  const selection = window.getSelection()
  if (!row || !selection || selection.isCollapsed || !selection.rangeCount) return ''
  const text = selection.toString()
  if (!text.trim()) return ''
  for (let index = 0; index < selection.rangeCount; index += 1) {
    if (selection.getRangeAt(index).intersectsNode(row)) return text
  }
  return ''
}

async function copyMessageText(text, container = document.body) {
  if (!text) throw new Error('没有可复制的内容')
  try {
    if (!navigator.clipboard?.writeText) throw new Error('Clipboard API unavailable')
    await navigator.clipboard.writeText(text)
  } catch {
    // 非安全上下文（例如局域网 HTTP）回退到用户点击触发的复制命令。
    const previousFocus = document.activeElement
    const selection = window.getSelection()
    const ranges = selection ? Array.from({ length: selection.rangeCount }, (_, index) => selection.getRangeAt(index).cloneRange()) : []
    const textarea = document.createElement('textarea')
    textarea.value = text
    textarea.readOnly = true
    textarea.className = 'clipboard-copy-buffer'
    container.append(textarea)
    let copied = false
    try {
      textarea.focus({ preventScroll: true })
      textarea.select()
      textarea.setSelectionRange(0, text.length)
      copied = document.execCommand('copy')
    } finally {
      textarea.remove()
      previousFocus?.focus({ preventScroll: true })
      if (selection) {
        selection.removeAllRanges()
        for (const range of ranges) selection.addRange(range)
      }
    }
    if (!copied) throw new Error('复制失败，请检查浏览器剪贴板权限')
  }
  showToast('已复制')
}

function closeMessageData() {
  if (elements.messageDataDialog.open) elements.messageDataDialog.close()
}

function showMessageData(message) {
  // 查询时附带的引用摘要和上传界面状态不属于历史记录。
  const { reference, uploadState, uploadError, ...record } = message
  elements.messageDataJson.textContent = JSON.stringify(record, null, 2)
  elements.messageDataCopyStatus.textContent = ''
  elements.messageDataDialog.dataset.messageId = message.id
  elements.messageDataDialog.dataset.conversationId = message.conversationId
  if (!elements.messageDataDialog.open) elements.messageDataDialog.showModal()
  elements.messageDataJson.scrollTop = 0
}

elements.closeMessageData.addEventListener('click', closeMessageData)
elements.dismissMessageData.addEventListener('click', closeMessageData)
elements.messageDataDialog.addEventListener('click', (event) => {
  if (event.target === elements.messageDataDialog) closeMessageData()
})
elements.messageDataDialog.addEventListener('close', () => {
  if (elements.messageDataDialog.open) return
  elements.messageDataJson.textContent = ''
  elements.messageDataCopyStatus.textContent = ''
  delete elements.messageDataDialog.dataset.messageId
  delete elements.messageDataDialog.dataset.conversationId
})
elements.copyMessageData.addEventListener('click', async () => {
  const json = elements.messageDataJson.textContent
  try {
    await copyMessageText(json, elements.messageDataDialog)
    if (elements.messageDataDialog.open && elements.messageDataJson.textContent === json) elements.messageDataCopyStatus.textContent = 'JSON 已复制'
  } catch (error) {
    if (elements.messageDataDialog.open && elements.messageDataJson.textContent === json) elements.messageDataCopyStatus.textContent = error.message
  }
})

function renderReplyPreview() {
  const target = state.replyTarget
  elements.replyPreview.classList.toggle('hidden', !target)
  if (!target) return
  elements.replyPreviewLabel.textContent = target.quote
    ? `引用回复 ${target.senderName}`
    : `不引用回复 ${target.senderName}`
  elements.replyPreviewContent.textContent = target.content
}

const composerMenus = [
  { button: elements.attachmentMenuButton, panel: elements.attachmentMenu },
  { button: elements.sendOptionsButton, panel: elements.sendOptionsMenu },
]

function closeComposerMenus() {
  for (const { button, panel } of composerMenus) {
    panel.classList.add('hidden')
    button.setAttribute('aria-expanded', 'false')
  }
}

function getOpenComposerMenu() {
  return composerMenus.find(({ panel }) => !panel.classList.contains('hidden'))
}

function clearAttachmentFields() {
  state.pendingMediaType = null
  state.pendingMediaSource = null
  if (state.attachmentPreviewUrl) URL.revokeObjectURL(state.attachmentPreviewUrl)
  state.attachmentPreviewUrl = null
  elements.attachmentThumb.removeAttribute('src')
  elements.attachmentThumb.classList.add('hidden')
  elements.attachmentIcon.classList.remove('hidden')
  elements.mediaUrl.value = ''
  elements.mediaFile.value = ''
  elements.mediaFileName.textContent = '未选择文件'
  elements.attachmentMeta.textContent = ''
}

function clearAttachment() {
  clearAttachmentFields()
  updateComposerMode()
}

function effectiveMessageType() {
  if (!state.pendingMediaType) return state.composerFormat
  if (state.pendingMediaType === 'image' && state.composerFormat === 'text') return 'text'
  return state.pendingMediaType
}

function renderSendOptions(mentionLocked) {
  for (const button of elements.sendOptionsMenu.querySelectorAll('[data-message-format]')) {
    const format = button.dataset.messageFormat
    const selected = format === state.composerFormat
    button.classList.toggle('selected', selected)
    button.setAttribute('aria-pressed', String(selected))
    button.disabled = mentionLocked && format !== 'markdown'
  }
  for (const button of elements.sendOptionsMenu.querySelectorAll('[data-send-shortcut]')) {
    const selected = button.dataset.sendShortcut === state.sendShortcut
    button.classList.toggle('selected', selected)
    button.setAttribute('aria-pressed', String(selected))
  }
}

function resetComposer(clearText = false) {
  state.replyTarget = null
  if (clearText) {
    state.markdownPreviewOpen = false
    fileDragDepth = 0
    elements.dropOverlay.classList.add('hidden')
    elements.messageInput.value = ''
    elements.messageInput.style.height = 'auto'
    clearAttachmentFields()
  }
  renderReplyPreview()
  closeComposerMenus()
  updateComposerMode()
}

function updateComposerMode() {
  const mentionLocked = /<qqbot-at-user\b[^>]*\bid\s*=\s*["'][^"']+["'][^>]*\/?>/i.test(elements.messageInput.value)
  if (mentionLocked) state.composerFormat = 'markdown'
  const type = effectiveMessageType()
  elements.messageType.value = type
  elements.messageType.disabled = mentionLocked
  const textWithImage = state.pendingMediaType === 'image' && state.composerFormat === 'text'
  const showTextInput = !state.pendingMediaType || textWithImage
  const canPreview = !state.pendingMediaType && state.composerFormat === 'markdown'
  const previewOpen = canPreview && state.markdownPreviewOpen
  const input = elements.messageInput
  elements.markdownPreviewToggle.classList.toggle('hidden', !canPreview)
  elements.markdownPreviewToggle.setAttribute('aria-pressed', String(previewOpen))
  elements.markdownPreviewToggle.textContent = previewOpen ? '关闭 Markdown 预览' : '预览 Markdown'
  elements.markdownPreview.classList.toggle('hidden', !previewOpen)
  if (previewOpen && elements.markdownPreview.dataset.source !== input.value) {
    elements.markdownPreview.replaceChildren()
    if (input.value.trim()) appendMarkdown(elements.markdownPreview, input.value)
    else elements.markdownPreview.textContent = '输入内容后在此预览'
    elements.markdownPreview.dataset.source = input.value
  } else if (!previewOpen && elements.markdownPreview.hasChildNodes()) {
    elements.markdownPreview.replaceChildren()
    delete elements.markdownPreview.dataset.source
  }
  elements.charCounter.classList.toggle('hidden', !showTextInput || input.value.length < input.maxLength * 0.9)
  elements.charCounter.textContent = `${input.value.length}/${input.maxLength}`
  elements.messageInput.classList.toggle('hidden', !showTextInput)
  elements.composerMediaLabel.classList.toggle('hidden', showTextInput)
  elements.mediaInputs.classList.toggle('hidden', !state.pendingMediaType)
  elements.mediaUrlRow.classList.toggle('hidden', state.pendingMediaSource !== 'url')
  elements.attachmentChip.classList.toggle('hidden', state.pendingMediaSource !== 'local' || !elements.mediaFile.files[0])
  elements.sendOptionsButton.classList.toggle('format-markdown', canPreview)
  elements.sendOptionsButton.title = canPreview ? '发送设置 · Markdown' : '发送设置'
  elements.attachmentMenuButton.classList.toggle('has-attachment', Boolean(state.pendingMediaType))
  elements.attachmentMenuButton.disabled = mentionLocked
  if (mentionLocked && getOpenComposerMenu()?.panel === elements.attachmentMenu) closeComposerMenus()
  renderSendOptions(mentionLocked)
  const shortcutLabel = state.sendShortcut === 'enter' ? 'Enter' : 'Ctrl+Enter'

  if (!state.pendingMediaType && state.composerFormat === 'markdown') {
    elements.messageInput.placeholder = '输入 Markdown'
    elements.composerHint.textContent = `${shortcutLabel} 发送`
    return
  }
  if (!state.pendingMediaType) {
    elements.messageInput.placeholder = '输入消息'
    elements.composerHint.textContent = `${shortcutLabel} 发送`
    return
  }
  const rule = mediaTypeRules[state.pendingMediaType]
  elements.mediaFile.accept = rule.accept
  elements.mediaUrlLabel.textContent = `${rule.label} URL`
  if (textWithImage) {
    elements.messageInput.placeholder = '添加图片说明'
    elements.composerHint.textContent = `普通图文 · 图片软限制 ${rule.softLimitMb} MB`
  } else {
    elements.composerMediaLabel.textContent = `${rule.label}消息`
    elements.composerHint.textContent = `${rule.label}软限制 ${rule.softLimitMb} MB，硬限制 200 MB`
  }
}

function validateSelectedFile(file, warnSoft = false, type = state.pendingMediaType) {
  const rule = mediaTypeRules[type]
  if (!rule) throw new Error('请选择媒体消息类型')
  const extension = file.name.split('.').pop()?.toLowerCase() || ''
  if (rule.extensions && !rule.extensions.includes(extension)) {
    throw new Error(`${rule.label}仅支持 ${rule.extensions.join(' / ')} 格式`)
  }
  if (file.size > mediaHardLimitBytes) throw new Error('文件超过 200 MB 硬限制')
  const softLimitBytes = rule.softLimitMb * 1024 * 1024
  if (warnSoft && file.size > softLimitBytes) {
    return window.confirm(`${rule.label}大小超过官方 ${rule.softLimitMb} MB 软限制，仍要选择吗？`)
  }
  return true
}

function showLocalAttachment(file) {
  closeComposerMenus()
  const type = state.pendingMediaType
  elements.mediaFileName.textContent = file.name
  elements.attachmentMeta.textContent = `${mediaTypeRules[type].label} · ${(file.size / 1024 / 1024).toFixed(1)} MB`
  if (state.attachmentPreviewUrl) URL.revokeObjectURL(state.attachmentPreviewUrl)
  state.attachmentPreviewUrl = type === 'image' ? URL.createObjectURL(file) : null
  elements.attachmentThumb.classList.toggle('hidden', !state.attachmentPreviewUrl)
  elements.attachmentIcon.classList.toggle('hidden', Boolean(state.attachmentPreviewUrl))
  if (state.attachmentPreviewUrl) elements.attachmentThumb.src = state.attachmentPreviewUrl
  else elements.attachmentThumb.removeAttribute('src')
  updateComposerMode()
}

function attachTransferredFile(files, imagesOnly = false) {
  if (!state.selectedId || files.length === 0) return
  if (elements.messageType.disabled) {
    showToast('含有 @ 标签的消息不能添加附件', true)
    return
  }
  if (files.length !== 1) {
    showToast('一次可添加一个文件', true)
    return
  }
  const file = files[0]
  const extension = file.name.split('.').pop()?.toLowerCase()
  const type = Object.keys(mediaTypeRules).find((key) => mediaTypeRules[key].extensions?.includes(extension)) ?? 'file'
  if (imagesOnly && type !== 'image') {
    showToast('粘贴图片仅支持 PNG 或 JPG', true)
    return
  }
  try {
    if (!validateSelectedFile(file, true, type)) return
    const transfer = new DataTransfer()
    transfer.items.add(file)
    clearAttachmentFields()
    state.pendingMediaType = type
    state.pendingMediaSource = 'local'
    elements.mediaFile.files = transfer.files
    showLocalAttachment(file)
  } catch (error) {
    showToast(error.message, true)
  }
}

function beginMediaSelection(type, source) {
  closeComposerMenus()
  clearAttachmentFields()
  state.pendingMediaType = type
  state.pendingMediaSource = source
  updateComposerMode()
  if (source === 'url') {
    elements.mediaUrl.focus()
    return
  }
  elements.mediaFile.click()
  window.addEventListener('focus', () => {
    setTimeout(() => {
      if (state.pendingMediaType === type && state.pendingMediaSource === 'local' && !elements.mediaFile.files[0]) {
        clearAttachment()
      }
    }, 250)
  }, { once: true })
}

function selectReplyTarget(message, quote) {
  if (message.status === 'recalled') throw new Error('已撤回的消息不能回复')
  if (quote && !message.msgIdx) throw new Error('该消息没有 msg_idx/ref_idx，无法引用回复')
  state.replyTarget = {
    messageId: message.id,
    quote,
    senderName: message.senderName,
    content: message.content,
  }
  renderReplyPreview()
  elements.messageInput.focus()
}

function insertMention(message) {
  const conversation = state.conversations.find((item) => item.id === state.selectedId)
  if (conversation?.type !== 'group' || message.direction !== 'incoming' || !message.senderOpenid) {
    throw new Error('该消息没有可用的群成员 OpenID')
  }
  const token = `<qqbot-at-user id="${message.senderOpenid}" />`
  const input = elements.messageInput
  const start = input.selectionStart ?? input.value.length
  const end = input.selectionEnd ?? start
  const before = input.value.slice(0, start)
  const after = input.value.slice(end)
  const prefix = before && !/\s$/.test(before) ? ' ' : ''
  const suffix = after && /^\s/.test(after) ? '' : ' '
  const inserted = `${prefix}${token}${suffix}`
  if (before.length + inserted.length + after.length > input.maxLength) throw new Error('输入内容已达到长度限制')
  input.value = `${before}${inserted}${after}`
  if (state.pendingMediaType) {
    clearAttachmentFields()
    showToast('已切换为 Markdown；本地图片请改用 Markdown 图片 URL')
  }
  state.composerFormat = 'markdown'
  const cursor = before.length + inserted.length
  input.focus()
  input.setSelectionRange(cursor, cursor)
  input.dispatchEvent(new Event('input'))
}

async function recallFromMenu(message) {
  if (!state.selectedId) return
  if (!window.confirm('确定撤回这条消息？')) return
  const updated = await api(`/api/conversations/${encodeURIComponent(state.selectedId)}/messages/${encodeURIComponent(message.id)}`, {
    method: 'DELETE',
  })
  state.uploadMessages.get(updated.conversationId)?.delete(updated.id)
  const index = state.messages.findIndex((item) => item.id === updated.id)
  if (index >= 0) state.messages[index] = updated
  await loadConversations()
  renderMessages()
  showToast('消息已撤回')
}

async function muteFromMenu(message, durationMinutes) {
  if (!state.selectedId) return
  const result = await api(`/api/conversations/${encodeURIComponent(state.selectedId)}/members/${encodeURIComponent(message.id)}/mute`, {
    method: 'POST',
    body: JSON.stringify({ durationMinutes }),
  })
  showToast(result.mutedUntil ? `已禁言至 ${formatDateTime(result.mutedUntil)}` : '已解除禁言')
}

function memberRemovalAction(message, conversation) {
  if (conversation?.type !== 'group' || message.direction !== 'incoming' || !message.senderOpenid
    || (message.roles || []).some((role) => role === 'owner' || role === 'admin')
    || message.senderOpenid === conversation.botState?.memberOpenid) return []
  const key = JSON.stringify([state.status.account?.id, conversation.id, message.senderOpenid])
  return [null, {
    label: '移出群聊…', danger: true,
    disabled: state.status.state !== 'connected' || state.memberRemovals.has(key),
    run: () => removeMemberFromMenu(message, conversation, key),
  }]
}

async function removeMemberFromMenu(message, conversation, key) {
  const accountId = state.status.account?.id
  const generation = state.accountGeneration
  if (!accountId || state.selectedId !== conversation.id || state.memberRemovals.has(key)) return
  if (!window.confirm(`确定将“${message.senderName}”移出“${conversation.title}”？\n成员 OpenID：${message.senderOpenid}\n此操作会实际移除群成员，聊天记录会保留。`)) return
  state.memberRemovals.add(key)
  try {
    await api(`/api/conversations/${encodeURIComponent(conversation.id)}/members/${encodeURIComponent(message.id)}/remove`, {
      method: 'POST', body: JSON.stringify({ accountId, confirmed: true }),
    })
    if (state.accountGeneration === generation && state.selectedId === conversation.id) showToast('成员已移出群聊，聊天记录已保留')
  } catch (error) {
    if (state.accountGeneration === generation && state.selectedId === conversation.id) throw error
  } finally {
    state.memberRemovals.delete(key)
  }
}

function openMessageMenu(event, message, anchor, selectedTextBeforeMenu) {
  const row = (anchor || event.currentTarget)?.closest('.message-row')
  // 打开菜单后焦点可能改变选区，必须提前保留选中的文本。
  const selectedText = selectedTextBeforeMenu ?? selectedMessageText(row)
  const actions = [
    { label: '复制选中', disabled: !selectedText, run: () => copyMessageText(selectedText) },
    { label: '复制整条消息', run: () => copyMessageText(message.status === 'recalled' ? '[消息已撤回]' : message.content) },
  ]
  if (message.uploadState && message.uploadState !== 'success') {
    showContextMenu(event, actions, anchor)
    return
  }
  actions.push({ label: '查看消息数据', run: () => {
    const current = state.messages.find((item) => item.id === message.id && item.conversationId === message.conversationId)
    if (!current) throw new Error('消息已不在当前历史记录中，请重新打开会话')
    showMessageData(current)
  } })
  if (message.status !== 'recalled') actions.push(null)
  const conversation = state.conversations.find((item) => item.id === message.conversationId)
  const targetIsManager = (message.roles || []).some((role) => role === 'owner' || role === 'admin')
  const botCanManage = ['owner', 'admin'].includes(conversation?.botState?.memberRole)
  const canRecall = message.direction === 'outgoing'
    || (conversation?.type === 'group' && !targetIsManager && botCanManage)
  if (canRecall && message.status !== 'recalled') {
    actions.push({ label: '撤回', danger: true, run: () => recallFromMenu(message) }, null)
  }
  if (message.status !== 'recalled') {
    actions.push(
      { label: '引用回复', run: () => selectReplyTarget(message, true) },
      { label: '不引用回复', run: () => selectReplyTarget(message, false) },
    )
  }
  const canManageMember = conversation?.type === 'group' && message.direction === 'incoming' && message.senderOpenid
  if (canManageMember) {
    if (actions.length && actions.at(-1) !== null) actions.push(null)
    actions.push(
      { label: `@${message.senderName}`, run: () => insertMention(message) },
      { label: '禁言 10 分钟', run: () => muteFromMenu(message, 10) },
      { label: '禁言 1 小时', run: () => muteFromMenu(message, 60) },
      { label: '禁言 1 天', run: () => muteFromMenu(message, 1440) },
      {
        label: '自定义禁言…',
        run: () => {
          const value = window.prompt('请输入禁言分钟数（1-43200）', '10')
          if (value === null) return
          const minutes = Number(value)
          if (!Number.isInteger(minutes) || minutes < 1 || minutes > 43_200) throw new Error('请输入 1 到 43200 之间的整数')
          return muteFromMenu(message, minutes)
        },
      },
      { label: '解除禁言', run: () => muteFromMenu(message, 0) },
    )
  }
  actions.push(...memberRemovalAction(message, conversation))
  if (actions.length) showContextMenu(event, actions, anchor)
}

function openAvatarMenu(event, message) {
  const conversation = state.conversations.find((item) => item.id === state.selectedId)
  if (conversation?.type !== 'group' || message.direction !== 'incoming' || !message.senderOpenid) return
  showContextMenu(event, [
    { label: `@${message.senderName}`, run: () => insertMention(message) },
    null,
    { label: '禁言 10 分钟', run: () => muteFromMenu(message, 10) },
    { label: '禁言 1 小时', run: () => muteFromMenu(message, 60) },
    { label: '禁言 1 天', run: () => muteFromMenu(message, 1440) },
    {
      label: '自定义禁言…',
      run: () => {
        const value = window.prompt('请输入禁言分钟数（1-43200）', '10')
        if (value === null) return
        const minutes = Number(value)
        if (!Number.isInteger(minutes) || minutes < 1 || minutes > 43_200) throw new Error('请输入 1 到 43200 之间的整数')
        return muteFromMenu(message, minutes)
      },
    },
    { label: '解除禁言', run: () => muteFromMenu(message, 0) },
    ...memberRemovalAction(message, conversation),
  ])
}

function renderStatus() {
  const statusMap = {
    disconnected: ['未连接', '请配置或连接机器人'],
    connecting: ['连接中', '正在连接 QQ 官方网关…'],
    connected: ['已连接', state.status.account?.name || (state.status.selfId ? `Bot ${state.status.selfId}` : '网关连接正常')],
    error: ['连接失败', state.status.error || '请检查配置'],
  }
  const [label, detail] = statusMap[state.status.state]
  elements.statusLabel.textContent = label
  elements.statusDetail.textContent = detail
  elements.statusDot.className = `status-dot ${state.status.state}`
  elements.connectionButton.textContent = state.status.state === 'connected' ? '断开' : '连接'
  elements.connectionButton.disabled = state.status.state === 'connecting'
  elements.sendButton.disabled = state.status.state !== 'connected'
  renderDetailRefreshButton()
}

function renderAccounts() {
  const selected = state.accounts.find((account) => account.selected)
  elements.accountSelect.replaceChildren()
  if (state.accounts.length === 0) {
    const option = document.createElement('option')
    option.value = ''
    option.textContent = '暂无 Bot，请添加'
    elements.accountSelect.append(option)
    elements.accountSelect.disabled = true
    return
  }
  elements.accountSelect.disabled = state.status.state === 'connecting'
  for (const account of state.accounts) {
    const option = document.createElement('option')
    option.value = account.id
    option.textContent = account.name || `Bot ${account.appid}`
    option.selected = account.id === selected?.id
    elements.accountSelect.append(option)
  }
}

function applyAccountSnapshot(snapshot) {
  closeForward()
  state.accountGeneration += 1
  state.detailRefresh = null
  closeMessageData()
  stopAllAudioPlayers()
  state.accounts = snapshot.accounts || []
  state.conversations = snapshot.conversations || []
  state.status = snapshot.status || state.status
  state.selectedId = null
  state.messages = []
  state.missingImages.clear()
  state.messagesHasMore = false
  state.messagesCursor = null
  state.loadingOlderMessages = false
  state.messageLoadToken += 1
  state.referenceNavigationToken += 1
  state.locatingReference = false
  state.highlightedMessageId = null
  state.expandedReferences.clear()
  state.pendingLatestCount = 0
  clearTimeout(focusReferencedMessage.timer)
  setMobileDetailOpen(false)
  if (history.state?.mobileDetailOpen) history.replaceState({ ...history.state, mobileDetailOpen: false }, '')
  resetComposer(true)
  closeContextMenu()
  renderAccounts()
  renderStatus()
  renderConversations()
  renderSelectedConversation()
}

function renderConversations() {
  const query = state.query.toLocaleLowerCase('zh-CN')
  const filter = state.conversationFilter
  const unreadCount = state.conversations.reduce((count, conversation) => count + conversation.unread, 0)
  renderCount(elements.unreadFilterCount, unreadCount)
  const filtered = state.conversations.filter((conversation) => {
    const matchesFilter = filter === 'all' || filter === conversation.type || (filter === 'unread' && conversation.unread > 0)
    return matchesFilter && `${conversation.title} ${conversation.subtitle} ${conversation.lastMessage}`.toLocaleLowerCase('zh-CN').includes(query)
  })
  elements.conversationList.replaceChildren()
  if (filtered.length === 0) {
    const empty = document.createElement('div')
    empty.className = 'list-empty'
    empty.textContent = state.query || filter !== 'all' ? '没有匹配的会话' : '暂无会话\n收到消息后会自动出现'
    elements.conversationList.append(empty)
    return
  }
  for (const conversation of filtered) {
    const button = document.createElement('button')
    button.type = 'button'
    button.className = 'conversation-item'
    const isCurrent = conversation.id === state.selectedId
    button.classList.toggle('active', isCurrent)
    button.classList.toggle('has-unread', conversation.unread > 0)
    if (isCurrent) button.setAttribute('aria-current', 'true')
    button.addEventListener('click', () => selectConversation(conversation.id))

    const avatar = document.createElement('span')
    avatar.className = `conversation-avatar ${conversation.type}`
    renderAvatar(avatar, conversation.title, conversation.avatarUrl)
    const content = document.createElement('span')
    content.className = 'conversation-content'
    const top = document.createElement('span')
    top.className = 'conversation-top'
    const title = document.createElement('strong')
    title.textContent = conversation.title
    const time = document.createElement('time')
    time.textContent = formatTime(conversation.updatedAt)
    top.append(title, time)
    const preview = document.createElement('span')
    preview.className = 'conversation-preview'
    preview.textContent = conversation.lastMessage
    content.append(top, preview)
    button.append(avatar, content)
    if (conversation.unread > 0) {
      const unread = document.createElement('span')
      unread.className = 'unread-badge'
      unread.textContent = conversation.unread > 99 ? '99+' : String(conversation.unread)
      button.append(unread)
    }
    elements.conversationList.append(button)
  }
}

function renderCount(element, count) {
  element.textContent = count > 99 ? '99+' : String(count)
  element.classList.toggle('hidden', count === 0)
}

function isMessageListNearBottom(threshold = 80) {
  const list = elements.messageList
  return list.scrollHeight - list.clientHeight - list.scrollTop <= threshold
}

function isChatVisible() {
  return !phoneLayout.matches || document.body.classList.contains('mobile-chat-open')
}

function updateScrollBottomButton() {
  const nearBottom = isMessageListNearBottom()
  if (nearBottom) state.pendingLatestCount = 0
  elements.scrollBottomButton.classList.toggle('hidden', nearBottom || !state.selectedId)
  renderCount(elements.scrollBottomBadge, state.pendingLatestCount)
  elements.scrollBottomButton.setAttribute('aria-label',
    state.pendingLatestCount ? `回到底部，${state.pendingLatestCount} 条新消息` : '回到底部')
}

function updateMessageHistoryStatus() {
  const status = elements.messageList.querySelector('.message-history-status')
  if (!status) return
  status.textContent = state.loadingOlderMessages ? '正在加载更早消息…' : '继续上滑加载更早消息'
  status.classList.toggle('loading', state.loadingOlderMessages)
}

function messageReferenceIndexes() {
  return {
    byId: new Map(state.messages.map((message) => [message.id, message])),
    byIdx: new Map(state.messages.filter((message) => message.msgIdx).map((message) => [message.msgIdx, message])),
  }
}

function findReferencedMessage(message, indexes = messageReferenceIndexes()) {
  const replyId = message.parts?.find((part) => part.type === 'reply' && part.messageId)?.messageId
  const target = message.refMsgIdx
    ? indexes.byIdx.get(message.refMsgIdx)
    : indexes.byIdx.get(replyId) || indexes.byId.get(replyId)
  return target?.id !== message.id ? target : undefined
}

function renderReferenceContents(container, message) {
  renderReferenceSnapshot(container, message.quotedMessage)
  if (!container.childElementCount && (message.refMsgIdx || message.parts?.some((part) => part.type === 'reply'))) {
    const missing = document.createElement('div')
    missing.className = 'message-quote-content'
    missing.textContent = '原消息未保存在当前会话中'
    container.append(missing)
  }
}

function renderReferenceSnapshot(container, snapshot, depth = 0) {
  if (!snapshot || depth >= 16) return
  for (const value of snapshot.nodes || []) {
    const node = document.createElement('div')
    node.className = 'message-quote-node'
    const content = document.createElement('div')
    content.className = 'message-quote-content'
    content.textContent = value.content
    node.append(content)
    if (value.children?.length) {
      const children = document.createElement('div')
      children.className = 'message-quote-children'
      renderReferenceSnapshot(children, { nodes: value.children }, depth + 1)
      node.append(children)
    }
    container.append(node)
  }
  if (snapshot.raw) {
    const raw = document.createElement('div')
    raw.className = 'message-quote-content'
    raw.textContent = snapshot.raw
    container.append(raw)
  }
  if (snapshot.truncated) {
    const note = document.createElement('div')
    note.className = 'message-quote-note'
    note.textContent = '引用内容过长，仅展示部分'
    container.append(note)
  }
}

function renderMessageReference(stack, message, indexes) {
  const quoted = findReferencedMessage(message, indexes) || message.reference
  if (quoted) {
    const preview = document.createElement('button')
    preview.type = 'button'
    preview.className = 'message-quote message-quote-preview message-quote-linked'
    preview.textContent = `${quoted.senderName}：${quoted.status === 'recalled' ? '[消息已撤回]' : quoted.content}`
    preview.title = '定位原消息'
    preview.addEventListener('click', () => void locateReferencedMessage(message, preview))
    stack.append(preview)
    return
  }
  const details = document.createElement('details')
  details.className = 'message-quote'
  details.open = state.expandedReferences.has(message.id)
  const summary = document.createElement('summary')
  summary.className = 'message-quote-preview'
  summary.textContent = '引用消息'
  const contents = document.createElement('div')
  contents.className = 'message-quote-details'
  details.append(summary, contents)
  const populate = () => {
    if (!contents.childElementCount) renderReferenceContents(contents, message)
  }
  if (details.open) populate()
  details.addEventListener('toggle', () => {
    if (details.open) {
      state.expandedReferences.add(message.id)
      populate()
    } else {
      state.expandedReferences.delete(message.id)
    }
  })
  stack.append(details)
}

function focusReferencedMessage(messageId) {
  const row = [...elements.messageList.querySelectorAll('.message-row')]
    .find((item) => item.dataset.messageId === messageId)
  if (!row) return
  state.followLatestMessage = false
  state.highlightedMessageId = messageId
  elements.messageList.querySelectorAll('.message-highlighted')
    .forEach((item) => item.classList.remove('message-highlighted'))
  row.classList.add('message-highlighted')
  row.tabIndex = -1
  row.focus({ preventScroll: true })
  const list = elements.messageList
  const top = list.scrollTop + row.getBoundingClientRect().top - list.getBoundingClientRect().top
  list.scrollTo({ top: Math.max(0, top - (list.clientHeight - row.clientHeight) / 2), behavior: 'instant' })
  clearTimeout(focusReferencedMessage.timer)
  focusReferencedMessage.timer = setTimeout(() => {
    state.highlightedMessageId = null
    elements.messageList.querySelectorAll('.message-highlighted')
      .forEach((item) => item.classList.remove('message-highlighted'))
  }, 2400)
}

async function locateReferencedMessage(message, preview) {
  const conversationId = state.selectedId
  if (message.conversationId !== conversationId) return
  const navigationToken = ++state.referenceNavigationToken
  const loadToken = state.messageLoadToken
  const isCurrent = () => state.selectedId === conversationId
    && state.messageLoadToken === loadToken && state.referenceNavigationToken === navigationToken
  const loaded = findReferencedMessage(message)
  if (loaded) {
    state.locatingReference = false
    focusReferencedMessage(loaded.id)
    return
  }
  state.locatingReference = true
  preview.disabled = true
  preview.setAttribute('aria-busy', 'true')
  try {
    const params = new URLSearchParams()
    if (state.messagesCursor) params.set('before', state.messagesCursor)
    const page = await api(`/api/conversations/${encodeURIComponent(conversationId)}/messages/${encodeURIComponent(message.id)}/reference?${params}`)
    if (!isCurrent()) return
    // 失效正在进行的旧分页请求，防止它覆盖定位后更新的历史游标。
    state.messageLoadToken += 1
    const existingIds = new Set(state.messages.map((item) => item.id))
    state.messages = [...page.messages.filter((item) => !existingIds.has(item.id)), ...state.messages]
    applyMessagePageInfo(page)
    state.loadingOlderMessages = false
    state.highlightedMessageId = page.messageId
    renderMessages({ stickToBottom: false, scrollToMessageId: page.messageId })
  } catch (error) {
    if (isCurrent()) showToast(error.message, true)
  } finally {
    if (state.referenceNavigationToken === navigationToken) state.locatingReference = false
    preview.disabled = false
    preview.removeAttribute('aria-busy')
  }
}

function renderMessages(options = {}) {
  const forwardId = elements.forwardDialog.dataset.messageId
  if (forwardId && !state.messages.some((message) => message.id === forwardId && message.status !== 'recalled')) closeForward()
  const loadToken = state.messageLoadToken
  const referenceIndexes = messageReferenceIndexes()
  const previousScrollTop = options.previousScrollTop ?? elements.messageList.scrollTop
  const previousScrollHeight = options.previousScrollHeight ?? elements.messageList.scrollHeight
  if (typeof options.stickToBottom === 'boolean') state.followLatestMessage = options.stickToBottom
  elements.messageList.replaceChildren()
  if (state.messagesHasMore || state.loadingOlderMessages) {
    const historyStatus = document.createElement('div')
    historyStatus.className = `message-history-status ${state.loadingOlderMessages ? 'loading' : ''}`
    historyStatus.textContent = state.loadingOlderMessages ? '正在加载更早消息…' : '继续上滑加载更早消息'
    elements.messageList.append(historyStatus)
  }
  let lastDate = ''
  for (const message of state.messages) {
    const dateLabel = new Date(message.timestamp).toLocaleDateString('zh-CN')
    if (dateLabel !== lastDate) {
      const divider = document.createElement('div')
      divider.className = 'date-divider'
      divider.textContent = dateLabel
      elements.messageList.append(divider)
      lastDate = dateLabel
    }
    const row = document.createElement('div')
    row.className = `message-row ${message.direction}`
    if (message.id === state.highlightedMessageId) row.classList.add('message-highlighted')
    row.dataset.messageId = message.id
    const avatar = document.createElement('span')
    avatar.className = 'message-avatar'
    renderAvatar(avatar, message.direction === 'outgoing' ? 'Q' : message.senderName, message.direction === 'incoming' ? message.avatarUrl : undefined)
    avatar.addEventListener('contextmenu', (event) => openAvatarMenu(event, message))
    const stack = document.createElement('div')
    stack.className = 'message-stack'
    const meta = document.createElement('div')
    meta.className = 'message-meta'
    const sender = document.createElement('span')
    sender.className = 'message-sender'
    sender.textContent = message.senderName
    meta.append(sender)
    for (const badgeName of getMessageBadges(message)) {
      const badge = document.createElement('span')
      badge.className = `sender-badge ${badgeName}`
      badge.textContent = messageBadgeLabels[badgeName]
      meta.append(badge)
    }
    const time = document.createElement('time')
    time.textContent = formatTime(message.timestamp)
    meta.append(time)
    const moreButton = document.createElement('button')
    moreButton.type = 'button'
    moreButton.className = 'message-more-button'
    moreButton.setAttribute('aria-label', `操作 ${message.senderName} 的消息`)
    moreButton.title = '消息操作'
    moreButton.textContent = '…'
    let selectedTextBeforeMenu
    moreButton.addEventListener('pointerdown', () => {
      selectedTextBeforeMenu = selectedMessageText(row)
    })
    moreButton.addEventListener('pointercancel', () => { selectedTextBeforeMenu = undefined })
    moreButton.addEventListener('click', (event) => {
      const selectedText = event.detail ? selectedTextBeforeMenu : undefined
      selectedTextBeforeMenu = undefined
      openMessageMenu(event, message, moreButton, selectedText)
    })
    meta.append(moreButton)
    const bubble = document.createElement('div')
    bubble.className = 'message-bubble'
    renderMessageContent(bubble, message)
    bubble.addEventListener('contextmenu', (event) => openMessageMenu(event, message))
    stack.append(meta)
    const replyId = message.parts?.find((part) => part.type === 'reply' && part.messageId)?.messageId
    if ((message.refMsgIdx || replyId || message.quotedMessage || message.reference) && message.status !== 'recalled') {
      renderMessageReference(stack, message, referenceIndexes)
    }
    stack.append(bubble)
    const uploadStatus = uploadStatusText(message)
    if (uploadStatus) {
      const status = document.createElement('div')
      status.className = `message-upload-status ${message.uploadState}`
      status.setAttribute('role', 'status')
      status.textContent = uploadStatus
      stack.append(status)
    }
    row.append(avatar, stack)
    elements.messageList.append(row)
  }
  pruneAudioPlayers()
  requestAnimationFrame(() => {
    if (state.messageLoadToken !== loadToken) return
    if (options.scrollToMessageId) {
      focusReferencedMessage(options.scrollToMessageId)
    } else if (options.stickToBottom) {
      elements.messageList.scrollTop = elements.messageList.scrollHeight
    } else if (options.preservePrepend) {
      elements.messageList.scrollTop = previousScrollTop + elements.messageList.scrollHeight - previousScrollHeight
    } else {
      elements.messageList.scrollTop = previousScrollTop
    }
    updateScrollBottomButton()
  })
}

function conversationUploadMessages(conversationId) {
  let messages = state.uploadMessages.get(conversationId)
  if (!messages) {
    messages = new Map()
    state.uploadMessages.set(conversationId, messages)
  }
  return messages
}

function mergeUploadMessages(conversationId, messages) {
  const merged = [...messages]
  const indexes = new Map(merged.map((message, index) => [message.id, index]))
  for (const uploadMessage of state.uploadMessages.get(conversationId)?.values() || []) {
    const index = indexes.get(uploadMessage.id)
    if (index === undefined) {
      indexes.set(uploadMessage.id, merged.length)
      merged.push(uploadMessage)
    } else {
      merged[index] = uploadMessage.uploadState === 'success'
        ? { ...merged[index], uploadState: 'success' }
        : { ...merged[index], ...uploadMessage }
    }
  }
  return merged.sort((left, right) => left.timestamp - right.timestamp)
}

function addUploadMessage(message) {
  conversationUploadMessages(message.conversationId).set(message.id, message)
  if (state.selectedId !== message.conversationId) return
  state.messages.push(message)
  state.messages.sort((left, right) => left.timestamp - right.timestamp)
  renderMessages({ stickToBottom: true })
}

function updateUploadMessage(conversationId, messageId, patch) {
  const messages = conversationUploadMessages(conversationId)
  const current = messages.get(messageId)
  if (!current) return
  const updated = { ...current, ...patch }
  messages.set(messageId, updated)
  if (state.selectedId !== conversationId) return
  const index = state.messages.findIndex((message) => message.id === messageId)
  if (index >= 0) state.messages[index] = updated
  renderMessages()
}

function completeUploadMessage(conversationId, temporaryId, message) {
  const messages = conversationUploadMessages(conversationId)
  messages.delete(temporaryId)
  const completed = { ...message, uploadState: 'success' }
  messages.set(completed.id, completed)
  if (state.selectedId !== conversationId) return
  state.messages = state.messages.filter((item) => item.id !== temporaryId && item.id !== completed.id)
  state.messages.push(completed)
  state.messages.sort((left, right) => left.timestamp - right.timestamp)
  renderMessages({ stickToBottom: state.followLatestMessage })
}

async function sendQueuedUpload(task) {
  try {
    updateUploadMessage(task.conversationId, task.temporaryId, { uploadState: 'uploading' })
    const message = await api(task.endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/octet-stream' },
      body: task.file,
    })
    completeUploadMessage(task.conversationId, task.temporaryId, message)
    void loadConversations().catch((error) => showToast(error.message, true))
  } catch (error) {
    const errorMessage = error?.message || String(error)
    updateUploadMessage(task.conversationId, task.temporaryId, {
      status: 'failed',
      uploadState: 'failed',
      uploadError: errorMessage,
    })
    showToast(`${task.conversationTitle}发送失败：${errorMessage}`, true)
  }
}

function enqueueUpload(task) {
  const previous = state.uploadQueues.get(task.conversationId) || Promise.resolve()
  const queued = previous.catch(() => undefined).then(() => sendQueuedUpload(task))
  state.uploadQueues.set(task.conversationId, queued)
  void queued.then(() => {
    if (state.uploadQueues.get(task.conversationId) === queued) state.uploadQueues.delete(task.conversationId)
  })
}

function getMessageBadges(message) {
  const badges = new Set()
  const conversation = state.conversations.find((item) => item.id === message.conversationId)
  if (message.direction === 'outgoing') {
    badges.add('bot')
    if (conversation?.type === 'group' && ['owner', 'admin'].includes(conversation.botState?.memberRole)) {
      badges.add(conversation.botState.memberRole)
    }
  } else {
    for (const role of message.roles || []) {
      if (role === 'owner' || role === 'admin') badges.add(role)
    }
  }
  return [...badges]
}

function renderSelectedConversation() {
  const conversation = state.conversations.find((item) => item.id === state.selectedId)
  if (state.announcements && state.announcements.conversationId !== conversation?.id) closeAnnouncements()
  const hasConversation = Boolean(conversation)
  elements.emptyState.classList.toggle('hidden', hasConversation)
  elements.chatView.classList.toggle('hidden', !hasConversation)
  syncDetailPanel()
  if (!conversation) {
    closeForward()
    stopAllAudioPlayers()
    elements.imageLightboxDialog.close()
    elements.messageList.replaceChildren()
    updateScrollBottomButton()
    return
  }

  elements.chatTitle.textContent = conversation.title
  elements.chatSubtitle.textContent = conversation.subtitle
  elements.chatType.textContent = typeLabels[conversation.type]
  elements.chatAvatar.className = `chat-header-avatar ${conversation.type}`
  renderAvatar(elements.chatAvatar, conversation.title, conversation.avatarUrl)
  elements.detailAvatar.className = `detail-avatar ${conversation.type}`
  renderAvatar(elements.detailAvatar, conversation.title, conversation.avatarUrl)
  elements.detailTitle.textContent = conversation.title
  elements.detailSubtitle.textContent = conversation.subtitle
  renderDetailRefreshButton()
  elements.detailList.replaceChildren()
  const details = [['会话类型', typeLabels[conversation.type]], ['目标 OpenID', conversation.targetId]]
  if (conversation.type === 'group') {
    if (conversation.groupMemberCount !== undefined) details.push(['群成员数', String(conversation.groupMemberCount)])
    if (conversation.category) details.push(['群分类', conversation.category])
    if (conversation.description) details.push(['群简介', conversation.description])
    if (conversation.tags?.length) details.push(['群标签', conversation.tags.join('、')])
    if (conversation.botState) {
      details.push(['机器人群内身份', botRoleLabels[conversation.botState.memberRole] || conversation.botState.memberRole])
      details.push(['机器人群内 OpenID', conversation.botState.memberOpenid])
      details.push(['机器人入群时间', formatDateTime(conversation.botState.joinedAt)])
      details.push(['允许主动消息', conversation.botState.allowProactiveMsg ? '是' : '否'])
      details.push(['接收消息设置', receiveSettingLabels[conversation.botState.recvMsgSetting] || conversation.botState.recvMsgSetting])
      details.push(['状态更新时间', formatDateTime(conversation.botState.updatedAt)])
    } else {
      details.push(['机器人群内状态', '尚未获取，可点击刷新状态'])
    }
  }
  if (conversation.type === 'private') {
    if (conversation.userProfile) {
      details.push(['用户昵称', conversation.userProfile.username || '未提供'])
      details.push(['允许主动消息', conversation.userProfile.allowProactiveMsg ? '是' : '否'])
      details.push(['资料更新时间', formatDateTime(conversation.userProfile.updatedAt)])
    } else {
      details.push(['用户资料', '尚未获取，点击“获取资料”；需要与机器人存在好友关系'])
    }
  }
  for (const [label, value] of details) {
    const dt = document.createElement('dt')
    dt.textContent = label
    const dd = document.createElement('dd')
    dd.textContent = value
    elements.detailList.append(dt, dd)
  }
}

function formatDateTime(value) {
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return '未知'
  return date.toLocaleString('zh-CN', { hour12: false })
}

async function loadConversations() {
  const accountGeneration = state.accountGeneration
  const conversations = await api('/api/conversations')
  if (accountGeneration !== state.accountGeneration) return
  state.conversations = conversations
  if (state.selectedId && !state.conversations.some((item) => item.id === state.selectedId)) state.selectedId = null
  renderConversations()
  renderSelectedConversation()
}

function applyMessagePageInfo(page) {
  state.messagesHasMore = page.hasMore
  state.messagesCursor = page.nextCursor
  for (const url of page.missingImages ?? []) state.missingImages.add(url)
}

async function selectConversation(id) {
  closeForward()
  closeMessageData()
  elements.imageLightboxDialog.close()
  stopAllAudioPlayers()
  const shouldOpenMobileHistory = phoneLayout.matches && !document.body.classList.contains('mobile-chat-open')
  const loadToken = ++state.messageLoadToken
  setMobileDetailOpen(false)
  if (history.state?.mobileDetailOpen) history.replaceState({ ...history.state, mobileDetailOpen: false }, '')
  if (state.selectedId !== id) resetComposer(true)
  closeContextMenu()
  state.selectedId = id
  state.messages = []
  state.missingImages.clear()
  state.messagesHasMore = false
  state.messagesCursor = null
  state.loadingOlderMessages = false
  state.referenceNavigationToken += 1
  state.locatingReference = false
  state.highlightedMessageId = null
  state.expandedReferences.clear()
  state.pendingLatestCount = 0
  clearTimeout(focusReferencedMessage.timer)
  const isCurrent = () => state.selectedId === id && state.messageLoadToken === loadToken
  let page
  try {
    page = await api(`/api/conversations/${encodeURIComponent(id)}/messages?limit=200`)
  } catch (error) {
    if (!isCurrent()) return
    state.selectedId = null
    closeMobileChat()
    renderConversations()
    renderSelectedConversation()
    showToast('加载聊天记录失败，请重新选择会话重试。' + error.message, true)
    return
  }
  if (!isCurrent()) return
  state.messages = mergeUploadMessages(id, page.messages)
  applyMessagePageInfo(page)
  try {
    await api(`/api/conversations/${encodeURIComponent(id)}/read`, { method: 'POST' })
    if (!isCurrent()) return
    const conversation = state.conversations.find((item) => item.id === id)
    if (conversation) conversation.unread = 0
  } catch (error) {
    if (!isCurrent()) return
    showToast('标记已读失败。' + error.message, true)
  }
  renderConversations()
  renderSelectedConversation()
  renderMessages({ stickToBottom: true })
  if (phoneLayout.matches) {
    document.body.classList.add('mobile-chat-open')
    if (shouldOpenMobileHistory) history.pushState({ ...history.state, mobileChatOpen: true }, '')
  }
}

async function loadOlderMessages() {
  if (!state.selectedId || !state.messagesHasMore || !state.messagesCursor || state.loadingOlderMessages || state.locatingReference) return
  const conversationId = state.selectedId
  const loadToken = state.messageLoadToken
  state.loadingOlderMessages = true
  updateMessageHistoryStatus()
  try {
    const page = await api(`/api/conversations/${encodeURIComponent(conversationId)}/messages?limit=200&before=${encodeURIComponent(state.messagesCursor)}`)
    if (state.selectedId !== conversationId || state.messageLoadToken !== loadToken) return
    const previousScrollTop = elements.messageList.scrollTop
    const previousScrollHeight = elements.messageList.scrollHeight
    const existingIds = new Set(state.messages.map((message) => message.id))
    state.messages = [...page.messages.filter((message) => !existingIds.has(message.id)), ...state.messages]
    applyMessagePageInfo(page)
    state.loadingOlderMessages = false
    renderMessages({ previousScrollTop, previousScrollHeight, preservePrepend: true, stickToBottom: false })
  } catch (error) {
    if (state.selectedId === conversationId && state.messageLoadToken === loadToken) {
      state.loadingOlderMessages = false
      updateMessageHistoryStatus()
      showToast(error.message, true)
    }
  }
}

function closeMobileChat() {
  setMobileDetailOpen(false)
  document.body.classList.remove('mobile-chat-open')
  closeContextMenu()
  closeComposerMenus()
}

function setMobileDetailOpen(open) {
  document.body.classList.toggle('mobile-detail-open', open)
  syncDetailPanel()
}

function syncDetailPanel() {
  const desktopOpen = Boolean(state.selectedId) && !overlayDetails.matches && state.desktopDetailOpen
  const open = desktopOpen || (overlayDetails.matches && document.body.classList.contains('mobile-detail-open'))
  elements.appShell.classList.toggle('detail-visible', desktopOpen)
  elements.chatType.setAttribute('aria-expanded', String(open))
  elements.detailToggleButton.setAttribute('aria-expanded', String(open))
}

function openMobileDetail() {
  if (!state.selectedId || !overlayDetails.matches) return
  setMobileDetailOpen(true)
  if (!history.state?.mobileDetailOpen) {
    history.pushState({ ...history.state, mobileDetailOpen: true }, '')
  }
}

function closeMobileDetail() {
  setMobileDetailOpen(false)
}

function toggleDetails() {
  if (overlayDetails.matches) {
    openMobileDetail()
    return
  }
  state.desktopDetailOpen = !state.desktopDetailOpen
  syncDetailPanel()
}

elements.chatType.addEventListener('click', toggleDetails)
elements.detailToggleButton.addEventListener('click', toggleDetails)
elements.desktopDetailClose.addEventListener('click', () => {
  state.desktopDetailOpen = false
  syncDetailPanel()
  elements.detailToggleButton.focus()
})
elements.mobileDetailBack.addEventListener('click', () => {
  if (history.state?.mobileDetailOpen) history.back()
  else closeMobileDetail()
})

elements.mobileBackButton.addEventListener('click', () => {
  if (history.state?.mobileChatOpen) history.back()
  else closeMobileChat()
})

window.addEventListener('popstate', (event) => {
  closeForward()
  closeAnnouncements()
  document.body.classList.toggle('mobile-chat-open', Boolean(event.state?.mobileChatOpen && state.selectedId && phoneLayout.matches))
  setMobileDetailOpen(Boolean(event.state?.mobileDetailOpen && state.selectedId && overlayDetails.matches))
  closeContextMenu()
  closeComposerMenus()
})

function showToast(message, isError = false) {
  elements.toast.textContent = message
  elements.toast.className = `toast visible ${isError ? 'error' : ''}`
  clearTimeout(showToast.timer)
  showToast.timer = setTimeout(() => { elements.toast.className = 'toast' }, 2800)
}

const selectLoginMethod = setupQrLogin(elements, {
  onSaved: applyAccountSnapshot,
  onConnected(status) {
    state.status = status
    renderStatus()
    renderAccounts()
  },
  showToast,
})

async function openSettings(mode = 'edit', qr = false) {
  try {
    const config = mode === 'new'
      ? { accountId: null, name: '', appid: '', secretConfigured: false }
      : await api('/api/config')
    if (mode === 'edit' && !config.accountId) return openSettings('new', qr)
    elements.settingsTitle.textContent = mode === 'new' ? '添加 Bot 账号' : '编辑 Bot 账号'
    elements.accountIdInput.value = config.accountId || ''
    elements.accountNameInput.value = config.name || ''
    elements.appidInput.value = config.appid
    elements.secretInput.value = ''
    elements.secretInput.required = !config.secretConfigured
    elements.secretHint.textContent = config.secretConfigured ? '已保存 Secret；留空可保持不变。' : '尚未配置 Secret。'
    elements.deleteAccount.classList.toggle('hidden', mode === 'new')
    elements.settingsError.textContent = ''
    elements.qrHint.textContent = config.accountId
      ? `请选择 AppID 为 ${config.appid} 的机器人。授权后将更新凭据并重新连接。`
      : '授权后自动保存并连接机器人。已有账号将保留原名称和聊天记录。'
    elements.settingsDialog.showModal()
    selectLoginMethod(qr)
  } catch (error) {
    showToast(error.message, true)
  }
}

elements.settingsButton.addEventListener('click', () => openSettings('edit'))
elements.emptySettingsButton.addEventListener('click', () => openSettings('edit'))
elements.emptyQrButton.addEventListener('click', () => openSettings('new', true))
elements.addAccountButton.addEventListener('click', () => openSettings('new'))
elements.closeSettings.addEventListener('click', () => elements.settingsDialog.close())
elements.cancelSettings.addEventListener('click', () => elements.settingsDialog.close())
elements.settingsDialog.addEventListener('click', (event) => {
  if (event.target === elements.settingsDialog) elements.settingsDialog.close()
})

elements.settingsForm.addEventListener('submit', async (event) => {
  event.preventDefault()
  if (elements.manualSettings.disabled) return
  elements.settingsError.textContent = ''
  try {
    await api('/api/config', {
      method: 'PUT',
      body: JSON.stringify({
        accountId: elements.accountIdInput.value || undefined,
        name: elements.accountNameInput.value,
        appid: elements.appidInput.value,
        secret: elements.secretInput.value,
      }),
    })
    elements.settingsDialog.close()
    state.accounts = await api('/api/accounts')
    renderAccounts()
    await connect()
    await loadConversations()
    showToast('配置已保存，机器人已连接')
  } catch (error) {
    elements.settingsError.textContent = error.message
  }
})

elements.deleteAccount.addEventListener('click', async () => {
  const accountId = elements.accountIdInput.value
  if (!accountId) return
  if (!window.confirm('删除此 Bot 账号配置？聊天记录文件会保留。')) return
  elements.deleteAccount.disabled = true
  try {
    const snapshot = await api(`/api/accounts/${encodeURIComponent(accountId)}`, { method: 'DELETE' })
    elements.settingsDialog.close()
    applyAccountSnapshot(snapshot)
    showToast('Bot 账号配置已删除，聊天记录文件已保留')
  } catch (error) {
    elements.settingsError.textContent = error.message
  } finally {
    elements.deleteAccount.disabled = false
  }
})

async function connect() {
  state.status.state = 'connecting'
  renderStatus()
  try {
    state.status = await api('/api/connect', { method: 'POST' })
  } catch (error) {
    state.status = { state: 'error', error: error.message, selfId: null }
    throw error
  } finally {
    renderStatus()
  }
}

elements.connectionButton.addEventListener('click', async () => {
  try {
    if (state.status.state === 'connected') {
      state.status = await api('/api/disconnect', { method: 'POST' })
    } else {
      const config = await api('/api/config')
      if (!config.appid || !config.secretConfigured) return openSettings(config.accountId ? 'edit' : 'new')
      await connect()
    }
    renderStatus()
  } catch (error) {
    showToast(error.message, true)
  }
})

elements.accountSelect.addEventListener('change', async () => {
  stopAllAudioPlayers()
  const accountId = elements.accountSelect.value
  if (!accountId) return
  elements.accountSelect.disabled = true
  state.status = { ...state.status, state: 'connecting', error: '' }
  renderStatus()
  try {
    const snapshot = await api('/api/accounts/select', {
      method: 'POST',
      body: JSON.stringify({ accountId, connect: true }),
    })
    applyAccountSnapshot(snapshot)
    if (snapshot.status.state === 'error') showToast(snapshot.status.error || 'Bot 连接失败', true)
    else showToast(`已切换到 ${snapshot.status.account?.name || 'Bot'}`)
  } catch (error) {
    showToast(error.message, true)
    state.accounts = await api('/api/accounts')
    state.status = await api('/api/status')
    renderAccounts()
    renderStatus()
  }
})

function renderDetailRefreshButton() {
  const conversation = state.conversations.find((item) => item.id === state.selectedId)
  elements.openAnnouncements.classList.toggle('hidden', conversation?.type !== 'group')
  elements.openAnnouncements.disabled = state.status.state !== 'connected'
  if (state.announcements && (elements.openAnnouncements.disabled || state.announcements.accountId !== state.status.account?.id)) {
    closeAnnouncements()
  }
  elements.refreshBotState.classList.toggle('hidden', !conversation)
  const busy = state.detailRefresh?.conversationId === conversation?.id
  elements.refreshBotState.disabled = state.status.state !== 'connected' || Boolean(state.detailRefresh)
  elements.refreshBotState.textContent = busy ? '刷新中…' : conversation?.type === 'private'
    ? (conversation.userProfile ? '刷新资料' : '获取资料') : '刷新状态'
}

function renderAnnouncement(item) {
  const article = document.createElement('article')
  const header = document.createElement('header')
  const instruction = item.type === 'instruction'
  if (instruction || item.pinned) {
    const badge = document.createElement('span')
    badge.textContent = instruction ? '入群须知' : '置顶'
    header.append(badge)
  }
  const publisher = document.createElement('strong')
  publisher.textContent = item.publisherName || item.publisherOpenid || '未知发布者'
  header.append(publisher)
  article.append(header)
  if (item.content) {
    const content = document.createElement('p')
    content.textContent = item.content
    article.append(content)
  }
  if (item.images.length) {
    const images = document.createElement('div')
    images.className = 'announcement-images'
    for (const url of item.images) {
      renderMessagePart(images, { type: 'image', url, name: '群公告图片' })
    }
    article.append(images)
  }
  const footer = document.createElement('footer')
  footer.textContent = formatDateTime(item.publishTime)
  if (!instruction && Number.isInteger(item.readCount)) footer.append(` · ${item.readCount} 人已读`)
  article.append(footer)
  return article
}

async function loadAnnouncements(cursors) {
  const session = state.announcements
  if (!session || session.loading) return
  session.loading = true
  const { signal } = session.controller
  const params = new URLSearchParams({ accountId: session.accountId })
  const cursor = cursors.at(-1)
  if (cursor) params.set('cursor', cursor)
  elements.refreshAnnouncements.disabled = elements.announcementsPrev.disabled = elements.announcementsNext.disabled = true
  elements.announcementsStatus.textContent = '正在加载群公告…'
  try {
    const page = await api(`/api/conversations/${encodeURIComponent(session.conversationId)}/announcements?${params}`, { signal })
    if (signal.aborted || !elements.announcementsDialog.open) return
    elements.announcementsList.replaceChildren(...page.announcements.map(renderAnnouncement))
    elements.announcementsList.scrollTop = 0
    session.cursors = cursors
    session.nextCursor = page.nextCursor
    elements.announcementsStatus.textContent = page.announcements.length ? '' : '暂无群公告'
    elements.announcementsPage.textContent = `第 ${cursors.length} 页`
    elements.announcementsPages.classList.toggle('hidden', cursors.length === 1 && !session.nextCursor)
  } catch (error) {
    if (!signal.aborted) elements.announcementsStatus.textContent = `加载失败，${error.message}`
  } finally {
    if (!signal.aborted) {
      session.loading = false
      elements.refreshAnnouncements.disabled = false
      elements.announcementsPrev.disabled = session.cursors.length <= 1
      elements.announcementsNext.disabled = !session.nextCursor
    }
  }
}

function closeAnnouncements() {
  if (!state.announcements) return
  state.announcements.controller.abort()
  state.announcements = null
  elements.imageLightboxDialog.close()
  elements.announcementsDialog.close()
  elements.announcementsList.replaceChildren()
  elements.announcementsPages.classList.add('hidden')
  elements.announcementsGroup.textContent = elements.announcementsStatus.textContent = ''
}

elements.openAnnouncements.addEventListener('click', () => {
  const conversation = state.conversations.find((item) => item.id === state.selectedId)
  const accountId = state.status.account?.id
  if (conversation?.type !== 'group' || !accountId || state.announcements) return
  state.announcements = { conversationId: conversation.id, accountId, cursors: [''], controller: new AbortController() }
  elements.announcementsGroup.textContent = conversation.title
  elements.announcementsDialog.showModal()
  loadAnnouncements([''])
})
elements.closeAnnouncements.addEventListener('click', closeAnnouncements)
elements.announcementsDialog.addEventListener('click', (event) => {
  if (event.target === elements.announcementsDialog) closeAnnouncements()
})
elements.announcementsDialog.addEventListener('close', () => {
  if (!elements.announcementsDialog.open) closeAnnouncements()
})
elements.refreshAnnouncements.addEventListener('click', () => loadAnnouncements(['']))
elements.announcementsPrev.addEventListener('click', () => loadAnnouncements(state.announcements.cursors.slice(0, -1)))
elements.announcementsNext.addEventListener('click', () => loadAnnouncements([...state.announcements.cursors, state.announcements.nextCursor]))

elements.refreshBotState.addEventListener('click', async () => {
  const conversation = state.conversations.find((item) => item.id === state.selectedId)
  const accountId = state.status.account?.id
  if (!conversation || !accountId || state.detailRefresh) return
  const task = { conversationId: conversation.id, generation: state.accountGeneration }
  state.detailRefresh = task
  renderDetailRefreshButton()
  try {
    const endpoint = conversation.type === 'private' ? 'user-profile' : 'bot-state'
    const updated = await api(`/api/conversations/${encodeURIComponent(conversation.id)}/${endpoint}`, {
      method: 'POST', body: JSON.stringify({ accountId }),
    })
    if (state.accountGeneration !== task.generation) return
    const index = state.conversations.findIndex((item) => item.id === updated.id)
    if (index >= 0) state.conversations[index] = updated
    renderConversations()
    renderSelectedConversation()
    if (state.selectedId === conversation.id) showToast(conversation.type === 'private' ? '用户资料已刷新' : '机器人群内状态已刷新')
  } catch (error) {
    if (state.accountGeneration === task.generation && state.selectedId === conversation.id) showToast(error.message, true)
  } finally {
    if (state.detailRefresh === task) state.detailRefresh = null
    renderDetailRefreshButton()
  }
})

elements.searchInput.addEventListener('input', () => {
  state.query = elements.searchInput.value
  renderConversations()
})

elements.conversationFilters.addEventListener('click', (event) => {
  const filter = event.target.closest('button[data-filter]')
  if (!filter) return
  state.conversationFilter = filter.dataset.filter
  for (const button of elements.conversationFilters.querySelectorAll('button')) {
    button.setAttribute('aria-pressed', String(button === filter))
  }
  elements.conversationList.scrollTop = 0
  renderConversations()
})

elements.messageInput.addEventListener('keydown', (event) => {
  if (event.isComposing || event.key !== 'Enter') return
  const shouldSend = state.sendShortcut === 'enter'
    ? !event.shiftKey
    : event.ctrlKey || event.metaKey
  if (shouldSend) {
    event.preventDefault()
    elements.composer.requestSubmit()
  }
})

for (const button of document.querySelectorAll('[data-media-action]')) {
  button.addEventListener('click', () => {
    beginMediaSelection(button.dataset.mediaType, button.dataset.mediaAction)
  })
}

for (const button of [elements.cancelAttachment, elements.cancelMediaUrl]) {
  button.addEventListener('click', () => {
    clearAttachment()
    elements.attachmentMenuButton.focus()
  })
}

elements.markdownPreviewToggle.addEventListener('click', () => {
  state.markdownPreviewOpen = !state.markdownPreviewOpen
  updateComposerMode()
  closeComposerMenus()
  elements.sendOptionsButton.focus()
})

for (const { button, panel } of composerMenus) {
  button.addEventListener('click', () => {
    const opening = panel.classList.contains('hidden')
    closeComposerMenus()
    if (!opening) return
    panel.classList.remove('hidden')
    button.setAttribute('aria-expanded', 'true')
  })
}

for (const button of elements.sendOptionsMenu.querySelectorAll('[data-message-format]')) {
  button.addEventListener('click', () => {
    if (button.disabled) return
    state.composerFormat = button.dataset.messageFormat
    closeComposerMenus()
    updateComposerMode()
    if (!elements.messageInput.classList.contains('hidden')) elements.messageInput.focus()
  })
}

for (const button of elements.sendOptionsMenu.querySelectorAll('[data-send-shortcut]')) {
  button.addEventListener('click', () => {
    state.sendShortcut = button.dataset.sendShortcut
    localStorage.setItem('qqbot-send-shortcut', state.sendShortcut)
    closeComposerMenus()
    updateComposerMode()
    elements.sendOptionsButton.focus()
  })
}

elements.mediaUrl.addEventListener('input', () => {
  const value = elements.mediaUrl.value.trim()
  elements.attachmentMeta.textContent = value
})

elements.mediaFile.addEventListener('change', () => {
  const file = elements.mediaFile.files[0]
  if (!file) {
    clearAttachment()
    return
  }
  try {
    if (!validateSelectedFile(file, true)) {
      elements.mediaFile.value = ''
      elements.mediaFileName.textContent = '未选择文件'
      clearAttachment()
      return
    }
    showLocalAttachment(file)
  } catch (error) {
    clearAttachment()
    showToast(error.message, true)
  }
})

elements.mediaFile.addEventListener('cancel', () => {
  if (state.pendingMediaSource === 'local' && !elements.mediaFile.files.length) clearAttachment()
})

elements.messageInput.addEventListener('input', () => {
  elements.messageInput.style.height = 'auto'
  elements.messageInput.style.height = `${Math.min(elements.messageInput.scrollHeight, 140)}px`
  updateComposerMode()
})

elements.messageInput.addEventListener('paste', (event) => {
  const files = [...(event.clipboardData?.files ?? [])].filter((file) => file.type.startsWith('image/'))
  if (!files.length || !state.selectedId) return
  event.preventDefault()
  attachTransferredFile(files, true)
})

for (const eventName of ['dragenter', 'dragover', 'dragleave', 'drop']) {
  elements.chatView.addEventListener(eventName, (event) => {
    const transfer = event.dataTransfer
    if (!transfer?.types.includes('Files')) return
    event.preventDefault()
    if (eventName === 'dragenter') fileDragDepth += 1
    if (eventName === 'dragleave') fileDragDepth = Math.max(0, fileDragDepth - 1)
    if (eventName === 'dragover') transfer.dropEffect = 'copy'
    if (eventName === 'drop') {
      fileDragDepth = 0
      attachTransferredFile(transfer.files)
    }
    elements.dropOverlay.classList.toggle('hidden', fileDragDepth === 0)
  })
}

elements.cancelReply.addEventListener('click', () => {
  state.replyTarget = null
  renderReplyPreview()
  elements.messageInput.focus()
})

document.addEventListener('pointerdown', (event) => {
  if (!elements.contextMenu.contains(event.target)) closeContextMenu()
  const menu = getOpenComposerMenu()
  if (menu && !menu.panel.contains(event.target) && !menu.button.contains(event.target)) closeComposerMenus()
})
document.addEventListener('keydown', (event) => {
  if (event.key === 'Escape') {
    if (elements.announcementsDialog.open || elements.forwardDialog.open) return
    const menu = getOpenComposerMenu()
    if (menu) {
      event.preventDefault()
      closeComposerMenus()
      menu.button.focus()
      return
    }
    if (document.body.classList.contains('mobile-detail-open')) {
      if (history.state?.mobileDetailOpen) history.back()
      else closeMobileDetail()
    }
    closeContextMenu()
  }
})
window.addEventListener('resize', () => {
  closeContextMenu()
  document.body.classList.toggle('mobile-chat-open', Boolean(phoneLayout.matches && state.selectedId && history.state?.mobileChatOpen))
  if (!overlayDetails.matches) {
    closeMobileDetail()
    if (history.state?.mobileDetailOpen) history.replaceState({ ...history.state, mobileDetailOpen: false }, '')
  }
  syncDetailPanel()
  updateScrollBottomButton()
})
elements.scrollBottomButton.addEventListener('click', () => {
  elements.messageList.scrollTop = elements.messageList.scrollHeight
  state.followLatestMessage = true
  elements.messageList.focus({ preventScroll: true })
  updateScrollBottomButton()
})
elements.messageList.addEventListener('scroll', () => {
  closeContextMenu()
  state.followLatestMessage = isMessageListNearBottom()
  updateScrollBottomButton()
  if (elements.messageList.scrollTop <= 80) void loadOlderMessages()
}, { passive: true })
elements.messageList.addEventListener('load', (event) => {
  if (event.target instanceof HTMLImageElement && state.followLatestMessage) {
    requestAnimationFrame(() => { elements.messageList.scrollTop = elements.messageList.scrollHeight })
  }
}, true)

new ResizeObserver(() => {
  if (state.selectedId && state.followLatestMessage && isChatVisible()) {
    elements.messageList.scrollTop = elements.messageList.scrollHeight
  }
}).observe(elements.composer)

function openImageLightbox(event) {
  if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return
  const link = event.target.closest('a')
  const image = link?.querySelector('img')
  if (!image || !link.matches('.message-image-link, .message-markdown a')) return
  const imageUrl = safeMediaUrl(image.currentSrc || image.src)
  if (!imageUrl || safeMediaUrl(link.href) !== imageUrl) return
  event.preventDefault()
  elements.lightboxCaption.textContent = image.alt || '图片预览'
  elements.lightboxImage.alt = image.alt || '消息图片'
  elements.lightboxImage.referrerPolicy = 'no-referrer'
  elements.lightboxImage.src = imageUrl
  elements.lightboxOriginal.href = imageUrl
  elements.imageLightboxDialog.showModal()
}
elements.messageList.addEventListener('click', openImageLightbox)
elements.forwardList.addEventListener('click', openImageLightbox)
elements.announcementsList.addEventListener('click', openImageLightbox)
elements.closeLightbox.addEventListener('click', () => elements.imageLightboxDialog.close())
elements.lightboxZoom.addEventListener('click', () => {
  const zoomed = elements.imageLightboxDialog.classList.toggle('zoomed')
  elements.lightboxZoom.setAttribute('aria-pressed', String(zoomed))
})
elements.imageLightboxDialog.addEventListener('click', (event) => {
  if (event.target.matches('.lightbox-stage')) elements.imageLightboxDialog.close()
})
elements.imageLightboxDialog.addEventListener('close', () => {
  elements.lightboxImage.removeAttribute('src')
  elements.lightboxOriginal.removeAttribute('href')
  elements.lightboxZoom.setAttribute('aria-pressed', 'false')
  elements.imageLightboxDialog.classList.remove('zoomed')
})

elements.composer.addEventListener('submit', async (event) => {
  event.preventDefault()
  if (!state.selectedId) return
  const type = elements.messageType.value
  const content = elements.messageInput.value.trim()
  const mediaUrl = elements.mediaUrl.value.trim()
  const mediaFile = elements.mediaFile.files[0]
  if (mediaFile) {
    try {
      if (mediaUrl) throw new Error('本地文件和公网 URL 只能选择一种')
      validateSelectedFile(mediaFile)
      const conversationId = state.selectedId
      const conversation = state.conversations.find((item) => item.id === conversationId)
      if (!conversation) throw new Error('会话不存在')
      const replyTarget = state.replyTarget ? { ...state.replyTarget } : undefined
      const params = new URLSearchParams({ type, filename: mediaFile.name })
      if (type === 'text' && content) params.set('content', content)
      if (replyTarget) {
        params.set('replyMessageId', replyTarget.messageId)
        params.set('quote', String(replyTarget.quote))
      }
      const mediaType = type === 'text' ? 'image' : type
      const mediaLabel = mediaTypeRules[mediaType]?.label || '文件'
      const queueIsBusy = state.uploadQueues.has(conversationId)
      const temporaryId = `upload-${Date.now()}-${Math.random().toString(36).slice(2)}`
      const quotedMessage = replyTarget?.quote
        ? state.messages.find((message) => message.id === replyTarget.messageId)
        : undefined
      const temporaryMessage = {
        id: temporaryId,
        conversationId,
        direction: 'outgoing',
        senderId: state.status.selfId || 'bot',
        senderName: '机器人',
        content: [content, `[${mediaLabel}：${mediaFile.name}]`].filter(Boolean).join(' '),
        ...(quotedMessage?.msgIdx ? { refMsgIdx: quotedMessage.msgIdx } : {}),
        timestamp: Date.now(),
        status: 'pending',
        uploadState: queueIsBusy ? 'queued' : 'uploading',
      }
      resetComposer(true)
      addUploadMessage(temporaryMessage)
      enqueueUpload({
        conversationId,
        conversationTitle: conversation.title,
        temporaryId,
        endpoint: `/api/conversations/${encodeURIComponent(conversationId)}/messages?${params}`,
        file: mediaFile,
      })
    } catch (error) {
      showToast(error.message, true)
    }
    return
  }
  elements.sendButton.disabled = true
  try {
    let message
    const endpoint = `/api/conversations/${encodeURIComponent(state.selectedId)}/messages`
    if (type === 'markdown') {
      if (!content) throw new Error('消息内容不能为空')
      message = await api(endpoint, {
        method: 'POST',
        body: JSON.stringify({
          type,
          content,
          ...(state.replyTarget ? {
            reply: { messageId: state.replyTarget.messageId, quote: state.replyTarget.quote },
          } : {}),
        }),
      })
    } else if (type === 'text') {
      if (!content && !mediaUrl) throw new Error('请输入消息内容或选择图片')
      message = await api(endpoint, {
        method: 'POST',
        body: JSON.stringify({
          type,
          content,
          ...(mediaUrl ? { imageUrl: mediaUrl } : {}),
          ...(state.replyTarget ? {
            reply: { messageId: state.replyTarget.messageId, quote: state.replyTarget.quote },
          } : {}),
        }),
      })
    } else {
      if (!mediaUrl) throw new Error('请选择本地文件或填写公网 URL')
      message = await api(endpoint, {
        method: 'POST',
        body: JSON.stringify({
          type,
          content: mediaUrl,
          ...(state.replyTarget ? {
            reply: { messageId: state.replyTarget.messageId, quote: state.replyTarget.quote },
          } : {}),
        }),
      })
    }
    resetComposer(true)
    if (!state.messages.some((item) => item.id === message.id)) state.messages.push(message)
    await loadConversations()
    renderMessages({ stickToBottom: true })
  } catch (error) {
    showToast(error.message, true)
  } finally {
    elements.sendButton.disabled = state.status.state !== 'connected'
  }
})

const eventSource = new EventSource('/api/events')
eventSource.addEventListener('status', (event) => {
  state.status = JSON.parse(event.data)
  renderStatus()
})
eventSource.addEventListener('message', async (event) => {
  const { message } = JSON.parse(event.data)
  const loadToken = state.messageLoadToken
  const selected = message.conversationId === state.selectedId
  const shouldFollowLatest = state.followLatestMessage || isMessageListNearBottom()
  if (selected && !state.messages.some((item) => item.id === message.id)) {
    state.messages.push(message)
    if (message.direction === 'incoming' && !shouldFollowLatest && isChatVisible()) state.pendingLatestCount += 1
  }
  try {
    await loadConversations()
    if (!selected || loadToken !== state.messageLoadToken || message.conversationId !== state.selectedId) return
    const stickToBottom = state.followLatestMessage || isMessageListNearBottom()
    renderMessages({ stickToBottom })
    if (!isChatVisible()) return
    await api(`/api/conversations/${encodeURIComponent(message.conversationId)}/read`, { method: 'POST' })
    if (loadToken !== state.messageLoadToken) return
    const conversation = state.conversations.find((item) => item.id === message.conversationId)
    if (conversation) conversation.unread = 0
    renderConversations()
  } catch (error) {
    showToast(error.message, true)
  }
})
eventSource.addEventListener('message-update', async (event) => {
  const updated = JSON.parse(event.data)
  state.uploadMessages.get(updated.conversationId)?.delete(updated.id)
  if (updated.conversationId === state.selectedId) {
    const index = state.messages.findIndex((item) => item.id === updated.id)
    if (index >= 0) state.messages[index] = updated
    else state.messages.push(updated)
    if (elements.messageDataDialog.open && elements.messageDataDialog.dataset.messageId === updated.id
      && elements.messageDataDialog.dataset.conversationId === updated.conversationId) showMessageData(updated)
    renderMessages()
  }
  await loadConversations()
})
eventSource.addEventListener('conversation', (event) => {
  const updated = JSON.parse(event.data)
  const index = state.conversations.findIndex((item) => item.id === updated.id)
  if (index >= 0) state.conversations[index] = updated
  else state.conversations.push(updated)
  renderConversations()
  renderSelectedConversation()
})
eventSource.addEventListener('reset', (event) => {
  applyAccountSnapshot(JSON.parse(event.data))
})

Promise.all([api('/api/status'), api('/api/accounts'), api('/api/conversations')])
  .then(([status, accounts, conversations]) => {
    state.status = status
    state.accounts = accounts
    state.conversations = conversations
    renderStatus()
    renderAccounts()
    renderConversations()
    renderSelectedConversation()
  })
  .catch((error) => showToast(error.message, true))

updateComposerMode()
