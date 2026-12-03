import type {
  Channel,
  MessageNotification,
  NotificationSettings,
  ChannelRecording,
  ChannelDeletedEvent,
  ChannelRead,
  ChannelReadSnapshot,
  InvitationReceivedEvent,
  Message,
  MessageReactions,
  MessageDeletedEvent,
  MessagePinnedEvent,
  PresenceSnapshot,
  PresenceUpdate,
  ReadSnapshot,
  ServerDeletedEvent,
  ServerMemberChangedEvent,
  ServerMemberRemovedEvent,
  ActiveStream,
  StreamICECandidate,
  StreamMode,
  StreamCodec,
  StreamRendition,
  StreamWatchCapabilities,
  StreamP2PICECandidate,
  StreamP2PSession,
  StreamSnapshot,
  StreamStopped,
  StreamViewer,
  StreamWatching,
  StreamWebRTCClosed,
  StreamWebRTCOffer,
  VoiceICECandidate,
  VoiceJoined,
  VoiceLeft,
  VoiceModeration,
  VoiceParticipant,
  VoiceSnapshot,
  VoiceWebRTCClosed,
  VoiceWebRTCOffer,
  E2EERelayEvent,
} from '../domain/types'
import { clientDiagnostics } from '../platform/clientDiagnostics'

type ConnectionState = 'connecting' | 'online' | 'offline'

export interface ChannelActivity { server_id: number; channel_id: number; message_id: number; author_user_id: number }

interface RealtimeEvent<T = unknown> {
  request_id?: string
  type: string
  data?: T
}

interface Subscription {
  serverId: number
  channelId: number
}

interface PendingE2EEKey {
  channelId: number
  recipient_user_id: number
  recipient_device_id: string
  payload: string
}

interface RealtimeOptions {
  onNotification?: (event: MessageNotification) => void
  onNotificationSettings?: (value: NotificationSettings) => void
  onRecordingUpdated?: (record: ChannelRecording) => void
  onAvatarUpdated?: (event: { user_id: number; version?: string | null }) => void
  token: string
  baseUrl?: string
  onMessage: (message: Message) => void
  onMessageUpdated?: (message: Message) => void
  onMessageReactions?: (event: MessageReactions) => void
  onMessageDeleted?: (event: MessageDeletedEvent) => void
  onMessagePinned?: (event: MessagePinnedEvent) => void
  onMessageUnpinned?: (event: MessageDeletedEvent) => void
  onPresenceSnapshot?: (snapshot: PresenceSnapshot) => void
  onPresenceUpdated?: (update: PresenceUpdate) => void
  onServerMemberJoined?: (event: ServerMemberChangedEvent) => void
  onServerMemberRoleUpdated?: (event: ServerMemberChangedEvent) => void
  onServerMemberRemoved?: (event: ServerMemberRemovedEvent) => void
  onServerDeleted?: (event: ServerDeletedEvent) => void
  onInvitationReceived?: (event: InvitationReceivedEvent) => void
  onChannelsChanged?: (event: { server_id: number }) => void
  /** A readable channel got a new top-level message (no subscription needed). */
  onChannelActivity?: (event: ChannelActivity) => void
  onE2EEKey?: (event: E2EERelayEvent) => void
  onE2EEKeyRequest?: (event: E2EERelayEvent) => void
  onChannelCreated?: (channel: Channel) => void
  onChannelUpdated?: (channel: Channel) => void
  onChannelDeleted?: (event: ChannelDeletedEvent) => void
  onReadSnapshot?: (snapshot: ReadSnapshot) => void
  onChannelReadSnapshot?: (snapshot: ChannelReadSnapshot) => void
  onChannelRead?: (read: ChannelRead) => void
  onVoiceJoined?: (event: VoiceJoined) => void
  onVoiceLeft?: (event: VoiceLeft) => void
  onVoiceModerated?: (requestId: string | undefined) => void
  onVoiceParticipantJoined?: (participant: VoiceParticipant) => void
  onVoiceParticipantLeft?: (event: VoiceLeft) => void
  onVoiceStateUpdated?: (participant: VoiceParticipant) => void
  onVoiceSnapshot?: (snapshot: VoiceSnapshot) => void
  onVoiceWebRTCOffer?: (offer: VoiceWebRTCOffer) => void
  onVoiceICECandidate?: (candidate: VoiceICECandidate) => void
  onVoiceWebRTCClosed?: (event: VoiceWebRTCClosed) => void
  onStreamStarted?: (stream: ActiveStream) => void
  onStreamUpdated?: (stream: ActiveStream) => void
  onStreamStopped?: (event: StreamStopped) => void
  onStreamWatching?: (event: StreamWatching) => void
  onStreamLeft?: (event: StreamStopped, requestId?: string) => void
  onStreamSnapshot?: (snapshot: StreamSnapshot) => void
  onStreamViewerJoined?: (viewer: StreamViewer) => void
  onStreamViewerLeft?: (viewer: StreamViewer) => void
  onStreamWebRTCOffer?: (offer: StreamWebRTCOffer) => void
  onStreamICECandidate?: (candidate: StreamICECandidate) => void
  onStreamWebRTCClosed?: (event: StreamWebRTCClosed) => void
  onStreamP2POffer?: (event: StreamP2PSession) => void
  onStreamP2PAnswer?: (event: StreamP2PSession) => void
  onStreamP2PICECandidate?: (event: StreamP2PICECandidate) => void
  onStreamP2PRestart?: (viewer: StreamViewer) => void
  onError?: (error: RealtimeServerError) => void
  onStateChange: (state: ConnectionState) => void
  onUnauthorized: () => void
  onReady?: (capabilities?: { multipleStreams: boolean }) => void
  onSubscribed?: () => void
  onSyncRequired?: (event: { server_id: number; channel_id: number }) => void
}

