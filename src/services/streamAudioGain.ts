import { MAX_STREAM_VOLUME } from './streamSettings'

const STREAM_SAMPLE_RATE = 48_000

function createStreamAudioContext(): AudioContext {
  try {
    return new AudioContext({ sampleRate: STREAM_SAMPLE_RATE })
  } catch {
    return new AudioContext()
  }
}

/** Adjust stream audio without renegotiation or local monitoring. */
export class StreamAudioGain {
  readonly stream: MediaStream
  private context: AudioContext | null = null
  private source: MediaStreamAudioSourceNode | null = null
  private gain: GainNode | null = null
  private output: MediaStreamAudioDestinationNode | null = null
  private remoteSink: HTMLAudioElement | null = null

  constructor(input: MediaStream, volume: number, options?: { remote?: boolean }) {
    const tracks = input.getAudioTracks()
    this.stream = input
    if (!tracks.length) return
    const context = createStreamAudioContext()
    try {
      this.context = context
      // Chromium does not pump remote WebRTC audio into MediaStreamAudioSourceNode
      // unless a muted media element consumes the original MediaStream.
      if (options?.remote && typeof document !== 'undefined') {
        const sink = document.createElement('audio')
        sink.muted = true
        sink.autoplay = true
        sink.srcObject = input
        void sink.play().catch(() => undefined)
        this.remoteSink = sink
      }
      this.source = context.createMediaStreamSource(new MediaStream(tracks))
      this.gain = context.createGain()
      this.output = context.createMediaStreamDestination()
      this.source.connect(this.gain)
      this.gain.connect(this.output)
      this.stream = new MediaStream([...input.getVideoTracks(), ...this.output.stream.getAudioTracks()])
      this.setVolume(volume)
    } catch (error) {
      this.close()
      throw error
    }
  }

  setVolume(volume: number) {
    if (!this.context || !this.gain) return
    this.gain.gain.setTargetAtTime(Math.max(0, Math.min(MAX_STREAM_VOLUME, Number.isFinite(volume) ? volume : 100)) / 100, this.context.currentTime, 0.01)
  }

  get suspended() { return this.context?.state === 'suspended' }
  async resume() { if (this.context?.state === 'suspended') await this.context.resume() }

  getGraph(): { context: AudioContext; source: MediaStreamAudioSourceNode; gain: GainNode } | null {
    if (!this.context || !this.source || !this.gain) return null
    return { context: this.context, source: this.source, gain: this.gain }
  }

  close() {
    if (this.remoteSink) {
      this.remoteSink.pause()
      this.remoteSink.srcObject = null
      this.remoteSink = null
    }
    this.source?.disconnect()
    this.gain?.disconnect()
    this.output?.stream.getTracks().forEach((track) => track.stop())
    void this.context?.close().catch(() => undefined)
    this.source = null; this.gain = null; this.output = null; this.context = null
  }
}
