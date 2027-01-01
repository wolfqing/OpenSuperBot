export const CHANNEL_KINDS = ['imessage', 'whatsapp', 'telegram'] as const
export const MAX_SEND_TEXT_CHARS = 8_000
export type ChannelKind = (typeof CHANNEL_KINDS)[number]

export const CHANNEL_DRIVERS = ['macos_local', 'baileys', 'cloud_api', 'bot_long_poll'] as const
export type ChannelDriverKind = (typeof CHANNEL_DRIVERS)[number]

export const CHANNEL_STATUSES = ['connected', 'disconnected', 'needs_permission', 'pairing', 'error'] as const
export type ChannelStatus = (typeof CHANNEL_STATUSES)[number]

export type PermissionState = 'granted' | 'denied' | 'unknown'

export type ChannelPermissions = {
  fullDiskAccess: PermissionState
  automationMessages: PermissionState
}

export type ChannelHealth = {
  ok: boolean
  phone?: string
  status: ChannelStatus
  detail?: string
  permissions?: ChannelPermissions
  platformSupported: boolean
}

export type ChannelConfig = {
  /** Explicitly allowlisted contact handles or chat IDs. Empty = expose nothing to models. */
  allowlist: string[]
  /** Whether allowlisted group chats are exposed (default false: 1:1 chats only). */
  allowGroups?: boolean
  /** Fallback poll interval in milliseconds for local file-backed adapters (default 2500). */
  pollIntervalMs?: number
  /** Reserved for Phase 3 Mode B remote operator handles. */
  operatorHandles?: string[]
}

export type ChannelCursor = {
  lastRowId?: number
  whatsapp?: { phone: string; binding: string }
}

export type ChannelAccountRow = {
  id: string
  kind: ChannelKind
  driver: ChannelDriverKind
  label: string
  status: ChannelStatus
  config_json: string
  cursor_json: string
  last_error: string | null
  created_at: number
  updated_at: number
}

export type ChannelAccount = {
  id: string
  kind: ChannelKind
  driver: ChannelDriverKind
  label: string
  status: ChannelStatus
  config: ChannelConfig
  cursor: ChannelCursor
  lastError: string | null
  createdAt: number
  updatedAt: number
}

export type BotChannelGrant = {
  botId: string
  channelId: string
  canRead: boolean
  canSend: boolean
  createdAt: number
}

export type BotChannelGrantInput = {
  channelId: string
  canRead: boolean
  canSend: boolean
}

export type ChannelAccountView = {
  id: string
  phone?: string
  kind: ChannelKind
  driver: ChannelDriverKind
  label: string
  status: ChannelStatus
  allowlist: string[]
  allowGroups: boolean
  lastError: string | null
  permissions?: ChannelPermissions
  platformSupported: boolean
  createdAt: number
  updatedAt: number
}

export type ChannelsSnapshot = {
  platform: string
  whatsappAvailable: boolean
  channels: ChannelAccountView[]
  botGrants: Record<string, { channelId: string; canRead: boolean; canSend: boolean }[]>
}

export type ChannelAttachmentMeta = {
  id?: string
  filename?: string
  mimeType?: string
  sizeBytes?: number
}

export type InboundMessage = {
  channelId: string
  kind: ChannelKind
  chatId: string
  chatName?: string
  senderId: string
  isFromMe: boolean
  isGroup: boolean
  text: string
  attachments: ChannelAttachmentMeta[]
  timestamp: number
  externalId: string
}

export type ChannelChat = {
  chatId: string
  handle: string
  displayName: string
  isGroup: boolean
  service?: string
  lastMessageAt: number | null
  lastMessagePreview?: string
}

export type ChannelMessage = {
  externalId: string
  chatId: string
  senderId: string
  isFromMe: boolean
  text: string
  attachments: ChannelAttachmentMeta[]
  timestamp: number
}

export type ResolvedChannelTarget = {
  chatGuid: string
  handle: string
  displayName: string
  isGroup: boolean
  service?: string
}

export type SendMessageInput = {
  to: string
  text: string
  replyToId?: string
  chatGuid?: string
}

export type SendMessageResult =
  | { status: 'succeeded'; summary: string; externalId?: string }
  | { status: 'failed'; error: string }
  | { status: 'uncertain'; detail: string }

export type ChannelAdapter = {
  readonly channelId: string
  readonly kind: ChannelKind
  readonly driver: ChannelDriverKind
  connect(opts?: { pair?: boolean }): Promise<ChannelHealth>
  disconnect(): Promise<void>
  logout?(): Promise<void>
  getPairingQr?(): string | null
  onHealthChange?(handler: (health: ChannelHealth) => void): () => void
  status(): ChannelHealth
  healthCheck(opts?: { probeAutomation?: boolean }): Promise<ChannelHealth>
  onMessage(handler: (msg: InboundMessage) => void): () => void
  listChats(opts?: { limit?: number; includeGroups?: boolean }): Promise<ChannelChat[]>
  readMessages(chatId: string, opts?: { limit?: number; beforeTimestamp?: number }): Promise<ChannelMessage[]>
  resolveVerifiedTarget(to: string, opts?: { allowGroups?: boolean }): Promise<ResolvedChannelTarget | null>
  sendMessage(input: SendMessageInput): Promise<SendMessageResult>
}

export type FrozenChannelExecution = {
  version: 1
  accountBinding?: string
  kind: 'channel_send'
  channelId: string
  channelKind: ChannelKind
  channelLabel: string
  to: string
  chatGuid?: string
  text: string
  replyToId?: string
  operationId: string
}