export interface RealtimeServerError {
  request_id?: string
  code: string
  message: string
}

function websocketUrl(baseUrl: string): string {
  if (!baseUrl) {
    const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:'
    return `${protocol}//${window.location.host}/api/v1/ws`
  }
  const parsed = new URL(baseUrl, window.location.href)
  parsed.protocol = parsed.protocol === 'https:' ? 'wss:' : 'ws:'
  parsed.pathname = `${parsed.pathname.replace(/\/$/, '')}/api/v1/ws`
  return parsed.toString()
}

export class RealtimeClient {
  private socket: WebSocket | null = null
  private reconnectTimer: number | null = null
  private attempts = 0
  private intentionallyClosed = false
  private desiredSubscription: Subscription | null = null
  private activeSubscription: Subscription | null = null
  private pendingSubscription: Subscription | null = null
  private authenticated = false
  private awaitingUnsubscribe = false
  private unsubscribeRequestId: string | null = null
  private requestSequence = 0
  private connectTimer: ReturnType<typeof setTimeout> | null = null
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null
  private pongTimer: ReturnType<typeof setTimeout> | null = null
  private pendingPing: string | null = null
  private lastMessageAt = 0
  private hiddenAt: number | null = null
  private e2eeBatch = false
  private readonly pendingE2EEKeys: PendingE2EEKey[] = []
  private e2eeBatchTimer: ReturnType<typeof setTimeout> | null = null
  private authToken: string
  private pendingTokenRefresh = false
  private readonly visibility = () => {
    if (document.visibilityState === 'hidden') { this.hiddenAt ??= Date.now(); return }
    const elapsed = this.hiddenAt === null ? 0 : Date.now() - this.hiddenAt
    this.hiddenAt = null
    if (this.socket?.readyState !== WebSocket.OPEN) {
      this.reconnectImmediately()
      return
    }
    if (elapsed > 5_000) {
      this.clearPing(); this.heartbeat(true)
    }
  }

  constructor(private readonly options: RealtimeOptions) {
    this.authToken = options.token
  }

  updateToken(nextToken: string) {
    if (!nextToken || nextToken === this.authToken) return
    this.authToken = nextToken
    if (this.intentionallyClosed) return
    if (this.authenticated && this.socket?.readyState === WebSocket.OPEN) {
      this.pendingTokenRefresh = false
      this.send('auth.refresh', { token: nextToken })
      return
    }
    if (!this.socket || this.socket.readyState >= WebSocket.CLOSING) {
      this.reconnectImmediately()
      return
    }
    if (this.socket.readyState === WebSocket.OPEN) {
      this.pendingTokenRefresh = true
    }
  }

