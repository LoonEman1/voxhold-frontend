import { noiseGateOpenLevel, normalizeVoicePreferences, type VoicePreferences } from './voiceSettings'
import { clientDiagnostics } from '../platform/clientDiagnostics'
import { refreshVirtualAudioMixerDetection } from './screenCapture'
import voiceGateURL from './voiceGate.worklet.ts?worker&url'

export interface VoiceInputChain {
  raw: MediaStream
  stream: MediaStream
  track: MediaStreamTrack
  context: AudioContext | null
  gate: GainNode | null
  gateAnalyser: AnalyserNode | null
  gain: GainNode | null
  analyser: AnalyserNode | null
  meterTimer: number | null
  worklet?: AudioWorkletNode | null
}

export interface BrowserVoiceInputOptions {
  onLevel?: (level: number) => void
  /** Reacquire failed after device loss: sending is disabled until retry(). */
  onUnavailable?: () => void
  /** A new working track replaced the previous one (device restored/retry). */
  onReplaced?: (track: MediaStreamTrack) => void
}

export function inputConstraints(preferences: VoicePreferences): MediaTrackConstraints {
  return {
    ...(preferences.inputDeviceId ? { deviceId: { exact: preferences.inputDeviceId } } : {}),
    autoGainControl: preferences.autoGainControl,
    echoCancellation: preferences.echoCancellation,
    // In threshold mode the software gate below replaces browser processing.
    noiseSuppression: preferences.noiseSuppression && preferences.noiseSuppressionMode === 'auto',
    channelCount: 1,
  }
}

export function needsNewInput(previous: VoicePreferences, next: VoicePreferences) {
  return previous.inputDeviceId !== next.inputDeviceId
    || previous.autoGainControl !== next.autoGainControl
    || previous.echoCancellation !== next.echoCancellation
    || previous.noiseSuppression !== next.noiseSuppression
    || previous.noiseSuppressionMode !== next.noiseSuppressionMode
}

/**
 * Owns the microphone capture chain (getUserMedia, Web Audio graph, software
 * noise gate, meter) independently of any RTCPeerConnection so that a voice
 * session can be recreated after signalling loss without a new permission
 * gesture, and an unplugged device can be reacquired without leaving the
 * voice channel.
 */
export class BrowserVoiceInput {
  private chain: VoiceInputChain | null = null
  private preferences: VoicePreferences | null = null
  private enabled = true
  private closed = false
  private closedOnce = false
  private queue: Promise<unknown> = Promise.resolve()
  private reacquireQueued = false
  private readonly replacementListeners = new Set<(track: MediaStreamTrack) => void>()
  private noiseGateThresholdPercent: number | null = null
  private noiseGateOpen = true
  private readonly deviceChangeHandler = () => { this.scheduleReacquire('devicechange') }
  private readonly rawTrackEndedHandler = () => { this.scheduleReacquire('track_ended') }
  private listeningForDeviceChanges = false

  constructor(private readonly options: BrowserVoiceInputOptions = {}) {}

  get isHealthy() {
    const track = this.chain?.track
    return !!track && track.readyState === 'live'
  }

  currentTrack() {
    return this.chain?.track ?? null
  }

  currentStream() {
    return this.chain?.stream ?? null
  }

  rawInputTrack() {
    return this.chain?.raw.getAudioTracks()[0] ?? null
  }

  /** Subscribes to track replacements. Returns an unsubscribe function. */
  subscribe(listener: (track: MediaStreamTrack) => void) {
    this.replacementListeners.add(listener)
    return () => { this.replacementListeners.delete(listener) }
  }

  async start(preferences: VoicePreferences) {
    if (this.closed) throw new Error('Voice input is closed')
    if (this.chain) return
    const normalized = normalizeVoicePreferences(preferences)
    this.preferences = normalized
    this.noiseGateThresholdPercent = normalized.noiseSuppressionMode === 'threshold'
      ? normalized.noiseGateThreshold
      : null
    this.noiseGateOpen = true
    const chain = await this.createChain(normalized)
    if (this.closed) {
      this.disposeChain(chain)
      return
    }
    this.attachLifecycleListeners(chain)
    this.chain = chain
    chain.track.enabled = this.enabled
    void refreshVirtualAudioMixerDetection()
    clientDiagnostics.record('media', 'voice_input_ready', 'info', {
      processing_path: chain.worklet ? 'audio_worklet' : chain.context ? 'compatibility' : 'raw',
      sample_rate: chain.track.getSettings?.().sampleRate ?? null,
      selected_input: !!normalized.inputDeviceId,
    })
  }

