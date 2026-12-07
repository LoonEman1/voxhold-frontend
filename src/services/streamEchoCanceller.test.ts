// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { StreamEchoCanceller, type VoicePlaybackReferenceProvider } from './streamEchoCanceller'
import type { VoicePlaybackReferenceSource } from './voice'

class FakeTrack {
  constructor(readonly kind: 'audio' | 'video' = 'audio') {}
}

class FakeMediaStream {
  constructor(private readonly tracks: FakeTrack[] = [new FakeTrack()]) {}
  getAudioTracks() { return this.tracks.filter((t) => t.kind === 'audio') }
}

class FakeNode {
  channelCount = 2
  channelCountMode = 'max'
  gain = { value: 1, setTargetAtTime: vi.fn() }
  connected: Array<{ dest: unknown; output?: number; input?: number }> = []
  connect = vi.fn((dest: unknown, output?: number, input?: number) => {
    this.connected.push({ dest, output, input })
  })
  disconnect = vi.fn((dest?: unknown) => {
    if (dest) this.connected = this.connected.filter((entry) => entry.dest !== dest)
    else this.connected = []
  })
}

class FakeWorkletNode extends FakeNode {
  static instances: FakeWorkletNode[] = []
  port = { postMessage: vi.fn(), close: vi.fn() }
  constructor(
    readonly context: FakeAudioContext,
    readonly name: string,
    readonly options: Record<string, unknown>,
  ) {
    super()
    FakeWorkletNode.instances.push(this)
  }
}

class FakeWaveShaperNode extends FakeNode {
  curve: Float32Array | null = null
}

class FakeAudioContext {
  state: AudioContextState = 'running'
  currentTime = 12
  audioWorklet: { addModule: ReturnType<typeof vi.fn> } | undefined = {
    addModule: vi.fn(async () => undefined),
  }
  sources: FakeNode[] = []
  gains: FakeNode[] = []
  shapers: FakeWaveShaperNode[] = []
  createMediaStreamSource = vi.fn(() => {
    const node = new FakeNode()
    this.sources.push(node)
    return node as unknown as MediaStreamAudioSourceNode
  })
  createGain = vi.fn(() => {
    const node = new FakeNode()
    this.gains.push(node)
    return node as unknown as GainNode
  })
  createWaveShaper = vi.fn(() => {
    const node = new FakeWaveShaperNode()
    this.shapers.push(node)
    return node as unknown as WaveShaperNode
  })
}