  connect() {
    this.intentionallyClosed = false
    window.addEventListener?.('online', this.reconnectImmediately)
    window.addEventListener?.('offline', this.handleOffline)
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', this.visibility)
      if (document.visibilityState === 'hidden') this.hiddenAt = Date.now()
    }
    this.open()
  }

  subscribe(serverId: number, channelId: number) {
    this.desiredSubscription = { serverId, channelId }
    this.syncSubscription()
  }

  unsubscribe() {
    this.desiredSubscription = null
    const current = this.activeSubscription ?? this.pendingSubscription
    const sent = this.authenticated && !!current
    if (sent && current) {
      this.unsubscribeRequestId = this.send('channel.unsubscribe', { server_id: current.serverId, channel_id: current.channelId })
      this.awaitingUnsubscribe = !!this.unsubscribeRequestId
    }
    this.activeSubscription = null
    this.pendingSubscription = null
    if (!sent) {
      this.awaitingUnsubscribe = false
      this.unsubscribeRequestId = null
    }
  }

  sendTyping(serverId: number, channelId: number) {
    return this.send('typing.start', { server_id: serverId, channel_id: channelId })
  }

  joinVoice(serverId: number, channelId: number, selfMute: boolean, selfDeaf: boolean, e2eeDeviceId?: string, resumeConnectionId?: string) {
    return this.send('voice.join', {
      server_id: serverId,
      channel_id: channelId,
      self_mute: selfMute,
      self_deaf: selfDeaf,
      supports_move: true,
      ...(e2eeDeviceId ? { e2ee_device_id: e2eeDeviceId } : {}),
      ...(resumeConnectionId ? { resume_connection_id: resumeConnectionId } : {}),
    })
  }

  moderateVoice(data: VoiceModeration) {
    return this.send('voice.moderate', data)
  }

  /** Sends a wrapped voice sender key to one device in the channel (FEAT-13). */
  sendE2EEKey(channelId: number, recipientUserId: number, recipientDeviceId: string, payload: string) {
    if (this.e2eeBatch && this.authenticated && this.socket?.readyState === WebSocket.OPEN) {
      this.pendingE2EEKeys.push({ channelId, recipient_user_id: recipientUserId, recipient_device_id: recipientDeviceId, payload })
      if (this.pendingE2EEKeys.length >= 256) this.flushE2EEKeys()
      else this.e2eeBatchTimer ??= setTimeout(() => this.flushE2EEKeys(), 10)
      return String(++this.requestSequence)
    }
    return this.send('e2ee.key', { channel_id: channelId, recipient_user_id: recipientUserId, recipient_device_id: recipientDeviceId, payload })
  }

  private clearE2EEKeys() {
    if (this.e2eeBatchTimer !== null) clearTimeout(this.e2eeBatchTimer)
    this.e2eeBatchTimer = null
    this.pendingE2EEKeys.length = 0
  }

  private flushE2EEKeys() {
    const pending = this.pendingE2EEKeys.splice(0)
    this.clearE2EEKeys()
    if (!this.authenticated) return
    const rooms = new Map<number, Omit<PendingE2EEKey, 'channelId'>[]>()
    for (const { channelId, ...key } of pending) {
      const keys = rooms.get(channelId) ?? []
      keys.push(key); rooms.set(channelId, keys)
    }
    for (const [channelId, keys] of rooms) {
      for (let offset = 0; offset < keys.length; offset += 32) this.send('e2ee.keys', { channel_id: channelId, keys: keys.slice(offset, offset + 32) })
    }
  }

  requestE2EEKey(channelId: number, recipientUserId: number, recipientDeviceId: string) {
    return this.send('e2ee.key_request', { channel_id: channelId, recipient_user_id: recipientUserId, recipient_device_id: recipientDeviceId })
  }

  updateVoiceState(selfMute: boolean, selfDeaf: boolean, selfVideo?: boolean) {
    return this.send('voice.state_update', { self_mute: selfMute, self_deaf: selfDeaf, ...(selfVideo === undefined ? {} : { self_video: selfVideo }) })
  }

  leaveVoice() {
    this.clearE2EEKeys()
    return this.send('voice.leave', {})
  }

  answerVoice(sdp: string) {
    return this.send('voice.webrtc_answer', { sdp })
  }

  sendVoiceICECandidate(candidate: VoiceICECandidate) {
    return this.send('voice.ice_candidate', candidate)
  }

  startStream(
    serverId: number,
    channelId: number,
    mode: StreamMode,
    codec: StreamCodec,
    hasAudio: boolean,
    renditions?: StreamRendition[],
  ) {
    return this.send('stream.start', {
      server_id: serverId,
      channel_id: channelId,
      mode,
      codec,
      has_audio: hasAudio,
      ...(renditions?.length ? { renditions } : {}),
    })
  }

  watchStream(serverId: number, channelId: number, capabilities?: StreamWatchCapabilities, publisherConnectionId?: string) {
    return this.send('stream.watch', {
      server_id: serverId,
      channel_id: channelId,
      ...(capabilities ?? {}),
      ...(publisherConnectionId ? { publisher_connection_id: publisherConnectionId } : {}),
    })
  }

  stopStream() {
    return this.send('stream.stop', {})
  }

  leaveStream() {
    return this.send('stream.leave', {})
  }

  answerStream(sdp: string) {
    return this.send('stream.webrtc_answer', { sdp })
  }

  sendStreamICECandidate(candidate: StreamICECandidate) {
    return this.send('stream.ice_candidate', candidate)
  }

  sendStreamP2POffer(targetConnectionId: string, sdp: string) {
    return this.send('stream.p2p_offer', { target_connection_id: targetConnectionId, sdp })
  }

  sendStreamP2PAnswer(targetConnectionId: string, sdp: string) {
    return this.send('stream.p2p_answer', { target_connection_id: targetConnectionId, sdp })
  }

  sendStreamP2PICECandidate(targetConnectionId: string, candidate: StreamICECandidate) {
    return this.send('stream.p2p_ice_candidate', { target_connection_id: targetConnectionId, ...candidate })
  }

  requestStreamP2PRestart(targetConnectionId: string) {
    return this.send('stream.p2p_restart', { target_connection_id: targetConnectionId })
  }

  /** Bounded viewer-initiated recovery for server-mode streams. */
  requestStreamRecovery(serverId: number, channelId: number, action: 'keyframe' | 'ice_restart') {
    return this.send('stream.recovery_request', { server_id: serverId, channel_id: channelId, action })
  }

  close() {
    clientDiagnostics.record('websocket', 'client_close', 'info', {
      ready_state: this.socket?.readyState ?? null,
    })
    this.intentionallyClosed = true
    if (this.reconnectTimer !== null) window.clearTimeout(this.reconnectTimer)
    this.reconnectTimer = null
    window.removeEventListener?.('online', this.reconnectImmediately)
    window.removeEventListener?.('offline', this.handleOffline)
    if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', this.visibility)
    this.hiddenAt = null
    this.resetSocket()?.close(1000, 'client closed')
  }

  private clearPing() {
    clearTimeout(this.pongTimer ?? undefined)
    this.pongTimer = null; this.pendingPing = null
  }

  private clearHeartbeat() {
    clearTimeout(this.connectTimer ?? undefined)
    this.connectTimer = null
    clearInterval(this.heartbeatTimer ?? undefined)
    this.heartbeatTimer = null; this.clearPing()
  }

  private resetSocket() {
    const socket = this.socket
    this.socket = null; this.clearHeartbeat()
    this.clearE2EEKeys(); this.e2eeBatch = false
    this.authenticated = this.awaitingUnsubscribe = this.pendingTokenRefresh = false
    this.unsubscribeRequestId = null
    this.activeSubscription = this.pendingSubscription = null
    return socket
  }

  private heartbeat(force = false) {
    if (!this.authenticated || this.pendingPing || (!force && Date.now() - this.lastMessageAt < 20_000)) return
    this.pendingPing = this.send('ping', {})
    if (this.pendingPing) this.pongTimer = setTimeout(() => this.abandonSocket('heartbeat_timeout'), 10_000)
  }

  private abandonSocket(reason: string) {
    clientDiagnostics.record('websocket', reason, 'warn')
    const socket = this.resetSocket()
    this.options.onStateChange('offline')
    if (!this.intentionallyClosed) this.scheduleReconnect()
    socket?.close(4000, reason)
  }

  private readonly handleOffline = () => {
    if (this.socket && !this.intentionallyClosed) this.abandonSocket('network_offline')
  }

  private readonly reconnectImmediately = () => {
    if (this.intentionallyClosed || this.socket?.readyState === WebSocket.OPEN) return
    if (this.reconnectTimer !== null) window.clearTimeout(this.reconnectTimer)
    this.reconnectTimer = null; this.attempts = 0
    this.resetSocket()?.close()
    this.open()
  }

  private open() {
    if (this.intentionallyClosed) return
    if (this.socket && this.socket.readyState < WebSocket.CLOSING) return
    clientDiagnostics.record('websocket', 'connecting', 'info', {
      attempt: this.attempts + 1,
    })
    this.resetSocket()
    this.options.onStateChange('connecting')
    const socket = new WebSocket(websocketUrl(this.options.baseUrl ?? ''))
    this.socket = socket
    this.connectTimer = setTimeout(() => {
      if (this.socket === socket && !this.authenticated && !this.intentionallyClosed) {
        this.abandonSocket('connect_timeout')
      }
    }, 12_000)

    socket.addEventListener('open', () => {
      if (this.socket !== socket) return
      clientDiagnostics.record('websocket', 'opened', 'info')
      this.send('auth', { token: this.authToken, message_sync: true, multi_streams: true })
    })

    socket.addEventListener('message', (event) => {
      if (this.socket !== socket) return
      this.lastMessageAt = Date.now()
      try {
        const payload = JSON.parse(String(event.data)) as RealtimeEvent
        if (this.pendingPing && payload.request_id === this.pendingPing && (payload.type === 'pong' || payload.type === 'error')) {
          this.clearPing(); return
        }
        clientDiagnostics.record('websocket', 'event_received', 'debug', {
          event_type: payload.type,
          request_id: payload.request_id ?? null,
          payload_bytes: typeof event.data === 'string' ? event.data.length : null,
        })
        if (payload.type === 'ready') {
          this.clearHeartbeat()
          this.heartbeatTimer = setInterval(() => this.heartbeat(), 25_000)
          this.attempts = 0
          this.authenticated = true
          if (this.pendingTokenRefresh) {
            this.pendingTokenRefresh = false
            this.send('auth.refresh', { token: this.authToken })
          }
          this.e2eeBatch = (payload.data as { e2ee_batch?: boolean } | undefined)?.e2ee_batch === true
          this.options.onStateChange('online')
          this.syncSubscription()
          this.options.onReady?.({ multipleStreams: (payload.data as { multi_streams?: boolean } | undefined)?.multi_streams === true })
          window.dispatchEvent(new Event('voxhold:ready'))
        } else if (payload.type === 'auth.refreshed') {
          // Token refreshed in-place on the live WebSocket.
        } else if (payload.type === 'channel.subscribed' && payload.data) {
          const data = payload.data as { server_id: number; channel_id: number }
          this.activeSubscription = { serverId: data.server_id, channelId: data.channel_id }
          this.pendingSubscription = null
          this.syncSubscription()
          this.options.onSubscribed?.()
        } else if (payload.type === 'channel.unsubscribed') {
          this.activeSubscription = null
          this.pendingSubscription = null
          this.awaitingUnsubscribe = false
          this.unsubscribeRequestId = null
          this.syncSubscription()
        } else if (payload.type === 'recording.updated' && payload.data) {
          this.options.onRecordingUpdated?.(payload.data as ChannelRecording)
        } else if (payload.type === 'avatar.updated' && payload.data) {
          this.options.onAvatarUpdated?.(payload.data as { user_id: number; version?: string | null })
        } else if (payload.type === 'channel.sync_required' && payload.data) {
          this.options.onSyncRequired?.(payload.data as { server_id: number; channel_id: number })
        } else if (payload.type?.startsWith('conversation.') || payload.type?.startsWith('community.')) {
          window.dispatchEvent(new CustomEvent('voxhold:feature-event', { detail: { type: payload.type, data: payload.data } }))
          if (payload.type !== 'conversation.call-signal') window.dispatchEvent(new CustomEvent('voxhold:community', { detail: { type: payload.type, data: payload.data } }))
        } else if (payload.type === 'attachments.changed') {
          window.dispatchEvent(new CustomEvent('voxhold:attachments', { detail: payload.data }))
        } else if (payload.type === 'notification.message' && payload.data) {
          this.options.onNotification?.(payload.data as MessageNotification)
          window.dispatchEvent(new CustomEvent('voxhold:notification', { detail: payload.data }))
        } else if (payload.type === 'notification.settings_updated' && payload.data) {
          this.options.onNotificationSettings?.(payload.data as NotificationSettings)
        } else if (payload.type === 'e2ee.key' && payload.data) {
          this.options.onE2EEKey?.(payload.data as E2EERelayEvent)
        } else if (payload.type === 'e2ee.key_request' && payload.data) {
          this.options.onE2EEKeyRequest?.(payload.data as E2EERelayEvent)
        } else if (payload.type === 'channel.activity' && payload.data) {
          this.options.onChannelActivity?.(payload.data as ChannelActivity)
        } else if (payload.type === 'typing' && payload.data) {
          window.dispatchEvent(new CustomEvent('voxhold:typing', { detail: payload.data }))
        } else if (payload.type === 'message.created' && payload.data) {
          const posted = payload.data as Message
          window.dispatchEvent(new CustomEvent('voxhold:typing', { detail: { channel_id: posted.channel_id, user_id: posted.author?.user_id, expires_at: 0 } }))
          this.options.onMessage(payload.data as Message)
        } else if (payload.type === 'message.reactions_changed' && payload.data) {
          this.options.onMessageReactions?.(payload.data as MessageReactions)
        } else if (payload.type === 'message.updated' && payload.data) {
          this.options.onMessageUpdated?.(payload.data as Message)
        } else if (payload.type === 'message.deleted' && payload.data) {
          this.options.onMessageDeleted?.(payload.data as MessageDeletedEvent)
        } else if (payload.type === 'message.pinned' && payload.data) {
          this.options.onMessagePinned?.(payload.data as MessagePinnedEvent)
        } else if (payload.type === 'message.unpinned' && payload.data) {
          this.options.onMessageUnpinned?.(payload.data as MessageDeletedEvent)
        } else if (payload.type === 'presence.snapshot' && payload.data) {
          this.options.onPresenceSnapshot?.(payload.data as PresenceSnapshot)
        } else if (payload.type === 'presence.updated' && payload.data) {
          this.options.onPresenceUpdated?.(payload.data as PresenceUpdate)
        } else if (payload.type === 'server.member_joined' && payload.data) {
          this.options.onServerMemberJoined?.(payload.data as ServerMemberChangedEvent)
        } else if (payload.type === 'server.member_role_updated' && payload.data) {
          window.dispatchEvent(new Event('voxhold:roles'))
          this.options.onServerMemberRoleUpdated?.(payload.data as ServerMemberChangedEvent)
        } else if (payload.type === 'server.member_removed' && payload.data) {
          this.options.onServerMemberRemoved?.(payload.data as ServerMemberRemovedEvent)
        } else if (payload.type === 'server.deleted' && payload.data) {
          this.options.onServerDeleted?.(payload.data as ServerDeletedEvent)
        } else if (payload.type === 'invitation.received' && payload.data) {
          this.options.onInvitationReceived?.(payload.data as InvitationReceivedEvent)
        } else if (payload.type === 'channels.changed' && payload.data) {
          window.dispatchEvent(new Event('voxhold:roles'))
          this.options.onChannelsChanged?.(payload.data as { server_id: number })
        } else if (payload.type === 'channel.created' && payload.data) {
          this.options.onChannelCreated?.(payload.data as Channel)
        } else if (payload.type === 'channel.updated' && payload.data) {
          this.options.onChannelUpdated?.(payload.data as Channel)
        } else if (payload.type === 'channel.deleted' && payload.data) {
          this.options.onChannelDeleted?.(payload.data as ChannelDeletedEvent)
        } else if (payload.type === 'read.snapshot' && payload.data) {
          this.options.onReadSnapshot?.(payload.data as ReadSnapshot)
        } else if (payload.type === 'channel.read_snapshot' && payload.data) {
          this.options.onChannelReadSnapshot?.(payload.data as ChannelReadSnapshot)
        } else if (payload.type === 'channel.read' && payload.data) {
          this.options.onChannelRead?.(payload.data as ChannelRead)
        } else if (payload.type === 'voice.joined' && payload.data) {
          this.options.onVoiceJoined?.(payload.data as VoiceJoined)
        } else if (payload.type === 'voice.left' && payload.data) {
          this.options.onVoiceLeft?.(payload.data as VoiceLeft)
        } else if (payload.type === 'voice.moderated') {
          this.options.onVoiceModerated?.(payload.request_id)
        } else if (payload.type === 'voice.participant_joined' && payload.data) {
          this.options.onVoiceParticipantJoined?.(payload.data as VoiceParticipant)
        } else if (payload.type === 'voice.participant_left' && payload.data) {
          this.options.onVoiceParticipantLeft?.(payload.data as VoiceLeft)
        } else if (payload.type === 'voice.state_updated' && payload.data) {
          this.options.onVoiceStateUpdated?.(payload.data as VoiceParticipant)
        } else if (payload.type === 'voice.snapshot' && payload.data) {
          this.options.onVoiceSnapshot?.(payload.data as VoiceSnapshot)
        } else if (payload.type === 'voice.webrtc_offer' && payload.data) {
          this.options.onVoiceWebRTCOffer?.(payload.data as VoiceWebRTCOffer)
        } else if (payload.type === 'voice.ice_candidate' && payload.data) {
          this.options.onVoiceICECandidate?.(payload.data as VoiceICECandidate)
        } else if (payload.type === 'voice.webrtc_closed' && payload.data) {
          this.options.onVoiceWebRTCClosed?.(payload.data as VoiceWebRTCClosed)
        } else if (payload.type === 'stream.started' && payload.data) {
          this.options.onStreamStarted?.(payload.data as ActiveStream)
        } else if (payload.type === 'stream.updated' && payload.data) {
          this.options.onStreamUpdated?.(payload.data as ActiveStream)
        } else if (payload.type === 'stream.stopped' && payload.data) {
          this.options.onStreamStopped?.(payload.data as StreamStopped)
        } else if (payload.type === 'stream.watching' && payload.data) {
          this.options.onStreamWatching?.(payload.data as StreamWatching)
        } else if (payload.type === 'stream.left' && payload.data) {
          this.options.onStreamLeft?.(payload.data as StreamStopped, payload.request_id)
        } else if (payload.type === 'stream.snapshot' && payload.data) {
          this.options.onStreamSnapshot?.(payload.data as StreamSnapshot)
        } else if (payload.type === 'stream.viewer_joined' && payload.data) {
          this.options.onStreamViewerJoined?.(payload.data as StreamViewer)
        } else if (payload.type === 'stream.viewer_left' && payload.data) {
          this.options.onStreamViewerLeft?.(payload.data as StreamViewer)
        } else if (payload.type === 'stream.webrtc_offer' && payload.data) {
          this.options.onStreamWebRTCOffer?.(payload.data as StreamWebRTCOffer)
        } else if (payload.type === 'stream.ice_candidate' && payload.data) {
          this.options.onStreamICECandidate?.(payload.data as StreamICECandidate)
        } else if (payload.type === 'stream.webrtc_closed' && payload.data) {
          this.options.onStreamWebRTCClosed?.(payload.data as StreamWebRTCClosed)
        } else if (payload.type === 'stream.p2p_offer' && payload.data) {
          this.options.onStreamP2POffer?.(payload.data as StreamP2PSession)
        } else if (payload.type === 'stream.p2p_answer' && payload.data) {
          this.options.onStreamP2PAnswer?.(payload.data as StreamP2PSession)
        } else if (payload.type === 'stream.p2p_ice_candidate' && payload.data) {
          this.options.onStreamP2PICECandidate?.(payload.data as StreamP2PICECandidate)
        } else if (payload.type === 'stream.p2p_restart' && payload.data) {
          this.options.onStreamP2PRestart?.(payload.data as StreamViewer)
        } else if (payload.type === 'error') {
          const data = payload.data as { code?: string; message?: string } | undefined
          if (payload.request_id && payload.request_id === this.unsubscribeRequestId) {
            this.awaitingUnsubscribe = false
            this.unsubscribeRequestId = null
            this.syncSubscription()
          }
          if (data?.code === 'unauthorized') this.options.onUnauthorized()
          this.options.onError?.({
            request_id: payload.request_id,
            code: data?.code ?? 'unknown_error',
            message: data?.message ?? 'Realtime server error',
          })
        }
      } catch (error) {
        clientDiagnostics.record('websocket', 'invalid_event', 'error', {
          error_name: error instanceof Error ? error.name : typeof error,
          payload_bytes: typeof event.data === 'string' ? event.data.length : null,
        })
        // A malformed server event is ignored; the connection remains usable.
      }
    })

    socket.addEventListener('close', (event) => {
      if (this.socket !== socket) return
      clientDiagnostics.record('websocket', 'closed', event.wasClean ? 'info' : 'warn', {
        code: event.code,
        was_clean: event.wasClean,
        intentionally_closed: this.intentionallyClosed,
      })
      this.resetSocket()
      this.options.onStateChange('offline')
      if (isAuthClose(event.code, event.reason)) {
        this.options.onUnauthorized()
        return
      }
      if (!this.intentionallyClosed) this.scheduleReconnect()
    })

    socket.addEventListener('error', () => {
      if (this.socket !== socket) return
      clientDiagnostics.record('websocket', 'socket_error', 'error', {
        ready_state: socket.readyState,
      })
      socket.close()
    })
  }

  private send(type: string, data: unknown): string | null {
    if (this.socket?.readyState !== WebSocket.OPEN) {
      clientDiagnostics.record('websocket', 'event_not_sent', 'warn', {
        event_type: type,
        ready_state: this.socket?.readyState ?? null,
      })
      return null
    }
    const requestId = String(++this.requestSequence)
    this.socket.send(JSON.stringify({ request_id: requestId, type, data }))
    clientDiagnostics.record('websocket', 'event_sent', 'debug', {
      event_type: type,
      request_id: requestId,
    })
    return requestId
  }

  private syncSubscription() {
    if (!this.authenticated || this.socket?.readyState !== WebSocket.OPEN) return
    if (this.awaitingUnsubscribe) return
    const desired = this.desiredSubscription
    const current = this.activeSubscription ?? this.pendingSubscription
    if (desired && current && desired.serverId === current.serverId && desired.channelId === current.channelId) return
    if (current) {
      this.send('channel.unsubscribe', { server_id: current.serverId, channel_id: current.channelId })
      this.activeSubscription = null
      this.pendingSubscription = null
      this.awaitingUnsubscribe = true
      return
    }
    if (desired) {
      this.send('channel.subscribe', { server_id: desired.serverId, channel_id: desired.channelId })
      this.pendingSubscription = desired
    }
  }

  private scheduleReconnect() {
    const delay = reconnectDelayMs(this.attempts) + Math.random() * 250
    this.attempts += 1
    clientDiagnostics.record('websocket', 'reconnect_scheduled', 'warn', {
      attempt: this.attempts,
      delay_ms: Math.round(delay),
    })
    this.reconnectTimer = window.setTimeout(() => this.open(), delay)
  }
}

/**
 * Server reasons that mean the session itself is gone. 1008 is also used for
 * rate limits and, by backends before 0.8, for a plain restart ("server is
 * shutting down"): those must reconnect, not log the user out.
 */
const AUTH_CLOSE_REASONS = new Set([
  'authentication required',
  'authentication must be the first event',
  'invalid authentication payload',
  'session token is required',
  'invalid or expired session',
  'session expired or revoked',
])

export function isAuthClose(code: number, reason: string | undefined) {
  return code === 1008 && AUTH_CLOSE_REASONS.has(reason ?? '')
}

/**
 * A server update restarts the backend in ~10–30 s while voice recovery keeps
 * the call for 60 s, so the first minute retries every few seconds; only a
 * longer outage backs off to 30 s.
 */
export function reconnectDelayMs(attempt: number) {
  if (attempt < 15) return Math.min(500 * 2 ** attempt, 5_000)
  return Math.min(5_000 * 2 ** (attempt - 15), 30_000)
}

export type { ConnectionState }