  /** Reflects the desired mute state onto the current track. */
  setState(enabled: boolean) {
    this.enabled = enabled
    if (this.chain) this.chain.track.enabled = enabled
  }

  /** Resumes the processing AudioContext after autoplay/visibility blocks. */
  resume() {
    const context = this.chain?.context
    if (context && context.state === 'suspended') void context.resume().catch(() => undefined)
  }

  applyPreferences(value: VoicePreferences): Promise<void> {
    const operation = this.queue.then(async () => {
      if (this.closed) return
      const next = normalizeVoicePreferences(value)
      const previous = this.preferences ?? next
      this.preferences = next
      if (next.noiseSuppressionMode === 'threshold') {
        if (this.noiseGateThresholdPercent === null) {
          this.noiseGateOpen = true
          if (this.chain?.gate) this.chain.gate.gain.value = 1
        }
        this.noiseGateThresholdPercent = next.noiseGateThreshold
      } else {
        this.noiseGateThresholdPercent = null
        this.noiseGateOpen = true
      }
      if (this.chain?.gain) this.chain.gain.gain.value = next.inputVolume / 100
      this.chain?.worklet?.port.postMessage({ type: 'threshold', value: this.noiseGateThresholdPercent === null ? 0 : noiseGateOpenLevel(this.noiseGateThresholdPercent) })
      if (!this.chain || !needsNewInput(previous, next)) return
      await this.replaceChain(next)
    })
    this.queue = operation.catch(() => undefined)
    return operation
  }

  /**
   * Serialized reacquire after device loss: try the selected exact device
   * first, then fall back to the default input. The old working chain is kept
   * until a replacement exists; if both attempts fail the sender receives a
   * disabled ended track via onUnavailable and remote playback continues.
   */
  retry(): Promise<void> {
    // Must not chain onto this.queue from inside another queued callback:
    // that would deadlock, so enqueue exactly once here.
    const operation = this.queue.then(() => this.retryUnqueued())
    this.queue = operation.catch(() => undefined)
    return operation
  }

  private async retryUnqueued() {
    if (this.closed) return
    const preferences = this.preferences
    if (!preferences) return
    // First attempt: the currently selected device.
    if (await this.tryRebuild(preferences)) return
    // Second attempt: default input without the exact deviceId constraint.
    if (await this.tryRebuild({ ...preferences, inputDeviceId: '' })) return
    clientDiagnostics.record('media', 'voice_input_unavailable', 'error')
    if (this.chain) this.chain.track.enabled = false
    this.options.onUnavailable?.()
  }

  /** Stops the microphone exactly once. Only the owner/coordinator calls this. */
  close() {
    if (this.closedOnce) return
    this.closedOnce = true
    this.closed = true
    this.replacementListeners.clear()
    this.stopDeviceListener()
    const chain = this.chain
    this.chain = null
    if (chain) this.disposeChain(chain)
    this.options.onLevel?.(0)
  }

  private scheduleReacquire(reason: string) {
    if (this.closed || this.reacquireQueued || !this.preferences) return
    if (!this.chain) return
    this.reacquireQueued = true
    clientDiagnostics.record('media', 'voice_input_reacquire_scheduled', 'warn', { reason })
    const operation = this.queue.then(async () => {
      this.reacquireQueued = false
      if (this.closed || !this.preferences) return
      // Already healthy again (e.g. devicechange fired spuriously).
      if (this.isHealthy && reason === 'devicechange') return
      // Already running on the queue: use the unqueued variant directly.
      await this.retryUnqueued()
    })
    this.queue = operation.catch(() => undefined)
  }

  private async tryRebuild(preferences: VoicePreferences) {
    try {
      await this.replaceChain(preferences)
      clientDiagnostics.record('media', 'voice_input_reacquired', 'info', {
        selected_input: !!preferences.inputDeviceId,
      })
      return true
    } catch {
      return false
    }
  }

