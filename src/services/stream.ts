import type { StreamCodec, StreamDynamicRange, StreamICECandidate, StreamRendition } from '../domain/types'
import type { StreamPreferences } from './streamSettings'
import { selectedStreamResolution } from './streamSettings'
export { captureScreen, canRestrictOwnAudio, captureAudioMayIncludeVoice } from './screenCapture'
import { WebRTCRecoveryController, remoteDescriptionAcceptsCandidate } from './webrtcRecovery'
import { wireICECandidate } from './webrtcCandidate'
import { clientDiagnostics } from '../platform/clientDiagnostics'
import { cloneRTCConfiguration } from './webrtcConfig'
import { PublisherWatchdog } from './publisherWatchdog'
import { DecodeWatchdog, sampleInboundVideoStats } from './mediaRecovery'
import { tunePublisherRemoteDescription } from './sdpTuning'
import { readPeerStats } from './peerStats'
import { MediaQualityTracker, mediaAttemptID } from './mediaQuality'

/**
 * Viewers trade a little latency for smooth playback: without a target the
 * jitter buffer runs as small as possible and every network hiccup becomes a
 * visible stutter. Audio and video get the same target to stay in sync.
 */
const STREAM_JITTER_BUFFER_TARGET_MS = 120

export type StreamConnectionState = RTCPeerConnectionState

export interface StreamQualityStats {
  codec: string
  bitrateKbps: number
  framesPerSecond: number
  width: number
  height: number
  packetsLost: number
  qualityLimitationReason: 'none' | 'cpu' | 'bandwidth' | 'other' | ''
  dynamicRange?: StreamDynamicRange
}

interface MediaCallbacks {
  onRemoteStream?: (stream: MediaStream) => void
  onQualityStats?: (stats: StreamQualityStats) => void
  onConnectionStateChange: (state: StreamConnectionState) => void
  onError: (error: Error) => void
}

function browserCandidate(candidate: StreamICECandidate): RTCIceCandidateInit {
  return {
    candidate: candidate.candidate,
    sdpMid: candidate.sdp_mid ?? null,
    sdpMLineIndex: candidate.sdp_mline_index ?? null,
    usernameFragment: candidate.username_fragment ?? null,
  }
}

const STREAM_CODEC_MIME: Record<StreamCodec, string> = {
  vp8: 'video/vp8',
  vp9: 'video/vp9',
  h264: 'video/h264',
  av1: 'video/av1',
}

/** Compatibility-first auto order per RFC 7742: H.264 before VP8/VP9/AV1. */
const AUTO_CODEC_ORDER: StreamCodec[] = ['h264', 'vp8', 'vp9', 'av1']

export type CodecRole = 'send' | 'receive' | 'both'

/**
 * Tolerant fmtp parser: case-insensitive keys/values, tolerates spaces around
 * separators and values.
 */
function parseFmtp(fmtpLine: string | undefined | null): Map<string, string> {
  const result = new Map<string, string>()
  for (const part of (fmtpLine ?? '').split(';')) {
    const eq = part.indexOf('=')
    if (eq <= 0) continue
    const key = part.slice(0, eq).trim().toLowerCase()
    const value = part.slice(eq + 1).trim().toLowerCase()
    result.set(key, value)
  }
  return result
}

function isSupportedH264Fmtp(fmtpLine: string | undefined | null): boolean {
  const parameters = parseFmtp(fmtpLine)
  if (parameters.get('packetization-mode') !== '1') return false
  // Constrained Baseline (42e0xx) or legacy Baseline-compatible (4200xx).
  // The level byte must never be compared for exact equality.
  const profile = parameters.get('profile-level-id')?.replace(/\s+/g, '') ?? ''
  return /^42(e0|00)[0-9a-f]{2}$/.test(profile)
}

function codecCapabilities(
  capabilities: RTCRtpCapabilities | null | undefined,
  codec: StreamCodec,
  profile?: string,
) {
  return (capabilities?.codecs ?? []).filter((candidate) => {
    if (candidate.mimeType.toLowerCase() !== STREAM_CODEC_MIME[codec]) return false
    const format = candidate.sdpFmtpLine ?? ''
    if (codec === 'vp9') {
      const parsed = format === '' ? new Map<string, string>() : parseFmtp(format)
      const candidateProfile = parsed.get('profile-id') ?? '0'
      return candidateProfile === (profile || '0')
    }
    if (codec === 'h264') return isSupportedH264Fmtp(format)
    return true
  })
}

function capabilitiesForRole(role: CodecRole) {
  const getSender = typeof RTCRtpSender !== 'undefined' && typeof RTCRtpSender.getCapabilities === 'function'
  const getReceiver = typeof RTCRtpReceiver !== 'undefined' && typeof RTCRtpReceiver.getCapabilities === 'function'
  const sender = getSender && role !== 'receive' ? RTCRtpSender.getCapabilities('video') : null
  const receiver = getReceiver && role !== 'send' ? RTCRtpReceiver.getCapabilities('video') : null
  return { sender, receiver }
}

export function supportedStreamCodecs(role: CodecRole = 'both'): StreamCodec[] {
  const { sender, receiver } = capabilitiesForRole(role)
  return AUTO_CODEC_ORDER.filter((codec) => {
    // Role-aware: publishing checks the sender, viewing checks the receiver;
    // only 'both' demands support on both sides.
    if (role !== 'receive' && codecCapabilities(sender, codec).length === 0) return false
    if (role !== 'send' && codecCapabilities(receiver, codec).length === 0) return false
    return true
  })
}

