import { StreamEchoCancellerDSP } from './streamEchoCancellerDSP'

declare class AudioWorkletProcessor {
  readonly port: MessagePort
}
declare function registerProcessor(name: string, processor: typeof StreamEchoCancellerProcessor): void

class StreamEchoCancellerProcessor extends AudioWorkletProcessor {
  private readonly dsp = new StreamEchoCancellerDSP()
  private refScratch = new Float32Array(128)
  private zeroScratch = new Float32Array(128)
  private active = true

  constructor() {
    super()
    this.port.onmessage = ({ data }: MessageEvent<{ type?: string; value?: boolean }>) => {
      if (data?.type === 'close') this.active = false
      else if (data?.type === 'reset') this.dsp.reset()
      else if (data?.type === 'muted') this.dsp.setMuted(Boolean(data.value))
    }
  }

  process(inputs: Float32Array[][], outputs: Float32Array[][]) {
    if (!this.active) return false
    const outChannels = outputs[0]
    const outL = outChannels?.[0]
    if (!outL) return true
    const outR = outChannels?.[1] ?? null

    const screenChannels = inputs[0]
    const screenL = screenChannels?.[0]
    if (!screenL) {
      outL.fill(0)
      outR?.fill(0)
      return true
    }
    const screenR = screenChannels?.[1] ?? null
    const frames = screenL.length

    const refChannels = inputs[1]
    const refL = refChannels?.[0]
    const refR = refChannels?.[1]
    let ref: Float32Array
    if (!refL) {
      if (this.zeroScratch.length < frames) this.zeroScratch = new Float32Array(frames)
      ref = this.zeroScratch.subarray(0, frames)
    } else if (refR) {
      if (this.refScratch.length < frames) this.refScratch = new Float32Array(frames)
      for (let i = 0; i < frames; i += 1) {
        this.refScratch[i] = 0.5 * (refL[i]! + refR[i]!)
      }
      ref = this.refScratch.subarray(0, frames)
    } else {
      ref = refL
    }

    this.dsp.process(screenL, screenR, ref, outL, outR)
    return true
  }
}

registerProcessor('voxhold-stream-echo-canceller', StreamEchoCancellerProcessor)