  private async replaceChain(preferences: VoicePreferences) {
    const replacement = await this.createChain(preferences)
    if (this.closed) {
      this.disposeChain(replacement)
      return
    }
    const previous = this.chain
    this.attachLifecycleListeners(replacement)
    this.chain = replacement
    replacement.track.enabled = this.enabled
    void refreshVirtualAudioMixerDetection()
    this.emitReplaced(replacement.track)
    if (previous) this.disposeChain(previous)
  }

  private emitReplaced(track: MediaStreamTrack) {
    this.options.onReplaced?.(track)
    this.replacementListeners.forEach((listener) => listener(track))
  }

  private attachLifecycleListeners(chain: VoiceInputChain) {
    chain.raw.getAudioTracks().forEach((track) => {
      track.addEventListener('ended', this.rawTrackEndedHandler)
    })
    this.ensureDeviceListener()
  }

  private ensureDeviceListener() {
    if (this.listeningForDeviceChanges) return
    if (!navigator.mediaDevices?.addEventListener) return
    this.listeningForDeviceChanges = true
    navigator.mediaDevices.addEventListener('devicechange', this.deviceChangeHandler)
  }

  private stopDeviceListener() {
    if (!this.listeningForDeviceChanges) return
    this.listeningForDeviceChanges = false
    navigator.mediaDevices?.removeEventListener?.('devicechange', this.deviceChangeHandler)
  }

  private createChain(preferences: VoicePreferences): Promise<VoiceInputChain> {
    return navigator.mediaDevices.getUserMedia({
      audio: inputConstraints(preferences),
      video: false,
    }).then(async (raw) => {
      const rawTrack = raw.getAudioTracks()[0]
      if (!rawTrack) {
        raw.getTracks().forEach((track) => track.stop())
        throw new Error('Микрофон не передал аудиодорожку')
      }

      const settings = rawTrack.getSettings?.()
      clientDiagnostics.record('media', 'voice_raw_input_settings', 'info', {
        echo_cancellation: settings?.echoCancellation ?? null,
        noise_suppression: settings?.noiseSuppression ?? null,
        channel_count: settings?.channelCount ?? null,
        loopback_like_input: /stereo mix|what u hear|loopback|стерео.?микш/i.test(rawTrack.label ?? ''),
      })
      if (typeof AudioContext === 'undefined') {
        return {
          raw, stream: raw, track: rawTrack, context: null, gate: null,
          gateAnalyser: null, gain: null, analyser: null, meterTimer: null,
        }
      }

      let context: AudioContext | null = null
      try {
        context = new AudioContext({ latencyHint: 'interactive' })
        const source = context.createMediaStreamSource(raw)
        // The graph stays alive while muted. Gate decisions and the meter run
        // on the audio rendering thread, independently of page visibility.
        let worklet: AudioWorkletNode | null = null
        if (context.audioWorklet && typeof AudioWorkletNode !== 'undefined') {
          try {
            await context.audioWorklet.addModule(voiceGateURL)
            worklet = new AudioWorkletNode(context, 'voxhold-voice-gate', { numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [1] })
            worklet.port.postMessage({ type: 'threshold', value: preferences.noiseSuppressionMode === 'threshold' ? noiseGateOpenLevel(preferences.noiseGateThreshold) : 0 })
            worklet.port.onmessage = ({ data }) => {
              if (!this.closed && typeof data.level === 'number') {
                const gain = this.preferences?.noiseSuppressionMode === 'threshold' ? 1 : (this.preferences?.inputVolume ?? 100) / 100
                this.options.onLevel?.(this.enabled ? Math.min(1, data.level * gain) : 0)
              }
            }
          } catch {
            worklet?.disconnect()
            worklet = null
            clientDiagnostics.record('media', 'voice_worklet_fallback', 'warn')
          }
        }
        const gating = preferences.noiseSuppressionMode === 'threshold'
        const gate = gating && !worklet ? context.createGain() : null
        const gateAnalyser = gating && !worklet ? context.createAnalyser() : null
        const gain = context.createGain()
        const analyser = worklet ? null : context.createAnalyser()
        const destination = context.createMediaStreamDestination()
        destination.channelCount = 1
        if (gate) {
          // Starts closed so background noise never leaks before the first
          // metering tick opens it.
          gate.gain.value = 0
        }
        if (gateAnalyser) {
          gateAnalyser.fftSize = 256
          gateAnalyser.smoothingTimeConstant = 0.4
          source.connect(gateAnalyser)
        }
        gain.gain.value = preferences.inputVolume / 100
        if (analyser) { analyser.fftSize = 256; analyser.smoothingTimeConstant = 0.72 }
        source.connect(worklet ?? gate ?? gain)
        if (worklet) worklet.connect(gain)
        if (gate) gate.connect(gain)
        gain.connect(analyser ?? destination)
        analyser?.connect(destination)
        if (context.state === 'suspended') {
          let timer: ReturnType<typeof setTimeout> | undefined
          await Promise.race([
            context.resume(),
            new Promise<void>((resolve) => { timer = setTimeout(resolve, 500) }),
          ]).finally(() => { if (timer !== undefined) clearTimeout(timer) })
        }

        const track = destination.stream.getAudioTracks()[0]
        if (!track) throw new Error('Не удалось подготовить аудиодорожку')
        const chain: VoiceInputChain = {
          raw, stream: destination.stream, track, context, gate, gateAnalyser,
          gain, analyser, meterTimer: null, worklet,
        }
        if (!worklet) this.startMeter(chain)
        return chain
      } catch (error) {
        void context?.close().catch(() => undefined)
        raw.getTracks().forEach((track) => track.stop())
        throw error
      }
    })
  }