export function selectedStreamCodec(preferences: StreamPreferences, role: CodecRole = 'send'): StreamCodec {
  const supported = supportedStreamCodecs(role)
  if (preferences.codec !== 'auto') {
    if (!supported.includes(preferences.codec)) throw new Error(`Кодек ${preferences.codec.toUpperCase()} не поддерживается этим браузером`)
    return preferences.codec
  }
  const automatic = AUTO_CODEC_ORDER.find((codec) => supported.includes(codec))
  if (!automatic) throw new Error('Браузер не поддерживает видеокодеки трансляции')
  return automatic
}

/**
 * Moves the selected primary codecs to the front of the FULL unchanged
 * capability list. RTX/RED/FEC and other primary codecs are never removed:
 * filtering the list would disable RTX retransmission and FEC negotiation.
 */
function reorderCodecPreferences(
  capabilities: RTCRtpCapabilities | null | undefined,
  codec: StreamCodec,
  profile?: string,
) {
  const selected = codecCapabilities(capabilities, codec, profile)
  if (!capabilities || !selected.length) return null
  const selectedIds = new Set(selected.map((item) => item.mimeType.toLowerCase() + '|' + (item.sdpFmtpLine ?? '')))
  const rest = (capabilities.codecs ?? []).filter(
    (item) => !selectedIds.has(item.mimeType.toLowerCase() + '|' + (item.sdpFmtpLine ?? '')),
  )
  return [...selected, ...rest]
}

function preferCodec(transceiver: RTCRtpTransceiver, codec: StreamCodec, profile?: string) {
  if (!transceiver.setCodecPreferences || typeof RTCRtpReceiver.getCapabilities !== 'function') {
    clientDiagnostics.record('webrtc', 'stream_codec_preferences_unavailable', 'warn', { codec })
    return
  }
  const reordered = reorderCodecPreferences(RTCRtpReceiver.getCapabilities('video'), codec, profile)
  if (!reordered) {
    clientDiagnostics.record('webrtc', 'stream_codec_unavailable', 'warn', { codec })
    return
  }
  try {
    transceiver.setCodecPreferences(reordered)
  } catch (error) {
    clientDiagnostics.record('webrtc', 'stream_codec_preferences_failed', 'warn', {
      codec,
      error_name: error instanceof Error ? error.name : typeof error,
    })
  }
}

async function configureSender(sender: RTCRtpSender, preferences: StreamPreferences, withPriority: boolean, sourceSettings?: MediaTrackSettings) {
  const track = sender.track
  if (!track) return
  const parameters = sender.getParameters()
  if (!parameters.encodings.length) return
  const encoding = parameters.encodings[0]
  if (!encoding) return
  if (track.kind === 'video') {
    track.contentHint = preferences.content === 'motion' ? 'motion' : 'detail'
    encoding.maxBitrate = preferences.videoBitrateKbps * 1000
    encoding.maxFramerate = preferences.frameRate
    const size = selectedStreamResolution(preferences)
    const source = sourceSettings ?? track.getSettings?.()
    // Some capture sources accept applyConstraints without resizing. Enforce
    // the output bound in the encoder too, using source dimensions to avoid
    // double scaling a pipeline whose next smaller frame is still in flight.
    encoding.scaleResolutionDownBy = Math.max(1, (source?.width ?? size.width) / size.width, (source?.height ?? size.height) / size.height)
    // Text stays readable when frame rate drops first; games and video stay
    // smooth when the encoder may lower resolution and frame rate together.
    parameters.degradationPreference = preferences.content === 'motion' ? 'balanced' : 'maintain-resolution'
  } else if (track.kind === 'audio') {
    encoding.maxBitrate = preferences.audioBitrateKbps * 1000
  }
  if (withPriority) {
    // The stream is the only media of its connection: favour it in the
    // browser's bitrate allocation and mark its packets for DSCP queuing.
    encoding.priority = 'high'
    encoding.networkPriority = 'high'
  }
  await sender.setParameters(parameters)
}

async function applySenderLimits(sender: RTCRtpSender, preferences: StreamPreferences, sourceSettings?: MediaTrackSettings) {
  try {
    await configureSender(sender, preferences, true, sourceSettings)
  } catch {
    // An engine that rejects priorities must still receive the bitrate caps.
    await configureSender(sender, preferences, false, sourceSettings)
  }
}

interface VideoRTPStats extends RTCStats {
  isRemote?: boolean
  kind?: string
  mediaType?: string
  bytesSent?: number
  bytesReceived?: number
  framesPerSecond?: number
  frameWidth?: number
  frameHeight?: number
  packetsLost?: number
  codecId?: string
  qualityLimitationReason?: string
}

interface CodecStats extends RTCStats {
  mimeType?: string
}

interface MediaRTPDiagnosticStats extends RTCStats {
  kind?: string
  mediaType?: string
  isRemote?: boolean
  bytesSent?: number
  bytesReceived?: number
  packetsSent?: number
  packetsReceived?: number
  packetsLost?: number
  jitter?: number
  framesPerSecond?: number
  frameWidth?: number
  frameHeight?: number
  audioLevel?: number
  concealedSamples?: number
  totalSamplesReceived?: number
  qualityLimitationReason?: string
  trackIdentifier?: string
  encoderImplementation?: string
}

