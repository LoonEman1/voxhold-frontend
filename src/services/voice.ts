import { voiceSupported } from './voiceEnvironment'
import { voiceTrackOwners } from './voiceTrackOwners'
import type { VoiceICECandidate } from '../domain/types'
import { normalizeVoicePreferences, type VoicePreferences } from './voiceSettings'
import { remoteDescriptionAcceptsCandidate } from './webrtcRecovery'
import { wireICECandidate } from './webrtcCandidate'
import { clientDiagnostics } from '../platform/clientDiagnostics'
import { cloneRTCConfiguration } from './webrtcConfig'
import type { BrowserVoiceInput } from './voiceInput'
import { readPeerStats } from './peerStats'
import { MediaQualityTracker, mediaAttemptID } from './mediaQuality'
import type { E2EEMediaTransform } from './e2ee/mediaTransform'
import { CameraCapture, configureCameraSender, type CameraQuality } from './camera'
import { AudioPlaybackMixer } from './audioPlaybackMixer'


export type VoiceMediaConnectionState = 'new' | 'connecting' | 'connected' | 'disconnected' | 'failed' | 'closed'

interface VoiceMediaOptions {
  onCamera?: (stream: MediaStream | null) => void
  onRemoteCamera?: (connectionId: string, stream: MediaStream | null) => void
  /** The pre-started microphone capture. The session never closes it. */
  input: BrowserVoiceInput
  /** Runtime ICE configuration loaded from the backend; empty means host-only. */
  iceConfiguration?: RTCConfiguration
  onAnswer: (sdp: string) => void
  onICECandidate: (candidate: VoiceICECandidate) => void
  onConnectionStateChange: (state: VoiceMediaConnectionState) => void
  onError: (error: Error) => void
  /** A failed microphone swap must preserve the peer and remote playback. */
  onInputError?: (error: Error) => void
  onInputLevel?: (level: number) => void
  onRemoteLevels?: (levels: VoiceRemoteLevel[]) => void
  /** Browser blocked audible playback; the UI should offer an explicit action. */
  onPlaybackBlocked?: () => void
  /**
   * End-to-end encryption (FEAT-13): every audio sender and receiver goes
   * through the worker, and the receiver -> connection owner map tells it whose
   * key decrypts each receiver.
   */
  e2ee?: {
    media: E2EEMediaTransform
    onReceiverOwners: (owners: ReadonlyMap<string, string>) => void
  }
}

interface VoiceRemoteOutput {
  stream: MediaStream
  track: MediaStreamTrack
  audio: HTMLAudioElement
}

interface VoiceRemoteAnalyser {
  source: MediaStreamAudioSourceNode
  analyser: AnalyserNode
  values: Uint8Array<ArrayBuffer>
}

export interface VoiceRemoteLevel {
  connectionId: string
  level: number
}

export interface VoicePlaybackReferenceSource {
  id: string
  stream: MediaStream
  gain: number
}

interface AudioRTPDiagnosticStats extends RTCStats {
  kind?: string
  mediaType?: string
  isRemote?: boolean
  bytesReceived?: number
  bytesSent?: number
  packetsReceived?: number
  packetsSent?: number
  packetsLost?: number
  jitter?: number
  audioLevel?: number
  totalAudioEnergy?: number
  totalSamplesDuration?: number
  concealedSamples?: number
  totalSamplesReceived?: number
  jitterBufferDelay?: number
  jitterBufferEmittedCount?: number
  trackIdentifier?: string
}

function audioRTPDiagnostics(report: RTCStatsReport) {
  const values: Array<Record<string, unknown>> = []
  report.forEach((raw) => {
    const stats = raw as AudioRTPDiagnosticStats
    if (
      stats.isRemote
      || (stats.type !== 'inbound-rtp' && stats.type !== 'outbound-rtp')
      || (stats.kind !== 'audio' && stats.mediaType !== 'audio')
    ) return
    values.push({
      direction: stats.type === 'inbound-rtp' ? 'inbound' : 'outbound',
      track_id: stats.trackIdentifier ?? '',
      bytes: stats.type === 'inbound-rtp' ? stats.bytesReceived ?? 0 : stats.bytesSent ?? 0,
      packets: stats.type === 'inbound-rtp' ? stats.packetsReceived ?? 0 : stats.packetsSent ?? 0,
      packets_lost: stats.packetsLost ?? 0,
      jitter: stats.jitter ?? 0,
      audio_level: stats.audioLevel ?? null,
      concealed_samples: stats.concealedSamples ?? null,
      total_samples_received: stats.totalSamplesReceived ?? null,
      jitter_buffer_delay: stats.jitterBufferDelay ?? null,
      jitter_buffer_emitted_count: stats.jitterBufferEmittedCount ?? null,
    })
  })
  return values
}

function toBrowserCandidate(candidate: VoiceICECandidate): RTCIceCandidateInit {
  return {
    candidate: candidate.candidate,
    sdpMid: candidate.sdp_mid ?? null,
    sdpMLineIndex: candidate.sdp_mline_index ?? null,
    usernameFragment: candidate.username_fragment ?? null,
  }
}

