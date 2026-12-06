import streamEchoCancellerURL from './streamEchoCanceller.worklet.ts?worker&url'
import type { VoicePlaybackReferenceSource } from './voice'

export interface VoicePlaybackReferenceProvider {
  playbackReferenceSources(): VoicePlaybackReferenceSource[]
  subscribePlaybackReferences(listener: () => void): () => void
}

export interface StreamAudioGraph {
  context: AudioContext
  source: AudioNode
  gain: AudioNode
}

interface ConnectedReference {
  stream: MediaStream
  source: MediaStreamAudioSourceNode
  gain: GainNode
}

function isContextClosed(context: AudioContext): boolean {
  return context.state === 'closed'
}

/**
 * Inserts the echo-canceller AudioWorklet into StreamAudioGain's AudioContext
 * graph and feeds it all active remote voice playback streams as reference.
 */
export class StreamEchoCanceller {
  private readonly references = new Map<string, ConnectedReference>()
  private provider: VoicePlaybackReferenceProvider | null = null
  private unsubscribeProvider: (() => void) | null = null
  private probe: ConnectedReference | null = null
  private closed = false

  private constructor(
    private readonly graph: StreamAudioGraph,
    private readonly worklet: AudioWorkletNode,
    private readonly refMixGain: GainNode,
  ) {}

  static async attach(
    graph: StreamAudioGraph,
    provider: VoicePlaybackReferenceProvider | null,
  ): Promise<StreamEchoCanceller | null> {
    const { context, source, gain } = graph
    if (isContextClosed(context) || !context.audioWorklet || typeof AudioWorkletNode === 'undefined') {
      return null
    }
    await context.audioWorklet.addModule(streamEchoCancellerURL)
    if (isContextClosed(context)) return null

    const worklet = new AudioWorkletNode(context, 'voxhold-stream-echo-canceller', {
      numberOfInputs: 2,
      numberOfOutputs: 1,
      outputChannelCount: [2],
    })
    const refMixGain = context.createGain()
    refMixGain.channelCount = 1
    refMixGain.channelCountMode = 'explicit'
    refMixGain.gain.value = 1

    try {
      source.disconnect(gain)
    } catch {
      source.disconnect()
    }
    source.connect(worklet, 0, 0)
    worklet.connect(gain, 0, 0)
    refMixGain.connect(worklet, 0, 1)

    const canceller = new StreamEchoCanceller(graph, worklet, refMixGain)
    canceller.setVoiceProvider(provider)
    return canceller
  }

  setVoiceProvider(provider: VoicePlaybackReferenceProvider | null): void {
    if (this.closed) return
    if (this.provider === provider) {
      this.syncReferences()
      return
    }
    this.unsubscribeProvider?.()
    this.unsubscribeProvider = null
    this.provider = provider
    if (provider) {
      this.unsubscribeProvider = provider.subscribePlaybackReferences(() => {
        this.syncReferences()
      })
    }
    this.syncReferences()
  }

  setProbeStream(stream: MediaStream | null): void {
    if (this.closed) return
    if (this.probe) {
      if (this.probe.stream === stream) return
      this.disconnectEntry(this.probe)
      this.probe = null
    }
    if (!stream || stream.getAudioTracks().length === 0 || this.graph.context.state === 'closed') return
    try {
      const source = this.graph.context.createMediaStreamSource(stream)
      const gain = this.graph.context.createGain()
      gain.gain.value = 1
      source.connect(gain)
      gain.connect(this.refMixGain)
      this.probe = { stream, source, gain }
    } catch {
      this.probe = null
    }
  }

  setMuted(muted: boolean): void {
    if (this.closed) return
    this.worklet.port.postMessage({ type: 'muted', value: muted })
  }

  reset(): void {
    if (this.closed) return
    this.worklet.port.postMessage({ type: 'reset' })
  }

  private syncReferences(): void {
    if (this.closed || this.graph.context.state === 'closed') return
    const nextList = this.provider?.playbackReferenceSources() ?? []
    const nextById = new Map(nextList.map((entry) => [entry.id, entry]))

    for (const [id, entry] of this.references) {
      const next = nextById.get(id)
      if (!next || entry.stream !== next.stream || next.stream.getAudioTracks().length === 0) {
        this.disconnectEntry(entry)
        this.references.delete(id)
      }
    }

    for (const next of nextList) {
      if (next.stream.getAudioTracks().length === 0) continue
      const existing = this.references.get(next.id)
      if (existing) {
        existing.gain.gain.setTargetAtTime(
          Math.max(0, Number.isFinite(next.gain) ? next.gain : 1),
          this.graph.context.currentTime,
          0.01,
        )
        continue
      }
      try {
        const source = this.graph.context.createMediaStreamSource(next.stream)
        const gain = this.graph.context.createGain()
        gain.gain.value = Math.max(0, Number.isFinite(next.gain) ? next.gain : 1)
        source.connect(gain)
        gain.connect(this.refMixGain)
        this.references.set(next.id, { stream: next.stream, source, gain })
      } catch {
        // Ignore dead or trackless streams; the next playback notification will resync.
      }
    }
  }

  private disconnectEntry(entry: ConnectedReference): void {
    try { entry.source.disconnect() } catch { /* already detached */ }
    try { entry.gain.disconnect() } catch { /* already detached */ }
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    this.unsubscribeProvider?.()
    this.unsubscribeProvider = null
    this.provider = null

    if (this.probe) {
      this.disconnectEntry(this.probe)
      this.probe = null
    }
    this.references.forEach((entry) => this.disconnectEntry(entry))
    this.references.clear()

    try { this.refMixGain.disconnect() } catch { /* already detached */ }
    try { this.worklet.port.postMessage({ type: 'close' }) } catch { /* port closed */ }
    try { this.worklet.port.close() } catch { /* port closed */ }
    try { this.worklet.disconnect() } catch { /* already detached */ }

    if (this.graph.context.state !== 'closed') {
      try {
        this.graph.source.disconnect(this.worklet)
      } catch {
        // Ignore if already disconnected.
      }
      try {
        this.graph.source.connect(this.graph.gain)
      } catch {
        // Ignore if source/gain are being torn down alongside AudioContext.
      }
    }
  }
}