function makeProvider(initial: VoicePlaybackReferenceSource[] = []) {
  let sources = initial
  const listeners = new Set<() => void>()
  const provider: VoicePlaybackReferenceProvider & {
    setSources: (next: VoicePlaybackReferenceSource[]) => void
  } = {
    playbackReferenceSources: () => sources,
    subscribePlaybackReferences: (listener) => {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    setSources: (next) => {
      sources = next
      listeners.forEach((listener) => listener())
    },
  }
  return provider
}

describe('StreamEchoCanceller', () => {
  beforeEach(() => {
    FakeWorkletNode.instances = []
    vi.stubGlobal('AudioWorkletNode', FakeWorkletNode)
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('wires worklet between source and gain, syncs remote voice streams, and restores graph on close', async () => {
    const context = new FakeAudioContext()
    const source = new FakeNode()
    const gain = new FakeNode()
    source.connect(gain)

    const aliceStream = new FakeMediaStream() as unknown as MediaStream
    const aliceBoosted = new FakeMediaStream() as unknown as MediaStream
    const bobStream = new FakeMediaStream() as unknown as MediaStream
    const provider = makeProvider([{ id: 'alice', stream: aliceStream, gain: 0.7 }])

    const canceller = await StreamEchoCanceller.attach(
      {
        context: context as unknown as AudioContext,
        source: source as unknown as AudioNode,
        gain: gain as unknown as AudioNode,
      },
      provider,
    )
    expect(canceller).not.toBeNull()
    expect(context.audioWorklet?.addModule).toHaveBeenCalledOnce()

    const worklet = FakeWorkletNode.instances[0]!
    expect(worklet.name).toBe('voxhold-stream-echo-canceller')
    expect(worklet.options).toEqual({ numberOfInputs: 2, numberOfOutputs: 1, outputChannelCount: [2] })
    expect(source.disconnect).toHaveBeenCalledWith(gain)
    expect(source.connect).toHaveBeenLastCalledWith(worklet, 0, 0)
    expect(worklet.connect).toHaveBeenCalledWith(gain, 0, 0)

    const refMixGain = context.gains[0]!
    expect(refMixGain.channelCount).toBe(1)
    expect(refMixGain.channelCountMode).toBe('explicit')
    expect(refMixGain.connect).toHaveBeenCalledWith(worklet, 0, 1)

    // Initial remote source connected through [-1, 1] clipper to refMixGain
    expect(context.createMediaStreamSource).toHaveBeenCalledWith(aliceStream)
    expect(context.gains[1]!.gain.value).toBe(0.7)
    expect(context.shapers[0]!.curve).toEqual(new Float32Array([-1, 1]))
    expect(context.gains[1]!.connect).toHaveBeenCalledWith(context.shapers[0])
    expect(context.shapers[0]!.connect).toHaveBeenCalledWith(refMixGain)

    // Update gain in place without recreating MediaStreamAudioSourceNode
    provider.setSources([{ id: 'alice', stream: aliceStream, gain: 0.4 }])
    expect(context.createMediaStreamSource).toHaveBeenCalledTimes(1)
    expect(context.gains[1]!.gain.setTargetAtTime).toHaveBeenLastCalledWith(0.4, 12, 0.01)

    // Swap stream (e.g. AudioPlaybackMixer switching to processed stream) + add Bob
    provider.setSources([
      { id: 'alice', stream: aliceBoosted, gain: 1 },
      { id: 'bob', stream: bobStream, gain: 0.9 },
    ])
    expect(context.sources[0]!.disconnect).toHaveBeenCalled()
    expect(context.createMediaStreamSource).toHaveBeenCalledWith(aliceBoosted)
    expect(context.createMediaStreamSource).toHaveBeenCalledWith(bobStream)

    // Probe stream, mute, reset
    const probeStream = new FakeMediaStream() as unknown as MediaStream
    canceller!.setProbeStream(probeStream)
    expect(context.createMediaStreamSource).toHaveBeenCalledWith(probeStream)
    canceller!.setProbeStream(null)

    canceller!.setMuted(true)
    expect(worklet.port.postMessage).toHaveBeenCalledWith({ type: 'muted', value: true })
    canceller!.reset()
    expect(worklet.port.postMessage).toHaveBeenCalledWith({ type: 'reset' })

    // Close tears down worklet/references and reconnects source -> gain
    canceller!.close()
    canceller!.close()
    expect(worklet.port.postMessage).toHaveBeenCalledWith({ type: 'close' })
    expect(worklet.port.close).toHaveBeenCalledOnce()
    expect(source.connect).toHaveBeenLastCalledWith(gain)
    expect(context.shapers.every((shaper) => shaper.disconnect.mock.calls.length > 0)).toBe(true)
  })

  it('returns null when audioWorklet is unavailable or context is closed', async () => {
    const context = new FakeAudioContext()
    context.audioWorklet = undefined
    const res1 = await StreamEchoCanceller.attach(
      {
        context: context as unknown as AudioContext,
        source: new FakeNode() as unknown as AudioNode,
        gain: new FakeNode() as unknown as AudioNode,
      },
      null,
    )
    expect(res1).toBeNull()

    const closedContext = new FakeAudioContext()
    closedContext.state = 'closed'
    const res2 = await StreamEchoCanceller.attach(
      {
        context: closedContext as unknown as AudioContext,
        source: new FakeNode() as unknown as AudioNode,
        gain: new FakeNode() as unknown as AudioNode,
      },
      null,
    )
    expect(res2).toBeNull()
  })
})