/**
 * Owns only the peer connection, its sender and the remote outputs. It accepts
 * an existing BrowserVoiceInput so that signalling reconnect can recreate the
 * peer while keeping the already granted microphone.
 */
export class BrowserVoiceSession {
  private readonly recordingListeners = new Set<() => void>()
  private readonly playbackReferenceListeners = new Set<() => void>()
  recordingAudioTracks() {
    if (this.closed) return []
    const own = this.options.input.currentTrack()
    return [...(own ? [own] : []), ...Array.from(this.remoteOutputs.values(), (output) => output.track)]
  }
  subscribeRecordingAudio(listener: () => void) {
    this.recordingListeners.add(listener)
    return () => { this.recordingListeners.delete(listener) }
  }
  playbackReferenceSources(): VoicePlaybackReferenceSource[] {
    if (this.closed) return []
    return Array.from(this.remoteOutputs, ([id, output]) => ({
      id,
      stream: output.audio.srcObject instanceof MediaStream ? output.audio.srcObject : output.stream,
      gain: this.selfDeaf || output.audio.muted ? 0 : output.audio.volume,
    }))
  }
  subscribePlaybackReferences(listener: () => void) {
    this.playbackReferenceListeners.add(listener)
    return () => { this.playbackReferenceListeners.delete(listener) }
  }
  private notifyPlaybackReferences() {
    this.playbackReferenceListeners.forEach((listener) => listener())
  }
  private readonly qualityTracker = new MediaQualityTracker()
  private readonly mediaAttemptId = mediaAttemptID()
  private readonly startedAt = performance.now()
  private connectedOnce = false
  private recoveryStartedAt: number | null = null
  private peer: RTCPeerConnection | null = null
  private inputSender: RTCRtpSender | null = null
  private cameraSender: RTCRtpSender | null = null
  private camera: CameraCapture
  private readonly remoteCameras = new Map<string, MediaStream>()
  private readonly remoteOutputs = new Map<string, VoiceRemoteOutput>()
  private readonly playback = new AudioPlaybackMixer(
    () => this.options.onPlaybackBlocked?.(),
    () => this.notifyPlaybackReferences(),
  )
  // The server names every relayed track "audio-<connectionId>" in the offer
  // msid, which lets us attribute remote audio levels to room participants.
  private readonly midOwners = new Map<string, string>()
  private readonly trackOwners = new Map<string, string>()
  private readonly remoteTransceivers = new Map<string, RTCRtpTransceiver>()
  private readonly receiverIds = new WeakMap<RTCRtpReceiver, string>()
  private nextReceiverId = 0
  private levelsSampling = false
  private remoteAudioSamples = new Map<string, { energy: number; duration: number }>()
  private analysis: { context: AudioContext; sink: GainNode } | null = null
  private readonly remoteAnalysers = new Map<string, VoiceRemoteAnalyser>()
  // Per-user loudness multiplier keyed by the server connection id (0..2).
  private readonly remoteGains = new Map<string, number>()
  private levelTimer: number | null = null
  private preferences: VoicePreferences | null = null
  private pendingRemoteCandidates: VoiceICECandidate[] = []
  private offerQueue: Promise<void> = Promise.resolve()
  private statsTimer: number | null = null
  private statsSampling = false
  private closed = false
  private selfMute = false
  private selfDeaf = false
  private autoplayRetryAttached = false
  private autoplayRetryHandler: (() => void) | null = null
  private unsubscribeInput: (() => void) | null = null
  private readonly visibilityHandler = () => {
    if (this.closed || typeof document === 'undefined') return
    if (document.visibilityState === 'hidden') {
      this.remoteAudioSamples.clear()
      if (this.levelTimer !== null) window.clearInterval(this.levelTimer)
      this.levelTimer = null
    } else if (document.visibilityState === 'visible') { this.resumeAudio(); this.ensureLevelTimer() }
  }