  private startMeter(chain: VoiceInputChain) {
    if (!chain.analyser || (!this.options.onLevel && !chain.gate)) return
    const values = new Uint8Array(chain.analyser.fftSize)
    const gateValues = chain.gateAnalyser ? new Uint8Array(chain.gateAnalyser.fftSize) : null
    chain.meterTimer = window.setInterval(() => {
      // The gate reacts to the pre-gain signal so a closed gate never silences
      // the meter permanently.
      const analyser = (gateValues && chain.gateAnalyser) ? chain.gateAnalyser : chain.analyser
      const buffer = gateValues && chain.gateAnalyser ? gateValues : values!
      if (this.closed || !analyser) return
      analyser.getByteTimeDomainData(buffer)
      let energy = 0
      for (const value of buffer) {
        const normalized = (value - 128) / 128
        energy += normalized * normalized
      }
      const level = Math.min(1, Math.sqrt(energy / buffer.length) * 4.5)
      this.applyNoiseGate(chain, level)
      this.options.onLevel?.(this.enabled ? level : 0)
    }, 90)
  }

  private applyNoiseGate(chain: VoiceInputChain, level: number) {
    const thresholdPercent = this.noiseGateThresholdPercent
    if (!chain.gate || !chain.context || thresholdPercent === null) return
    const openLevel = noiseGateOpenLevel(thresholdPercent)
    // Hysteresis keeps the gate from chattering when speech sits at the bar.
    if (!this.noiseGateOpen && level > openLevel + 0.02) this.noiseGateOpen = true
    else if (this.noiseGateOpen && level < openLevel - 0.02) this.noiseGateOpen = false
    const now = chain.context.currentTime
    chain.gate.gain.setTargetAtTime(this.noiseGateOpen ? 1 : 0, now, this.noiseGateOpen ? 0.02 : 0.18)
  }

  private disposeChain(chain: VoiceInputChain | null) {
    if (!chain) return
    if (chain.meterTimer !== null) window.clearInterval(chain.meterTimer)
    if (chain.worklet) {
      chain.worklet.port.postMessage({ type: 'close' })
      chain.worklet.port.onmessage = null
      chain.worklet.port.close()
      chain.worklet.disconnect()
    }
    chain.raw.getAudioTracks().forEach((track) => {
      track.removeEventListener('ended', this.rawTrackEndedHandler)
      track.stop()
    })
    if (chain.stream !== chain.raw) chain.stream.getTracks().forEach((track) => track.stop())
    void chain.context?.close().catch(() => undefined)
  }
}
