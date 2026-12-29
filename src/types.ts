import type { Message, QQImageInfo, ReferenceMessageData, ReferenceMessageNode } from 'qq-official-bot'

export type ConversationType = 'private' | 'group'
export type SenderRole = 'owner' | 'admin'

export interface ForwardAttachmentPart {
  index: number
  kind: 'image' | 'video' | 'audio' | 'file'
  rawType: string
  name?: string
  width?: number
  height?: number
  imageInfo?: QQImageInfo
  deliveryUrl?: string
  deliverySourceId?: string
  sizeText?: string
  url?: string
  /** 官方提供的 WAV 音频副本地址，与原始 url 分开保存。 */
  wavUrl?: string
  localUrl?: string
  animated?: boolean
}

export interface ForwardNodePart {
  index: number
  senderName: string
  content: string
  attachments?: ForwardAttachmentPart[]
  quotes?: ReferenceMessageNode[]
  children?: ForwardNodePart[]
}

export interface ForwardMessagePart {
  type: 'forward'
  title: string
  nodes: ForwardNodePart[]
}

export type MessagePart =
  | { type: 'text'; text: string }
  | { type: 'nudge'; from: string; action: string; to: string }
  | { type: 'markdown'; text: string }
  | {
      type: 'image'
      url?: string
      localUrl?: string
      name?: string
      description?: string
      imageInfo?: QQImageInfo
      deliveryUrl?: string
      deliverySourceId?: string
      width?: number
      height?: number
      imageOrigin?: 'attachment' | 'inline'
      localCopyDisabled?: boolean
    }
  | { type: 'face'; id: string; text?: string }
  | { type: 'at'; userId: string; name?: string }
  | { type: 'reply'; messageId: string }
  | { type: 'video' | 'audio' | 'file'; url?: string; name?: string; description?: string; wavUrl?: string }
  | ForwardMessagePart
  | { type: 'unsupported'; label: string }

export interface GroupBotState {
  memberOpenid: string
  joinedAt: string
  allowProactiveMsg: boolean
  recvMsgSetting: 'all' | 'only_mention' | 'mention_and_context'
  memberRole: 'member' | 'owner' | 'admin'
  updatedAt: number
}

export interface BotConfig {
  appid: string
  secret: string
}

export interface BotAccount extends BotConfig {
  id: string
  name: string
  avatarUrl?: string
}

export interface PublicBotAccount {
  id: string
  appid: string
  name: string
  secretConfigured: boolean
  selected: boolean
}

export interface AccountRegistry {
  selectedAccountId: string | null
  accounts: BotAccount[]
}

export interface Conversation {
  id: string
  type: ConversationType
  targetId: string
  title: string
  subtitle: string
  updatedAt: number
  unread: number
  lastMessage: string
  avatarUrl?: string
  groupMemberCount?: number
  description?: string
  category?: string
  tags?: string[]
  botState?: GroupBotState
  userProfile?: {
    username: string
    avatar: string
    allowProactiveMsg: boolean
    updatedAt: number
  }
}

export interface StoredMessage {
  id: string
  /** null 表示网关未提供类型。旧记录和发出消息没有此字段。 */
  rawMessageType?: number | null
  conversationId: string
  direction: 'incoming' | 'outgoing'
  senderId: string
  senderOpenid?: string
  senderName: string
  avatarUrl?: string
  roles?: SenderRole[]
  content: string
  parts?: MessagePart[]
  /** 当前消息的引用索引；收到的消息来自 msg_idx，Bot 消息来自 ext_info.ref_idx。 */
  msgIdx?: string
  /** 当前消息所引用的另一条消息索引。 */
  refMsgIdx?: string
  /** SDK 解析的引用快照，不参与原消息身份推断。 */
  quotedMessage?: ReferenceMessageData
  /** 查询时附带的原消息摘要，不单独持久化。 */
  reference?: MessageReference
  timestamp: number
  status: 'sent' | 'received' | 'pending' | 'failed' | 'recalled'
  recalledAt?: number
}

export interface MessageReference {
  id: string
  senderName: string
  image?: Extract<MessagePart, { type: 'image' }>
  timestamp: number
  content: string
  status: StoredMessage['status']
  quotedMessage?: ReferenceMessageData
  reference?: MessageReference
}

export interface MessagePage {
  messages: StoredMessage[]
  hasMore: boolean
  nextCursor: string | null
  missingImages?: string[]
}

export interface IncomingMessageLike extends Pick<Message, 'raw_message_type' | 'nudge'> {
  message_type: 'private' | 'group'
  sub_type?: string
  user_id?: string
  group_id?: string
  group_name?: string
  message_id?: string
  id?: string
  msg_idx?: string
  quoted_message?: ReferenceMessageData
  msg_elements?: Array<{ attachments?: Array<{ url?: string }> }>
  message_scene?: {
    ext?: unknown[]
  }
  messagescene?: { ext?: unknown[] }
  raw_message?: string
  message?: Array<{
    type?: string
    data?: Record<string, unknown>
  }>
  timestamp?: number
  member_role?: 'member' | 'owner' | 'admin'
  author?: {
    member_role?: 'member' | 'owner' | 'admin'
  }
  sender?: {
    user_id?: string
    user_name?: string
    member_nickname?: string
    user_openid?: string
    permissions?: Array<string | number>
    member_role?: 'member' | 'owner' | 'admin'
  }
}