function monitorPeerDiagnostics(
  peer: RTCPeerConnection,
  context: Record<string, unknown>,
) {
  const quality = new MediaQualityTracker()
  let sampling = false
  const sample = async () => {
    if (sampling || peer.connectionState === 'closed' || typeof peer.getStats !== 'function') return
    sampling = true
    try {
      const report = await readPeerStats(peer)
      const reports: Array<Record<string, unknown>> = []
      report.forEach((raw) => {
        const stats = raw as MediaRTPDiagnosticStats
        if (
          stats.isRemote
          || (stats.type !== 'inbound-rtp' && stats.type !== 'outbound-rtp')
          || (stats.kind !== 'audio' && stats.kind !== 'video'
            && stats.mediaType !== 'audio' && stats.mediaType !== 'video')
        ) return
        const inbound = stats.type === 'inbound-rtp'
        reports.push({
          direction: inbound ? 'inbound' : 'outbound',
          kind: stats.kind ?? stats.mediaType ?? '',
          track_id: stats.trackIdentifier ?? '',
          bytes: inbound ? stats.bytesReceived ?? 0 : stats.bytesSent ?? 0,
          packets: inbound ? stats.packetsReceived ?? 0 : stats.packetsSent ?? 0,
          packets_lost: stats.packetsLost ?? 0,
          jitter: stats.jitter ?? 0,
          audio_level: stats.audioLevel ?? null,
          concealed_samples: stats.concealedSamples ?? null,
          total_samples_received: stats.totalSamplesReceived ?? null,
          frames_per_second: stats.framesPerSecond ?? null,
          width: stats.frameWidth ?? null,
          height: stats.frameHeight ?? null,
          quality_limitation_reason: stats.qualityLimitationReason ?? '',
          encoder_implementation: stats.encoderImplementation ?? '',
        })
      })
      clientDiagnostics.record('media', 'stream_rtp_stats', 'info', {
        ...context,
        connection_state: peer.connectionState,
        // Background tabs throttle timers and frame callbacks; correlating
        // frame rate with visibility separates that from encoder limits.
        page_visibility: typeof document === 'undefined' ? '' : document.visibilityState,
        page_focused: typeof document === 'undefined' ? null : document.hasFocus(),
        quality: quality.sample(report),
        reports,
      })
    } catch (error) {
      clientDiagnostics.record('media', 'stream_stats_failed', 'debug', {
        ...context,
        error_name: error instanceof Error ? error.name : typeof error,
      })
    } finally {
      sampling = false
    }
  }
  const timer = window.setInterval(() => { void sample() }, 15_000)
  // Sample shortly after a tab switch, once framesPerSecond covers the new state.
  let visibilityTimer: number | null = null
  const visibilityChanged = () => {
    if (visibilityTimer !== null) window.clearTimeout(visibilityTimer)
    visibilityTimer = window.setTimeout(() => { visibilityTimer = null; void sample() }, 3_000)
  }
  if (typeof document !== 'undefined') document.addEventListener('visibilitychange', visibilityChanged)
  return () => {
    window.clearInterval(timer)
    if (visibilityTimer !== null) window.clearTimeout(visibilityTimer)
    if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', visibilityChanged)
  }
}