  constructor(private readonly options: VoiceMediaOptions) {
    this.camera = new CameraCapture((stream) => {
      if (!stream) void this.cameraSender?.replaceTrack(null).catch(() => undefined)
      this.options.onCamera?.(stream)
    })
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', this.visibilityHandler)
    }
  }

  static supported() {
    return voiceSupported()
  }

  static outputSelectionSupported() {
    return typeof HTMLMediaElement !== 'undefined' && 'setSinkId' in HTMLMediaElement.prototype
  }

  async start(selfMute: boolean, selfDeaf: boolean, preferences: VoicePreferences) {
    if (this.peer || this.closed) throw new Error('Voice session is already initialized')
    if (!BrowserVoiceSession.supported()) {
      throw new Error('Голосовые каналы требуют современный браузер и защищённое HTTPS-соединение')
    }
    const track = this.options.input.currentTrack()
    const stream = this.options.input.currentStream()
    if (!track || !stream || !this.options.input.isHealthy) {
      throw new Error('Микрофон не готов: запустите захват перед стартом сессии')
    }

    this.selfMute = selfMute
    this.selfDeaf = selfDeaf
    this.preferences = normalizeVoicePreferences(preferences)
    clientDiagnostics.record('webrtc', 'voice_starting', 'info', {
      media_attempt_id: this.mediaAttemptId,
      self_mute: selfMute,
      self_deaf: selfDeaf,
      bitrate_kbps: this.preferences.bitrateKbps,
      selected_input: !!this.preferences.inputDeviceId,
      selected_output: !!this.preferences.outputDeviceId,
      noise_suppression_mode: this.preferences.noiseSuppressionMode,
    })

    this.options.input.setState(!selfMute)

    const baseConfiguration = this.options.iceConfiguration ? cloneRTCConfiguration(this.options.iceConfiguration) : {}
    const peer = new RTCPeerConnection(this.options.e2ee ? this.options.e2ee.media.peerConfiguration(baseConfiguration) : baseConfiguration)
    this.peer = peer
    const inputSettings = track.getSettings?.() ?? {}
    clientDiagnostics.record('media', 'voice_input_ready', 'info', {
      sample_rate: inputSettings.sampleRate ?? null,
      channel_count: inputSettings.channelCount ?? null,
      echo_cancellation: inputSettings.echoCancellation ?? null,
      noise_suppression: inputSettings.noiseSuppression ?? null,
      auto_gain_control: inputSettings.autoGainControl ?? null,
    })
    this.inputSender = peer.addTrack(track, stream)
    // Before negotiation: no clear frame may leave once encryption is on.
    this.options.e2ee?.media.attachSender(this.inputSender, 'audio')
    // addTrack also creates a receiver. Attach before the first negotiation:
    // Chromium can otherwise keep that receiver on its untransformed path
    // when an initially recvonly SFU m-line later starts sending audio.
    this.refreshRemoteOwners()
    await this.applySenderBitrate(this.preferences.bitrateKbps).catch(() => {
      // Keep voice available in WebViews that do not expose encoding controls.
    })
    peer.onicecandidate = ({ candidate }) => {
      if (!candidate || this.closed) return
      clientDiagnostics.record('webrtc', 'voice_local_ice', 'debug', {
        type: candidate.type ?? null,
        protocol: candidate.protocol ?? null,
      })
      const wireCandidate = wireICECandidate(candidate)
      if (wireCandidate) this.options.onICECandidate(wireCandidate)
    }

    peer.ontrack = ({ track: remoteTrack, transceiver }) => {
      if (!this.closed && remoteTrack.kind === 'video') {
        if (transceiver) this.remoteTransceivers.set(remoteTrack.id, transceiver)
        this.remoteCameras.set(remoteTrack.id, new MediaStream([remoteTrack]))
        this.refreshRemoteOwners()
        remoteTrack.addEventListener('ended', () => {
          const owner = this.trackOwners.get(remoteTrack.id)
          if (owner) this.options.onRemoteCamera?.(owner, null)
          this.remoteCameras.delete(remoteTrack.id)
          this.remoteTransceivers.delete(remoteTrack.id)
          this.trackOwners.delete(remoteTrack.id)
        }, { once: true })
        return
      }
      if (this.closed || remoteTrack.kind !== 'audio') return
      if (transceiver) this.remoteTransceivers.set(remoteTrack.id, transceiver)
      this.refreshRemoteOwners()
      if (this.remoteOutputs.has(remoteTrack.id)) return
      const connectionId = transceiver?.mid != null ? this.midOwners.get(transceiver.mid) : undefined
      if (connectionId) this.trackOwners.set(remoteTrack.id, connectionId)
      const media = new MediaStream([remoteTrack])
      const audio = document.createElement('audio')
      audio.autoplay = true
      audio.muted = this.selfDeaf
      audio.setAttribute('aria-hidden', 'true')
      audio.className = 'voice-audio-output'
      audio.srcObject = media
      this.playback.setVolume(audio, media, this.remoteAudioVolume(connectionId))
      const output = { stream: media, track: remoteTrack, audio }
      this.remoteOutputs.set(remoteTrack.id, output)
      this.recordingListeners.forEach((listener) => listener())
      this.notifyPlaybackReferences()
      document.body.append(audio)
      clientDiagnostics.record('media', 'voice_remote_track_added', 'info', {
        track_id: remoteTrack.id,
        muted: remoteTrack.muted,
        ready_state: remoteTrack.readyState,
        remote_track_count: this.remoteOutputs.size,
      })
      remoteTrack.addEventListener('mute', () => {
        clientDiagnostics.record('media', 'voice_remote_track_muted', 'warn', { track_id: remoteTrack.id })
      })
      remoteTrack.addEventListener('unmute', () => {
        clientDiagnostics.record('media', 'voice_remote_track_unmuted', 'info', { track_id: remoteTrack.id })
      })
      remoteTrack.addEventListener('ended', () => {
        clientDiagnostics.record('media', 'voice_remote_track_ended', 'warn', { track_id: remoteTrack.id })
        this.removeRemoteOutput(remoteTrack.id, output)
      }, { once: true })
      void this.applyOutputDevice(this.preferences?.outputDeviceId ?? '', audio).catch(() => {
        // Keep the default output when the selected device disappeared.
      })
      this.ensureLevelTimer()
      this.playRemoteAudio(output, 'track_added')
    }

    peer.onconnectionstatechange = () => {
      const connected = peer.connectionState === 'connected'
      if (this.connectedOnce && (peer.connectionState === 'disconnected' || peer.connectionState === 'failed') && this.recoveryStartedAt === null) this.recoveryStartedAt = performance.now()
      clientDiagnostics.record('webrtc', 'voice_connection_state', peer.connectionState === 'failed' ? 'error' : 'info', {
        media_attempt_id: this.mediaAttemptId,
        connection_ms: connected && !this.connectedOnce ? Math.round(performance.now() - this.startedAt) : null,
        recovery_ms: connected && this.recoveryStartedAt !== null ? Math.round(performance.now() - this.recoveryStartedAt) : null,
        connection_state: peer.connectionState,
        ice_connection_state: peer.iceConnectionState,
        ice_gathering_state: peer.iceGatheringState,
        signaling_state: peer.signalingState,
      })
      if (connected) { this.connectedOnce = true; this.recoveryStartedAt = null }
      if (peer.connectionState === 'connected') void this.sampleStats()
      if (!this.closed) this.options.onConnectionStateChange(peer.connectionState)
    }
    peer.oniceconnectionstatechange = () => {
      clientDiagnostics.record('webrtc', 'voice_ice_state', peer.iceConnectionState === 'failed' ? 'error' : 'debug', {
        ice_connection_state: peer.iceConnectionState,
      })
    }
    peer.onicegatheringstatechange = () => {
      clientDiagnostics.record('webrtc', 'voice_ice_gathering_state', 'debug', {
        ice_gathering_state: peer.iceGatheringState,
      })
    }

    // A replacement track (device restored/retry) is swapped into the sender
    // without touching the rest of the session.
    this.unsubscribeInput = this.options.input.subscribe((nextTrack) => {
      void this.handleInputReplacement(nextTrack)
    })
    this.statsTimer = window.setInterval(() => { void this.sampleStats() }, 15_000)
  }

  private async handleInputReplacement(nextTrack: MediaStreamTrack) {
    const sender = this.inputSender
    if (!sender || this.closed) return
    nextTrack.enabled = !this.selfMute
    try {
      await sender.replaceTrack(nextTrack)
      this.recordingListeners.forEach((listener) => listener())
      clientDiagnostics.record('media', 'voice_input_sender_replaced', 'info')
    } catch (error) {
      if (!this.closed) {
        clientDiagnostics.record('media', 'voice_input_sender_replace_failed', 'warn', { error_name: error instanceof Error ? error.name : 'Error' })
        this.options.onInputError?.(error instanceof Error ? error : new Error('Не удалось заменить микрофон в сессии'))
      }
    }
  }

  private rememberOfferTracks(sdp: string) {
    this.midOwners.clear()
    voiceTrackOwners(sdp).forEach((owner, mid) => this.midOwners.set(mid, owner))
  }

  // Receivers may keep a browser-generated track ID when an existing m-line
  // starts sending or is reused. Refresh ownership after EVERY accepted offer,
  // even when the browser does not deliver another track event.
  private refreshRemoteOwners() {
    const receiverOwners = new Map<string, string>()
    this.peer?.getTransceivers?.().forEach((transceiver) => {
      this.remoteTransceivers.set(transceiver.receiver.track.id, transceiver)
    })
    this.remoteTransceivers.forEach((transceiver, trackId) => {
      const owner = transceiver.mid !== null ? this.midOwners.get(transceiver.mid) : undefined
      if (this.options.e2ee && (transceiver.receiver.track.kind === 'audio' || transceiver.receiver.track.kind === 'video')) {
        // mid may be null during ontrack, and track labels may be supplied by
        // a later offer. The native receiver keeps the same worker identity.
        let receiverId = this.receiverIds.get(transceiver.receiver)
        if (!receiverId) {
          receiverId = `voice-receiver-${++this.nextReceiverId}`
          this.receiverIds.set(transceiver.receiver, receiverId)
        }
        this.options.e2ee.media.attachReceiver(transceiver.receiver, transceiver.receiver.track.kind, receiverId)
        if (owner) receiverOwners.set(receiverId, owner)
      }
      const previous = this.trackOwners.get(trackId)
      const camera = this.remoteCameras.get(trackId)
      if (camera) {
        if (previous && previous !== owner) this.options.onRemoteCamera?.(previous, null)
        if (owner) this.options.onRemoteCamera?.(owner, camera)
      }
      if (owner) this.trackOwners.set(trackId, owner)
      else this.trackOwners.delete(trackId)
      const output = this.remoteOutputs.get(trackId)
      if (output) this.playback.setVolume(output.audio, output.stream, this.remoteAudioVolume(owner))
      if (output && owner !== previous) clientDiagnostics.record('media', 'voice_remote_track_owner', 'debug', {
        track_id: trackId, mid: transceiver.mid, mapped: !!owner,
      })
    })
    if (this.remoteOutputs.size > 0) this.notifyPlaybackReferences()
    this.options.e2ee?.onReceiverOwners(receiverOwners)
  }

  private attachRemoteAnalyser(trackId: string, media: MediaStream) {
    if (!this.options.onRemoteLevels || typeof AudioContext === 'undefined') return
    try {
      if (!this.analysis) {
        const context = new AudioContext({ latencyHint: 'interactive' })
        const sink = context.createGain()
        sink.gain.value = 0
        sink.connect(context.destination)
        this.analysis = { context, sink }
      }
      const { context, sink } = this.analysis
      const source = context.createMediaStreamSource(media)
      const analyser = context.createAnalyser()
      analyser.fftSize = 512
      analyser.smoothingTimeConstant = 0.55
      source.connect(analyser)
      analyser.connect(sink)
      this.remoteAnalysers.set(trackId, { source, analyser, values: new Uint8Array(analyser.fftSize) })
      if (context.state === 'suspended') void context.resume().catch(() => undefined)
      this.ensureLevelTimer()
    } catch {
      // Level metering is best-effort; voice keeps working without it.
    }
  }

  private detachRemoteAnalyser(trackId: string) {
    const entry = this.remoteAnalysers.get(trackId)
    if (!entry) return
    this.remoteAnalysers.delete(trackId)
    this.trackOwners.delete(trackId)
    try {
      entry.source.disconnect()
      entry.analyser.disconnect()
    } catch {
      // The node may already be detached with its context.
    }
  }

  private ensureLevelTimer() {
    if (this.closed || !this.peer || this.levelTimer !== null || !this.options.onRemoteLevels || typeof document !== 'undefined' && document.visibilityState === 'hidden') return
    this.levelTimer = window.setInterval(() => { void this.sampleRemoteLevels() }, 200)
  }

  private async sampleRemoteLevels() {
    if (this.closed || this.levelsSampling || typeof document !== 'undefined' && document.visibilityState === 'hidden') return
    this.levelsSampling = true
    const values = new Map<string, number>()
    try {
      if (this.peer && typeof this.peer.getStats === 'function') {
        const report = await readPeerStats(this.peer, 150)
        if (this.closed || typeof document !== 'undefined' && document.visibilityState === 'hidden') return
        const samples = new Map<string, { energy: number; duration: number }>()
        report.forEach((raw) => {
          const stats = raw as AudioRTPDiagnosticStats
          const { trackIdentifier, totalAudioEnergy: energy, totalSamplesDuration: duration } = stats
          if (stats.type !== 'inbound-rtp' || (stats.kind !== 'audio' && stats.mediaType !== 'audio') || !trackIdentifier || !this.remoteOutputs.has(trackIdentifier)) return
          let amplitude = stats.audioLevel
          if (typeof energy === 'number' && typeof duration === 'number') {
            samples.set(stats.id, { energy, duration })
            const previous = this.remoteAudioSamples.get(stats.id)
            // Measure the whole polling interval so speech between reads still counts.
            if (previous && energy >= previous.energy && duration >= previous.duration) {
              const elapsed = duration - previous.duration
              amplitude = elapsed > 0 ? Math.max(amplitude ?? 0, Math.sqrt((energy - previous.energy) / elapsed)) : undefined
            }
          }
          if (amplitude !== undefined && Number.isFinite(amplitude)) {
            const level = Math.min(1, Math.max(0, amplitude) * 4.5)
            values.set(trackIdentifier, Math.max(values.get(trackIdentifier) ?? 0, level))
          }
        })
        this.remoteAudioSamples = samples
      }
    } catch { /* The analyser can still meter audio when getStats is unavailable. */ }
    finally { this.levelsSampling = false }
    if (this.closed || typeof document !== 'undefined' && document.visibilityState === 'hidden') return
    const levels = new Map<string, number>()
    this.remoteOutputs.forEach((output, trackId) => {
      const connectionId = this.trackOwners.get(trackId)
      if (!connectionId) return
      let measured = values.get(trackId)
      if (measured === undefined && !output.track.muted && output.track.readyState !== 'ended') {
        if (!this.remoteAnalysers.has(trackId)) this.attachRemoteAnalyser(trackId, output.stream)
        measured = this.analyseRemoteLevel(trackId)
      }
      const level = output.track.muted || output.track.readyState === 'ended'
        ? 0
        : measured ?? 0
      levels.set(connectionId, Math.max(levels.get(connectionId) ?? 0, level))
    })
    this.options.onRemoteLevels?.(Array.from(levels, ([connectionId, level]) => ({ connectionId, level })))
  }

  private analyseRemoteLevel(trackId: string) {
    const entry = this.remoteAnalysers.get(trackId)
    if (!entry || this.analysis?.context.state !== 'running') return 0
    entry.analyser.getByteTimeDomainData(entry.values)
    let energy = 0
    for (const value of entry.values) energy += ((value - 128) / 128) ** 2
    return Math.min(1, Math.sqrt(energy / entry.values.length) * 4.5)
  }

  private playRemoteAudio(output: VoiceRemoteOutput, reason: string) {
    void output.audio.play().then(() => {
      clientDiagnostics.record('media', 'voice_playback_started', 'info', {
        track_id: output.track.id,
        reason,
        muted: output.audio.muted,
        volume: output.audio.volume,
      })
    }).catch((error: unknown) => {
      clientDiagnostics.record('media', 'voice_playback_blocked', 'warn', {
        track_id: output.track.id,
        reason,
        error_name: error instanceof Error ? error.name : typeof error,
      })
      if (error instanceof DOMException && error.name === 'NotAllowedError') {
        this.ensureAutoplayRetry()
        this.options.onPlaybackBlocked?.()
      }
    })
  }

  // Browsers block audible playback without a recent user gesture. Tracks that
  // arrive from renegotiation (a new participant joining later) have no gesture
  // available, so playback stays blocked until the next interaction. Retry on
  // the first global interaction instead of waiting for mute/unmute toggling.
  private ensureAutoplayRetry() {
    if (this.autoplayRetryAttached || this.closed || typeof document === 'undefined') return
    this.autoplayRetryAttached = true
    const handler = () => {
      document.removeEventListener('pointerdown', handler)
      document.removeEventListener('keydown', handler)
      this.autoplayRetryAttached = false
      this.autoplayRetryHandler = null
      if (this.closed || this.selfDeaf) return
      this.remoteOutputs.forEach((output) => {
        if (output.audio.paused) this.playRemoteAudio(output, 'autoplay_retry')
      })
      this.options.input.resume()
    }
    this.autoplayRetryHandler = handler
    document.addEventListener('pointerdown', handler)
    document.addEventListener('keydown', handler)
  }

  private async sampleStats() {
    const peer = this.peer
    if (!peer || this.closed || this.statsSampling || typeof peer.getStats !== 'function') return
    this.statsSampling = true
    try {
      const report = await readPeerStats(peer)
      clientDiagnostics.record('media', 'voice_rtp_stats', 'info', {
        connection_state: peer.connectionState,
        remote_track_count: this.remoteOutputs.size,
        reports: audioRTPDiagnostics(report).slice(0, 4),
        quality: this.qualityTracker.sample(report),
        outputs: Array.from(this.remoteOutputs.values(), ({ track, audio }) => ({
          track_id: track.id,
          track_muted: track.muted,
          track_ready_state: track.readyState,
          playback_paused: audio.paused,
          playback_muted: audio.muted,
          playback_ready_state: audio.readyState,
          playback_time: Math.round(audio.currentTime * 10) / 10,
          volume: audio.volume,
        })).slice(0, 4),
      })
    } catch (error) {
      clientDiagnostics.record('media', 'voice_stats_failed', 'debug', {
        error_name: error instanceof Error ? error.name : typeof error,
      })
    } finally {
      this.statsSampling = false
    }
  }

  private removeRemoteOutput(trackId: string, output: VoiceRemoteOutput) {
    if (this.remoteOutputs.get(trackId) !== output) return
    this.remoteOutputs.delete(trackId)
    this.remoteTransceivers.delete(trackId)
    this.trackOwners.delete(trackId)
    this.recordingListeners.forEach((listener) => listener())
    this.notifyPlaybackReferences()
    this.detachRemoteAnalyser(trackId)
    this.playback.remove(output.audio)
    output.audio.pause()
    output.audio.srcObject = null
    output.audio.remove()
    output.stream.removeTrack(output.track)
  }

  // Shared volume and a participant override compose; 200% × 200% is gain 4.
  private remoteAudioVolume(connectionId: string | undefined) {
    const gain = connectionId ? this.remoteGains.get(connectionId) ?? 1 : 1
    const base = (this.preferences?.outputVolume ?? 100) / 100
    return Math.min(4, Math.max(0, base * gain))
  }

  setRemoteGain(connectionId: string, gain: number) {
    const clamped = Math.min(2, Math.max(0, gain))
    this.remoteGains.set(connectionId, clamped)
    this.remoteOutputs.forEach((output, trackId) => {
      if (this.trackOwners.get(trackId) === connectionId) this.playback.setVolume(output.audio, output.stream, this.remoteAudioVolume(connectionId))
    })
    this.notifyPlaybackReferences()
  }

  currentOutputDeviceId() {
    return this.remoteOutputs.values().next().value?.audio.sinkId ?? this.preferences?.outputDeviceId ?? ''
  }

  private async applyOutputDevice(deviceId: string, target?: HTMLAudioElement) {
    if (!BrowserVoiceSession.outputSelectionSupported()) return
    const outputs = target
      ? [target]
      : Array.from(this.remoteOutputs.values(), ({ audio }) => audio)
    await Promise.all(outputs.map(async (audio) => {
      if ((audio.sinkId ?? '') === deviceId) return
      try {
        await audio.setSinkId(deviceId)
      } catch (error) {
        clientDiagnostics.record('media', 'voice_output_device_failed', 'warn', {
          device_id_length: deviceId.length,
          error_name: error instanceof Error ? error.name : typeof error,
        })
        // A failing setSinkId must not break playback: fall back to default.
        await audio.setSinkId('').catch(() => undefined)
      }
    }))
  }

  private async applySenderBitrate(bitrateKbps: number) {
    const sender = this.inputSender
    if (!sender?.getParameters || !sender.setParameters) return
    const parameters = sender.getParameters()
    const encoding = parameters.encodings?.[0]
    if (!encoding) return
    encoding.maxBitrate = bitrateKbps * 1000
    await sender.setParameters(parameters)
  }

  applyPreferences(value: VoicePreferences) {
    const next = normalizeVoicePreferences(value)
    const previous = this.preferences ?? next
    this.preferences = next
    this.remoteOutputs.forEach((output, trackId) => {
      this.playback.setVolume(output.audio, output.stream, this.remoteAudioVolume(this.trackOwners.get(trackId)))
    })
    this.notifyPlaybackReferences()
    const tasks: Array<Promise<void> | undefined> = [
      previous.bitrateKbps !== next.bitrateKbps ? this.applySenderBitrate(next.bitrateKbps) : undefined,
      this.applyOutputDevice(next.outputDeviceId).catch(() => undefined),
      this.options.input.applyPreferences(next),
    ]
    const operation = Promise.all(tasks).then(() => undefined)
    operation.catch(() => undefined)
    return operation
  }

  acceptOffer(sdp: string) {
    const operation = this.offerQueue.then(async () => {
      const peer = this.peer
      if (!peer || this.closed) return

      clientDiagnostics.record('webrtc', 'voice_offer_received', 'debug', {
        sdp_bytes: sdp.length,
        pending_ice_count: this.pendingRemoteCandidates.length,
      })
      const previousOwners = new Map(this.midOwners)
      this.rememberOfferTracks(sdp)
      try { await peer.setRemoteDescription({ type: 'offer', sdp }) }
      catch (error) { this.midOwners.clear(); previousOwners.forEach((owner, mid) => this.midOwners.set(mid, owner)); throw error }
      if (this.closed) return
      // Keep the SFU's upload m-line send-capable even before camera access
      // is requested. replaceTrack then enables video without an extra offer.
      if (!this.cameraSender) {
        const uploadMid = sdp.split(/(?=^m=)/m).find((section) => /^m=video /.test(section) && /^a=(?:recvonly|sendrecv)\r?$/m.test(section))?.match(/^a=mid:(.+)\r?$/m)?.[1]?.trim()
        const upload = peer.getTransceivers?.().find((value) => value.mid === uploadMid)
        if (upload) {
          upload.direction = 'sendrecv'
          this.cameraSender = upload.sender
          this.options.e2ee?.media.attachSender(upload.sender, 'video')
        }
      }
      this.refreshRemoteOwners()
      const candidates = this.pendingRemoteCandidates.splice(0)
      for (const candidate of candidates) {
        if (this.closed) return
        if (remoteDescriptionAcceptsCandidate(peer, candidate)) {
          try {
            await peer.addIceCandidate(toBrowserCandidate(candidate))
          } catch (error) {
            clientDiagnostics.record('webrtc', 'voice_ice_candidate_rejected', 'debug', {
              reason: error instanceof Error ? error.message : String(error),
            })
          }
        }
      }
      if (this.closed) return

      const answer = await peer.createAnswer()
      if (this.closed) return
      await peer.setLocalDescription(answer)
      if (this.closed) return
      if (this.cameraSender && this.camera.stream) await configureCameraSender(this.cameraSender, this.camera.quality)
      if (this.closed) return
      if (peer.localDescription?.sdp) {
        clientDiagnostics.record('webrtc', 'voice_answer_created', 'debug', {
          sdp_bytes: peer.localDescription.sdp.length,
        })
        this.options.onAnswer(peer.localDescription.sdp)
      }
    })

    this.offerQueue = operation.catch((error: unknown) => {
      if (!this.closed) this.options.onError(error instanceof Error ? error : new Error('Не удалось согласовать WebRTC-соединение'))
    })
    return this.offerQueue
  }

  async addICECandidate(candidate: VoiceICECandidate) {
    const peer = this.peer
    if (!peer || this.closed) return
    if (!remoteDescriptionAcceptsCandidate(peer, candidate)) {
      if (this.pendingRemoteCandidates.length < 64) this.pendingRemoteCandidates.push(candidate)
      clientDiagnostics.record('webrtc', 'voice_remote_ice_buffered', 'debug', {
        pending_ice_count: this.pendingRemoteCandidates.length,
      })
      return
    }

    try {
      await peer.addIceCandidate(toBrowserCandidate(candidate))
    } catch (error) {
      clientDiagnostics.record('webrtc', 'voice_ice_candidate_rejected', 'debug', {
        reason: error instanceof Error ? error.message : String(error),
      })
    }
  }

  setState(selfMute: boolean, selfDeaf: boolean) {
    const muteChanged = this.selfMute !== selfMute
    const deafChanged = this.selfDeaf !== selfDeaf
    this.selfMute = selfMute
    this.selfDeaf = selfDeaf
    if (muteChanged) {
      this.options.input.setState(!selfMute)
      if (selfMute) this.options.onInputLevel?.(0)
      else this.options.input.resume()
    }
    // A microphone toggle (including its server acknowledgement) must not
    // restart remote playback or touch the receive side of the session.
    if (!deafChanged) return
    this.remoteOutputs.forEach((output) => {
      output.audio.muted = selfDeaf
      if (!selfDeaf && output.audio.paused) this.playRemoteAudio(output, 'undeaf')
    })
    this.notifyPlaybackReferences()
  }

  async startCamera(quality: CameraQuality) {
    if (this.closed || !this.cameraSender) throw new Error('Дождитесь подключения к голосовому каналу')
    const sender = this.cameraSender
    const stream = await this.camera.start(quality)
    if (!stream || this.closed) return
    try {
      await sender.replaceTrack(stream.getVideoTracks()[0]!)
      await configureCameraSender(sender, quality)
    } catch (error) { this.camera.stop(); throw error }
  }
  async setCameraQuality(quality: CameraQuality) {
    const previous = this.camera.quality
    try {
      await this.camera.setQuality(quality)
      if (this.cameraSender) await configureCameraSender(this.cameraSender, quality)
    } catch (error) {
      await this.camera.setQuality(previous).catch(() => undefined)
      if (this.cameraSender) await configureCameraSender(this.cameraSender, previous).catch(() => undefined)
      throw error
    }
  }
  stopCamera() { this.camera.stop() }

  resumeAudio() {
    this.playback.resume()
    if (this.analysis?.context.state === 'suspended') {
      void this.analysis.context.resume().catch(() => undefined)
    }
    if (!this.selfDeaf) {
      this.remoteOutputs.forEach((output) => {
        if (output.audio.paused) this.playRemoteAudio(output, 'user_interaction')
      })
    }
    this.options.input.resume()
  }

  close() {
    if (this.closed) return
    this.closed = true
    this.camera.stop()
    this.remoteCameras.forEach((_stream, trackId) => {
      const owner = this.trackOwners.get(trackId)
      if (owner) this.options.onRemoteCamera?.(owner, null)
    })
    this.remoteCameras.clear()
    this.cameraSender = null
    this.recordingListeners.forEach((listener) => listener())
    this.recordingListeners.clear()
    if (this.unsubscribeInput) this.unsubscribeInput()
    this.unsubscribeInput = null
    if (typeof document !== 'undefined') {
      document.removeEventListener('visibilitychange', this.visibilityHandler)
    }
    if (this.autoplayRetryHandler) {
      document.removeEventListener('pointerdown', this.autoplayRetryHandler)
      document.removeEventListener('keydown', this.autoplayRetryHandler)
      this.autoplayRetryHandler = null
    }
    this.autoplayRetryAttached = false
    clientDiagnostics.record('webrtc', 'voice_closed', 'info', {
      remote_track_count: this.remoteOutputs.size,
    })
    if (this.statsTimer !== null) window.clearInterval(this.statsTimer)
    this.statsTimer = null
    if (this.levelTimer !== null) window.clearInterval(this.levelTimer)
    this.levelTimer = null
    this.pendingRemoteCandidates = []
    Array.from(this.remoteAnalysers.keys()).forEach((trackId) => this.detachRemoteAnalyser(trackId))
    this.remoteAnalysers.clear()
    this.remoteAudioSamples.clear()
    this.trackOwners.clear()
    this.remoteTransceivers.clear()
    this.midOwners.clear()
    this.options.onRemoteLevels?.([])
    void this.analysis?.context.close().catch(() => undefined)
    this.analysis = null
    // Deliberately NOT stopping the shared input: it is owned by
    // BrowserVoiceInput and may outlive this peer (signalling recovery).
    this.remoteOutputs.forEach((output, trackId) => {
      output.track.stop()
      this.removeRemoteOutput(trackId, output)
    })
    this.remoteOutputs.clear()
    this.playback.close()
    this.notifyPlaybackReferences()
    this.playbackReferenceListeners.clear()
    this.peer?.close()
    this.inputSender = null
    this.peer = null
    this.options.onInputLevel?.(0)
    this.options.onConnectionStateChange('closed')
  }
}

export { enumerateVoiceDevices, voiceCloseMessage, voiceErrorMessage } from './voiceEnvironment'