function monitorVideoQuality(
  peer: RTCPeerConnection,
  direction: 'outbound-rtp' | 'inbound-rtp',
  callback: ((stats: StreamQualityStats) => void) | undefined,
) {
  if (!callback) return () => undefined

  let previousBytes: number | null = null
  let previousTimestamp: number | null = null
  let sampling = false
  // Screen capture only produces frames when the picture changes, so raw
  // per-sample FPS and bitrate jump around; people read the moving average.
  let smoothedFps: number | null = null
  let smoothedKbps: number | null = null
  const smooth = (previous: number | null, value: number) => previous === null ? value : previous * 0.6 + value * 0.4

  const sample = async () => {
    if (sampling || peer.connectionState === 'closed') return
    sampling = true
    try {
      const report = await readPeerStats(peer, 1_900)
      let video: VideoRTPStats | undefined
      report.forEach((value) => {
        const candidate = value as VideoRTPStats
        if (
          candidate.type === direction
          && (candidate.kind === 'video' || candidate.mediaType === 'video')
          && !candidate.isRemote
        ) video = candidate
      })
      if (!video) return

      const bytes = direction === 'outbound-rtp' ? video.bytesSent : video.bytesReceived
      let bitrateKbps = 0
      if (
        typeof bytes === 'number'
        && previousBytes !== null
        && previousTimestamp !== null
        && video.timestamp > previousTimestamp
      ) {
        bitrateKbps = Math.max(0, Math.round(
          ((bytes - previousBytes) * 8) / (video.timestamp - previousTimestamp),
        ))
      }
      if (typeof bytes === 'number') {
        previousBytes = bytes
        previousTimestamp = video.timestamp
      }

      const codecReport = video.codecId
        ? report.get(video.codecId) as CodecStats | undefined
        : undefined
      const rawReason = video.qualityLimitationReason ?? ''
      const qualityLimitationReason = (
        rawReason === 'none'
        || rawReason === 'cpu'
        || rawReason === 'bandwidth'
        || rawReason === 'other'
      ) ? rawReason : ''

      smoothedFps = smooth(smoothedFps, video.framesPerSecond ?? 0)
      if (bitrateKbps > 0) smoothedKbps = smooth(smoothedKbps, bitrateKbps)

      callback({
        codec: codecReport?.mimeType?.replace(/^video\//i, '').toUpperCase() ?? '',
        bitrateKbps: Math.round(smoothedKbps ?? 0),
        framesPerSecond: Math.round(smoothedFps),
        width: video.frameWidth ?? 0,
        height: video.frameHeight ?? 0,
        packetsLost: Math.max(0, video.packetsLost ?? 0),
        qualityLimitationReason,
      })
    } catch {
      // getStats is diagnostic only and must never interrupt the stream.
    } finally {
      sampling = false
    }
  }

  void sample()
  const timer = window.setInterval(() => void sample(), 2000)
  return () => window.clearInterval(timer)
}

async function applyAllSenderLimits(peer: RTCPeerConnection, preferences: StreamPreferences, sourceSettings?: MediaTrackSettings) {
  await Promise.all(peer.getSenders().map((sender) => applySenderLimits(sender, preferences, sourceSettings).catch(() => undefined)))
}

async function applyLiveSenderLimits(peer: RTCPeerConnection, preferences: StreamPreferences, sourceSettings?: MediaTrackSettings) {
  const senders = peer.getSenders().filter((sender) => sender.track)
  if (!senders.some((sender) => sender.track?.kind === 'video' && sender.getParameters().encodings.length)) throw new Error('Дождитесь подключения трансляции')
  await Promise.all(senders.map(async (sender) => {
    await applySenderLimits(sender, preferences, sourceSettings)
    if (sender.track?.kind === 'video') sender.track.contentHint = preferences.content === 'motion' ? 'motion' : 'detail'
  }))
}

function wirePeer(
  peer: RTCPeerConnection,
  callbacks: MediaCallbacks,
  onConnectionState?: (state: StreamConnectionState) => void,
  diagnosticContext: Record<string, unknown> = {},
) {
  const remote = new MediaStream()
  diagnosticContext = { ...diagnosticContext, media_attempt_id: diagnosticContext.media_attempt_id ?? mediaAttemptID() }
  clientDiagnostics.record('webrtc', 'stream_connection_attempt', 'info', diagnosticContext)
  const startedAt = performance.now()
  let connectedOnce = false
  let recoveryStartedAt: number | null = null
  peer.ontrack = (event) => {
    const receiver = event.receiver as (RTCRtpReceiver & { jitterBufferTarget?: number | null }) | undefined
    if (receiver && 'jitterBufferTarget' in receiver) {
      try {
        receiver.jitterBufferTarget = STREAM_JITTER_BUFFER_TARGET_MS
      } catch {
        // Optional playout hint; playback works without it.
      }
    }
    if (!remote.getTracks().some((track) => track.id === event.track.id)) {
      remote.addTrack(event.track)
      // This aggregate is modified with addTrack(), which does not emit the
      // native addtrack event. Keep playback gain aware of late audio tracks.
      remote.dispatchEvent?.(new Event('voxhold:tracks-changed'))
      clientDiagnostics.record('media', 'stream_remote_track_added', 'info', {
        ...diagnosticContext,
        track_id: event.track.id,
        kind: event.track.kind,
        muted: event.track.muted,
        ready_state: event.track.readyState,
        remote_track_count: remote.getTracks().length,
      })
      event.track.addEventListener('mute', () => {
        clientDiagnostics.record('media', 'stream_remote_track_muted', 'warn', {
          ...diagnosticContext,
          track_id: event.track.id,
          kind: event.track.kind,
        })
      })
      event.track.addEventListener('unmute', () => {
        clientDiagnostics.record('media', 'stream_remote_track_unmuted', 'info', {
          ...diagnosticContext,
          track_id: event.track.id,
          kind: event.track.kind,
        })
      })
      event.track.addEventListener('ended', () => {
        clientDiagnostics.record('media', 'stream_remote_track_ended', 'warn', {
          ...diagnosticContext,
          track_id: event.track.id,
          kind: event.track.kind,
        })
        remote.removeTrack(event.track)
        remote.dispatchEvent?.(new Event('voxhold:tracks-changed'))
      }, { once: true })
    }
    // Always expose one stable aggregate. Browsers may return a different
    // event.streams[0] object for a track added during renegotiation; forwarding
    // only the newest object can drop audio or video that was attached earlier.
    callbacks.onRemoteStream?.(remote)
  }
  peer.onconnectionstatechange = () => {
    const connected = peer.connectionState === 'connected'
    const recovering = peer.connectionState === 'disconnected' || peer.connectionState === 'failed'
    if (recovering && connectedOnce && recoveryStartedAt === null) recoveryStartedAt = performance.now()
    clientDiagnostics.record('webrtc', 'stream_connection_state', peer.connectionState === 'failed' ? 'error' : 'info', {
      ...diagnosticContext,
      connection_state: peer.connectionState,
      ice_connection_state: peer.iceConnectionState,
      signaling_state: peer.signalingState,
      connection_ms: connected && !connectedOnce ? Math.round(performance.now() - startedAt) : null,
      recovery_ms: connected && recoveryStartedAt !== null ? Math.round(performance.now() - recoveryStartedAt) : null,
    })
    if (connected) { connectedOnce = true; recoveryStartedAt = null }
    callbacks.onConnectionStateChange(peer.connectionState)
    onConnectionState?.(peer.connectionState)
  }
  peer.oniceconnectionstatechange = () => {
    clientDiagnostics.record('webrtc', 'stream_ice_state', peer.iceConnectionState === 'failed' ? 'error' : 'debug', {
      ...diagnosticContext,
      ice_connection_state: peer.iceConnectionState,
    })
  }
}

interface ServerSessionOptions extends MediaCallbacks {
  localStream?: MediaStream
  /** Publisher video tracks and rendition metadata use the same stable order. */
  renditions?: StreamRendition[]
  preferences: StreamPreferences
  codec: StreamCodec
  iceConfiguration?: RTCConfiguration
  onAnswer: (sdp: string) => void
  onICECandidate: (candidate: StreamICECandidate) => void
  /** Server-mode viewer only: bounded recovery request to the backend. */
  onRequestRecovery?: (action: 'keyframe' | 'ice_restart') => void
  /** Server-mode viewer only: one full leaveStream -> watchStream recreation. */
  onRequestRewatch?: () => void
  onPublisherStalled?: () => Promise<void>
}

export class BrowserServerStreamSession {
  private readonly peer: RTCPeerConnection
  private readonly pendingCandidates: StreamICECandidate[] = []
  private offerQueue = Promise.resolve()
  private tracksAdded = false
  private sourceSettings?: MediaTrackSettings
  private closed = false
  private readonly stopQualityMonitor: () => void
  private readonly stopDiagnosticMonitor: () => void
  private readonly watchdog: DecodeWatchdog | null
  private readonly publisherWatchdog: PublisherWatchdog | null

  constructor(private readonly options: ServerSessionOptions) {
    this.peer = new RTCPeerConnection(
      options.iceConfiguration ? cloneRTCConfiguration(options.iceConfiguration) : {},
    )
    const context = {
      transport: 'server',
      media_attempt_id: mediaAttemptID(),
      role: options.localStream ? 'publisher' : 'viewer',
    }
    wirePeer(this.peer, options, (state) => { if (!options.localStream && state === 'connected') options.onRequestRecovery?.('keyframe') }, context)
    this.publisherWatchdog = options.localStream && options.onPublisherStalled ? new PublisherWatchdog(this.peer, options.onPublisherStalled) : null
    this.publisherWatchdog?.start()
    if (!options.localStream) {
      // Viewer-only: detect RTP flowing but no decodable frames (black live).
      this.watchdog = new DecodeWatchdog({
        getSample: () => sampleInboundVideoStats(this.peer),
        getConnectionState: () => this.peer.connectionState,
        requestKeyframe: () => options.onRequestRecovery?.('keyframe'),
        requestIceRestart: () => options.onRequestRecovery?.('ice_restart'),
        requestFullRewatch: () => options.onRequestRewatch?.(),
      })
      this.watchdog.start()
    } else {
      this.watchdog = null
    }
    this.stopQualityMonitor = monitorVideoQuality(
      this.peer,
      options.localStream ? 'outbound-rtp' : 'inbound-rtp',
      options.onQualityStats,
    )
    this.stopDiagnosticMonitor = monitorPeerDiagnostics(this.peer, context)
    this.peer.onicecandidate = (event) => {
      if (!event.candidate) return
      clientDiagnostics.record('webrtc', 'stream_local_ice', 'debug', {
        ...context,
        type: event.candidate.type ?? null,
        protocol: event.candidate.protocol ?? null,
      })
      const candidate = wireICECandidate(event.candidate)
      if (candidate) options.onICECandidate(candidate)
    }
  }

  recoverPlayback() { this.watchdog?.recoverPlayback() }

  updatePreferences(preferences: StreamPreferences, sourceSettings?: MediaTrackSettings) {
    const operation = this.offerQueue.then(async () => {
      if (this.closed || !this.options.localStream || !this.tracksAdded) throw new Error('Дождитесь подключения трансляции')
      await applyLiveSenderLimits(this.peer, preferences, sourceSettings)
      this.options.preferences = preferences
      this.sourceSettings = sourceSettings
    })
    this.offerQueue = operation.catch(() => undefined)
    return operation
  }

  async replacePublisherVideoTrack(track: MediaStreamTrack) {
    if (this.closed || !this.options.localStream) throw new Error('Трансляция уже завершена')
    const sender = this.peer.getSenders().find((value) => value.track?.kind === 'video')
    if (!sender) throw new Error('Видеодорожка трансляции ещё не согласована')
    await sender.replaceTrack(track)
    if (this.closed) return
    this.options.localStream.getVideoTracks().forEach((old) => this.options.localStream!.removeTrack(old))
    this.options.localStream.addTrack(track)
    await applyAllSenderLimits(this.peer, this.options.preferences, this.sourceSettings)
  }

  acceptOffer(sdp: string) {
    const operation = this.offerQueue.then(async () => {
      if (this.closed) return
      clientDiagnostics.record('webrtc', 'stream_offer_received', 'debug', {
        transport: 'server',
        role: this.options.localStream ? 'publisher' : 'viewer',
        sdp_bytes: sdp.length,
        pending_ice_count: this.pendingCandidates.length,
      })
      await this.peer.setRemoteDescription({
        type: 'offer',
        sdp: this.options.localStream ? tunePublisherRemoteDescription(sdp, this.options.preferences, true) : sdp,
      })
      if (this.closed) return
      const pending = this.pendingCandidates.splice(0)
      for (const candidate of pending) {
        if (this.closed) return
        if (remoteDescriptionAcceptsCandidate(this.peer, candidate)) {
          try {
            await this.peer.addIceCandidate(browserCandidate(candidate))
          } catch (error) {
            clientDiagnostics.record('webrtc', 'stream_ice_candidate_rejected', 'debug', {
              transport: 'server',
              reason: error instanceof Error ? error.message : String(error),
            })
          }
        }
      }
      if (this.closed) return
      if (this.options.localStream && !this.tracksAdded) {
        const videoTracks = this.options.localStream.getVideoTracks()
        const audioTracks = this.options.localStream.getAudioTracks()
        for (const [index, track] of videoTracks.entries()) {
          if (this.closed) return
          const rendition = this.options.renditions?.[index]
          const transceiver = this.peer.getTransceivers().find((item) => item.receiver.track.kind === 'video' && !item.sender.track)
          if (transceiver) {
            transceiver.direction = 'sendonly'
            await transceiver.sender.replaceTrack(track)
            if (this.closed) return
            preferCodec(transceiver, rendition?.codec ?? this.options.codec, rendition?.profile)
          } else {
            const created = this.peer.addTransceiver(track, { direction: 'sendonly', streams: [this.options.localStream] })
            preferCodec(created, rendition?.codec ?? this.options.codec, rendition?.profile)
          }
        }
        for (const track of audioTracks) {
          if (this.closed) return
          const transceiver = this.peer.getTransceivers().find((item) => item.receiver.track.kind === 'audio' && !item.sender.track)
          if (transceiver) {
            transceiver.direction = 'sendonly'
            await transceiver.sender.replaceTrack(track)
            if (this.closed) return
          } else {
            this.peer.addTransceiver(track, { direction: 'sendonly', streams: [this.options.localStream] })
          }
        }
        this.tracksAdded = true
      }
      const answer = await this.peer.createAnswer()
      if (this.closed) return
      await this.peer.setLocalDescription(answer)
      if (this.closed) return
      await applyAllSenderLimits(this.peer, this.options.preferences, this.sourceSettings)
      if (this.closed) return
      const localSDP = this.peer.localDescription?.sdp
      if (!localSDP) throw new Error('Браузер не создал SDP-ответ трансляции')
      clientDiagnostics.record('webrtc', 'stream_answer_created', 'debug', {
        transport: 'server',
        role: this.options.localStream ? 'publisher' : 'viewer',
        sdp_bytes: localSDP.length,
      })
      this.options.onAnswer(localSDP)
    })
    this.offerQueue = operation.catch((error: unknown) => {
      if (!this.closed) this.options.onError(asError(error, 'Не удалось согласовать серверную трансляцию'))
    })
    return this.offerQueue
  }

  async addICECandidate(candidate: StreamICECandidate) {
    if (this.closed) return
    if (!remoteDescriptionAcceptsCandidate(this.peer, candidate)) {
      if (this.pendingCandidates.length < 64) this.pendingCandidates.push(candidate)
      clientDiagnostics.record('webrtc', 'stream_remote_ice_buffered', 'debug', {
        transport: 'server',
        pending_ice_count: this.pendingCandidates.length,
      })
      return
    }
    try {
      await this.peer.addIceCandidate(browserCandidate(candidate))
    } catch (error) {
      clientDiagnostics.record('webrtc', 'stream_ice_candidate_rejected', 'debug', {
        transport: 'server',
        reason: error instanceof Error ? error.message : String(error),
      })
    }
  }

  close() {
    if (this.closed) return
    this.closed = true
    clientDiagnostics.record('webrtc', 'stream_session_closed', 'info', {
      transport: 'server',
      role: this.options.localStream ? 'publisher' : 'viewer',
    })
    this.watchdog?.stop()
    this.publisherWatchdog?.stop()
    this.stopQualityMonitor()
    this.stopDiagnosticMonitor()
    this.peer.close()
    this.pendingCandidates.length = 0
  }
}

interface P2PPublisherOptions extends MediaCallbacks {
  localStream: MediaStream
  preferences: StreamPreferences
  codec: StreamCodec
  iceConfiguration?: RTCConfiguration
  onOffer: (targetConnectionId: string, sdp: string) => void
  onICECandidate: (targetConnectionId: string, candidate: StreamICECandidate) => void
}

interface PeerState {
  peer: RTCPeerConnection
  pendingCandidates: StreamICECandidate[]
  stopQualityMonitor: () => void
  stopDiagnosticMonitor: () => void
  recovery: WebRTCRecoveryController
  operation: Promise<void>
}

export class BrowserP2PStreamPublisher {
  private readonly peers = new Map<string, PeerState>()
  private closed = false
  private settingsQueue = Promise.resolve()
  private sourceSettings?: MediaTrackSettings

  constructor(private readonly options: P2PPublisherOptions) {}

  updatePreferences(preferences: StreamPreferences, sourceSettings?: MediaTrackSettings) {
    const update = this.settingsQueue.then(async () => {
      if (this.closed) throw new Error('Трансляция уже завершена')
      await Promise.all([...this.peers.entries()].map(([id, state]) => {
        const operation = state.operation.then(async () => {
          if (this.peers.get(id) !== state) return
          try { await applyLiveSenderLimits(state.peer, preferences, sourceSettings) }
          catch (error) { if (this.peers.get(id) === state) throw error }
        })
        state.operation = operation.catch(() => undefined)
        return operation
      }))
      if (this.closed) throw new Error('Трансляция уже завершена')
      this.options.preferences = preferences
      this.sourceSettings = sourceSettings
    })
    this.settingsQueue = update.catch(() => undefined)
    return update
  }

  async addViewer(connectionId: string) {
    await this.settingsQueue
    if (this.closed) return
    if (this.peers.has(connectionId)) {
      this.restartViewer(connectionId)
      return
    }
    const peer = new RTCPeerConnection(
      this.options.iceConfiguration ? cloneRTCConfiguration(this.options.iceConfiguration) : {},
    )
    const state: PeerState = {
      peer,
      pendingCandidates: [],
      stopQualityMonitor: monitorVideoQuality(
        peer,
        'outbound-rtp',
        this.options.onQualityStats,
      ),
      stopDiagnosticMonitor: monitorPeerDiagnostics(peer, {
        transport: 'p2p',
        role: 'publisher',
        peer_connection_id: connectionId,
      }),
      recovery: new WebRTCRecoveryController(),
      operation: Promise.resolve(),
    }
    this.peers.set(connectionId, state)
    wirePeer(
      peer,
      this.options,
      (connectionState) => {
        this.handlePeerConnectionState(connectionId, state, connectionState)
      },
      { transport: 'p2p', role: 'publisher', peer_connection_id: connectionId },
    )
    peer.onicecandidate = (event) => {
      if (!event.candidate) return
      clientDiagnostics.record('webrtc', 'stream_local_ice', 'debug', {
        transport: 'p2p',
        role: 'publisher',
        peer_connection_id: connectionId,
        type: event.candidate.type ?? null,
        protocol: event.candidate.protocol ?? null,
      })
      const candidate = wireICECandidate(event.candidate)
      if (candidate) this.options.onICECandidate(connectionId, candidate)
    }
    for (const track of this.options.localStream.getTracks()) {
      const transceiver = peer.addTransceiver(track, { direction: 'sendonly', streams: [this.options.localStream] })
      if (track.kind === 'video') preferCodec(transceiver, this.options.codec)
    }
    try {
      await this.negotiate(connectionId, state, false)
    } catch (error) {
      this.removeViewer(connectionId)
      clientDiagnostics.record('webrtc', 'stream_p2p_viewer_failed', 'warn', {
        peer_connection_id: connectionId,
        reason: error instanceof Error ? error.message : String(error),
      })
    }
  }

  acceptAnswer(connectionId: string, sdp: string) {
    const state = this.peers.get(connectionId)
    if (!state || this.closed) return
    const operation = state.operation.then(async () => {
      if (this.closed || this.peers.get(connectionId) !== state) return
      await state.peer.setRemoteDescription({
        type: 'answer',
        sdp: tunePublisherRemoteDescription(sdp, this.options.preferences, true),
      })
      if (this.closed || this.peers.get(connectionId) !== state) return
      clientDiagnostics.record('webrtc', 'stream_answer_received', 'debug', {
        transport: 'p2p',
        role: 'publisher',
        peer_connection_id: connectionId,
        sdp_bytes: sdp.length,
      })
      const pending = state.pendingCandidates.splice(0)
      for (const candidate of pending) {
        if (this.closed || this.peers.get(connectionId) !== state) return
        if (remoteDescriptionAcceptsCandidate(state.peer, candidate)) {
          try {
            await state.peer.addIceCandidate(browserCandidate(candidate))
          } catch (error) {
            clientDiagnostics.record('webrtc', 'stream_ice_candidate_rejected', 'debug', {
              transport: 'p2p',
              peer_connection_id: connectionId,
              reason: error instanceof Error ? error.message : String(error),
            })
          }
        }
      }
    })
    state.operation = operation.catch((error: unknown) => {
      if (!this.closed && this.peers.get(connectionId) === state) {
        this.removeViewer(connectionId)
        clientDiagnostics.record('webrtc', 'stream_p2p_viewer_failed', 'warn', {
          peer_connection_id: connectionId,
          reason: error instanceof Error ? error.message : String(error),
        })
      }
    })
    return operation
  }

  async addICECandidate(connectionId: string, candidate: StreamICECandidate) {
    const state = this.peers.get(connectionId)
    if (!state || this.closed) return
    if (!remoteDescriptionAcceptsCandidate(state.peer, candidate)) {
      if (state.pendingCandidates.length < 64) state.pendingCandidates.push(candidate)
      return
    }
    try {
      await state.peer.addIceCandidate(browserCandidate(candidate))
    } catch (error) {
      clientDiagnostics.record('webrtc', 'stream_ice_candidate_rejected', 'debug', {
        transport: 'p2p',
        peer_connection_id: connectionId,
        reason: error instanceof Error ? error.message : String(error),
      })
    }
  }

  removeViewer(connectionId: string) {
    const state = this.peers.get(connectionId)
    state?.recovery.stop()
    state?.stopQualityMonitor()
    state?.stopDiagnosticMonitor()
    state?.peer.close()
    this.peers.delete(connectionId)
  }

  close() {
    if (this.closed) return
    this.closed = true
    this.peers.forEach(({ peer, stopQualityMonitor, stopDiagnosticMonitor, recovery }) => {
      recovery.stop()
      stopQualityMonitor()
      stopDiagnosticMonitor()
      peer.close()
    })
    this.peers.clear()
  }

  restartViewer(connectionId: string) {
    if (this.closed) return
    const state = this.peers.get(connectionId)
    if (!state) {
      void this.addViewer(connectionId)
      return
    }
    this.startPeerRecovery(connectionId, state, true)
  }

  private handlePeerConnectionState(
    connectionId: string,
    state: PeerState,
    connectionState: RTCPeerConnectionState,
  ) {
    if (this.closed || this.peers.get(connectionId) !== state) return
    if (connectionState === 'connected') state.recovery.stop()
    else if (connectionState === 'disconnected') this.startPeerRecovery(connectionId, state, false)
    else if (connectionState === 'failed') this.startPeerRecovery(connectionId, state, true)
  }

  private startPeerRecovery(connectionId: string, state: PeerState, immediate: boolean) {
    state.recovery.start(
      immediate,
      () => this.negotiate(connectionId, state, true),
      () => {
        if (this.peers.get(connectionId) === state && state.peer.connectionState !== 'connected') {
          this.removeViewer(connectionId)
        }
      },
    )
  }

  private negotiate(connectionId: string, state: PeerState, restartICE: boolean) {
    const operation = state.operation.then(async () => {
      if (this.closed || this.peers.get(connectionId) !== state) return
      // A lost answer leaves the offer pending forever; an ICE restart must
      // roll it back instead of silently skipping every recovery attempt.
      if (restartICE && state.peer.signalingState === 'have-local-offer') {
        await state.peer.setLocalDescription({ type: 'rollback' })
      }
      if (state.peer.signalingState !== 'stable') return
      if (restartICE) state.peer.restartIce()
      const offer = await state.peer.createOffer(restartICE ? { iceRestart: true } : undefined)
      await state.peer.setLocalDescription(offer)
      await applyAllSenderLimits(state.peer, this.options.preferences, this.sourceSettings)
      const localSDP = state.peer.localDescription?.sdp
      if (!localSDP) throw new Error('Браузер не создал P2P SDP-предложение')
      clientDiagnostics.record('webrtc', 'stream_offer_created', 'debug', {
        transport: 'p2p',
        role: 'publisher',
        peer_connection_id: connectionId,
        ice_restart: restartICE,
        sdp_bytes: localSDP.length,
      })
      this.options.onOffer(connectionId, localSDP)
    })
    state.operation = operation.catch(() => undefined)
    return operation
  }
}

interface P2PViewerOptions extends MediaCallbacks {
  iceConfiguration?: RTCConfiguration
  onAnswer: (targetConnectionId: string, sdp: string) => void
  onICECandidate: (targetConnectionId: string, candidate: StreamICECandidate) => void
  onRestartRequest: (targetConnectionId: string) => void
}

export class BrowserP2PStreamViewer {
  private state: PeerState | null = null
  private publisherConnectionId = ''
  private closed = false

  constructor(private readonly options: P2PViewerOptions) {}

  async acceptOffer(connectionId: string, sdp: string) {
    if (this.closed) return
    if (
      this.state
      && (this.state.peer.connectionState === 'failed' || this.state.peer.connectionState === 'closed')
    ) this.disposeState()
    if (!this.state) {
      const peer = new RTCPeerConnection(
        this.options.iceConfiguration ? cloneRTCConfiguration(this.options.iceConfiguration) : {},
      )
      const state: PeerState = {
        peer,
        pendingCandidates: [],
        stopQualityMonitor: monitorVideoQuality(
          peer,
          'inbound-rtp',
          this.options.onQualityStats,
        ),
        stopDiagnosticMonitor: monitorPeerDiagnostics(peer, {
          transport: 'p2p',
          role: 'viewer',
          peer_connection_id: connectionId,
        }),
        recovery: new WebRTCRecoveryController(),
        operation: Promise.resolve(),
      }
      this.state = state
      this.publisherConnectionId = connectionId
      wirePeer(
        peer,
        this.options,
        (connectionState) => {
          this.handleConnectionState(state, connectionState)
        },
        { transport: 'p2p', role: 'viewer', peer_connection_id: connectionId },
      )
      peer.onicecandidate = (event) => {
        if (!event.candidate) return
        clientDiagnostics.record('webrtc', 'stream_local_ice', 'debug', {
          transport: 'p2p',
          role: 'viewer',
          peer_connection_id: connectionId,
          type: event.candidate.type ?? null,
          protocol: event.candidate.protocol ?? null,
        })
        const candidate = wireICECandidate(event.candidate)
        if (candidate) this.options.onICECandidate(connectionId, candidate)
      }
    }
    if (connectionId !== this.publisherConnectionId) return
    const state = this.state
    const operation = state.operation.then(async () => {
      if (this.closed || this.state !== state) return
      await state.peer.setRemoteDescription({ type: 'offer', sdp })
      clientDiagnostics.record('webrtc', 'stream_offer_received', 'debug', {
        transport: 'p2p',
        role: 'viewer',
        peer_connection_id: connectionId,
        sdp_bytes: sdp.length,
      })
      const pending = state.pendingCandidates.splice(0)
      for (const candidate of pending) {
        if (this.closed || this.state !== state) return
        if (remoteDescriptionAcceptsCandidate(state.peer, candidate)) {
          try {
            await state.peer.addIceCandidate(browserCandidate(candidate))
          } catch (error) {
            clientDiagnostics.record('webrtc', 'stream_ice_candidate_rejected', 'debug', {
              transport: 'p2p',
              peer_connection_id: connectionId,
              reason: error instanceof Error ? error.message : String(error),
            })
          }
        }
      }
      if (this.closed || this.state !== state) return
      const answer = await state.peer.createAnswer()
      if (this.closed || this.state !== state) return
      await state.peer.setLocalDescription(answer)
      if (this.closed || this.state !== state) return
      const localSDP = state.peer.localDescription?.sdp
      if (!localSDP) throw new Error('Браузер не создал P2P SDP-ответ')
      clientDiagnostics.record('webrtc', 'stream_answer_created', 'debug', {
        transport: 'p2p',
        role: 'viewer',
        peer_connection_id: connectionId,
        sdp_bytes: localSDP.length,
      })
      this.options.onAnswer(connectionId, localSDP)
    })
    state.operation = operation.catch((error: unknown) => {
      if (!this.closed && this.state === state) {
        this.options.onError(asError(error, 'Не удалось принять P2P-трансляцию'))
      }
    })
    return operation
  }

  async addICECandidate(connectionId: string, candidate: StreamICECandidate) {
    if (this.closed || connectionId !== this.publisherConnectionId || !this.state) return
    if (!remoteDescriptionAcceptsCandidate(this.state.peer, candidate)) {
      if (this.state.pendingCandidates.length < 64) this.state.pendingCandidates.push(candidate)
      return
    }
    try {
      await this.state.peer.addIceCandidate(browserCandidate(candidate))
    } catch (error) {
      clientDiagnostics.record('webrtc', 'stream_ice_candidate_rejected', 'debug', {
        transport: 'p2p',
        peer_connection_id: connectionId,
        reason: error instanceof Error ? error.message : String(error),
      })
    }
  }

  close() {
    if (this.closed) return
    this.closed = true
    this.disposeState()
  }

  private handleConnectionState(state: PeerState, connectionState: RTCPeerConnectionState) {
    if (this.closed || this.state !== state) return
    if (connectionState === 'connected') state.recovery.stop()
    else if (connectionState === 'disconnected') this.startRecovery(state, false)
    else if (connectionState === 'failed') this.startRecovery(state, true)
  }

  private startRecovery(state: PeerState, immediate: boolean) {
    state.recovery.start(
      immediate,
      () => {
        if (this.publisherConnectionId) this.options.onRestartRequest(this.publisherConnectionId)
      },
      () => {
        if (this.state === state && state.peer.connectionState !== 'connected') {
          this.options.onError(new Error('Не удалось восстановить P2P-трансляцию после потери сети'))
        }
      },
    )
  }

  private disposeState() {
    this.state?.recovery.stop()
    this.state?.stopQualityMonitor()
    this.state?.stopDiagnosticMonitor()
    this.state?.peer.close()
    this.state = null
  }
}

function asError(value: unknown, fallback: string) {
  return value instanceof Error ? value : new Error(fallback)
}

export { streamErrorMessage } from './streamErrors'
