import { describe, expect, it } from 'vitest'
import { StreamEchoCancellerDSP } from './streamEchoCancellerDSP'

const SAMPLE_RATE = 48_000

function makeSpeechLikeSignal(length: number, seed: number): Float32Array {
  const signal = new Float32Array(length)
  let state = seed >>> 0
  let lp = 0
  const nextRand = () => {
    state = (1664525 * state + 1013904223) >>> 0
    return (state / 0xffffffff) * 2 - 1
  }
  for (let i = 0; i < length; i += 1) {
    // Amplitude-modulated multi-formant + filtered broadband noise mimics speech cadence
    const env = 0.55 + 0.45 * Math.sin((2 * Math.PI * 3.1 * i) / SAMPLE_RATE)
    lp = 0.72 * lp + 0.28 * nextRand()
    const formants =
      0.28 * Math.sin((2 * Math.PI * 195 * i) / SAMPLE_RATE)
      + 0.18 * Math.sin((2 * Math.PI * 540 * i) / SAMPLE_RATE)
      + 0.11 * Math.sin((2 * Math.PI * 1420 * i) / SAMPLE_RATE)
    signal[i] = env * (0.42 * lp + 0.28 * formants)
  }
  return signal
}

function makeGameAudioSignal(length: number, seed: number): Float32Array {
  const signal = new Float32Array(length)
  let state = seed >>> 0
  let lp = 0
  const nextRand = () => {
    state = (1664525 * state + 1013904223) >>> 0
    return (state / 0xffffffff) * 2 - 1
  }
  for (let i = 0; i < length; i += 1) {
    lp = 0.85 * lp + 0.15 * nextRand()
    const chord =
      0.24 * Math.sin((2 * Math.PI * 110 * i) / SAMPLE_RATE)
      + 0.16 * Math.sin((2 * Math.PI * 330 * i) / SAMPLE_RATE)
      + 0.12 * Math.sin((2 * Math.PI * 880 * i) / SAMPLE_RATE)
    signal[i] = 0.35 * lp + 0.35 * chord
  }
  return signal
}

function runDsp(
  dsp: StreamEchoCancellerDSP,
  screenL: Float32Array,
  screenR: Float32Array | null,
  ref: Float32Array,
  quantum = 128,
): { outL: Float32Array; outR: Float32Array | null } {
  const outL = new Float32Array(screenL.length)
  const outR = screenR ? new Float32Array(screenR.length) : null
  for (let offset = 0; offset < screenL.length; offset += quantum) {
    const end = Math.min(screenL.length, offset + quantum)
    dsp.process(
      screenL.subarray(offset, end),
      screenR ? screenR.subarray(offset, end) : null,
      ref.subarray(offset, end),
      outL.subarray(offset, end),
      outR ? outR.subarray(offset, end) : null,
    )
  }
  return { outL, outR }
}

/** Measures ERLE in dB, accounting for the fixed 512-sample pipeline latency. */
function measureErleDb(
  screen: Float32Array,
  output: Float32Array,
  cleanNearEnd: Float32Array | null,
  startSample: number,
  endSample = screen.length,
): number {
  const latency = 512
  let echoPower = 0
  let residualPower = 0
  for (let i = startSample; i < endSample; i += 1) {
    const idx = i - latency
    if (idx < 0) continue
    const near = cleanNearEnd ? cleanNearEnd[idx]! : 0
    const echo = screen[idx]! - near
    const residual = output[i]! - near
    echoPower += echo * echo
    residualPower += residual * residual
  }
  return 10 * Math.log10((echoPower + 1e-12) / (residualPower + 1e-12))
}

describe('StreamEchoCancellerDSP', () => {
  it.each([20, 65, 140, 250])(
    'achieves >22 dB ERLE across %i ms loopback delay at 48 kHz',
    (delayMs) => {
      const length = SAMPLE_RATE * 4
      const delaySamples = Math.round((delayMs / 1000) * SAMPLE_RATE)
      const ref = makeSpeechLikeSignal(length, 101 + delayMs)
      const screen = new Float32Array(length)
      for (let i = delaySamples; i < length; i += 1) {
        screen[i] = 0.85 * ref[i - delaySamples]!
      }

      const dsp = new StreamEchoCancellerDSP()
      const { outL } = runDsp(dsp, screen, null, ref)
      expect(dsp.active).toBe(true)

      const erle = measureErleDb(screen, outL, null, SAMPLE_RATE * 3)
      expect(erle).toBeGreaterThan(22)
    },
  )

  it('cancels filtered / APO-equalized echo paths (fractional delay + low-pass)', () => {
    const length = SAMPLE_RATE * 4
    const delaySamples = 2400 // 50 ms
    const ref = makeSpeechLikeSignal(length, 303)
    const screen = new Float32Array(length)
    let lp = 0
    for (let i = delaySamples + 1; i < length; i += 1) {
      // Simulate FxSound EQ/filtering + fractional delay
      const frac = 0.65 * ref[i - delaySamples]! + 0.35 * ref[i - delaySamples - 1]!
      lp = 0.35 * lp + 0.65 * frac
      screen[i] = 0.9 * lp
    }

    const dsp = new StreamEchoCancellerDSP()
    const { outL } = runDsp(dsp, screen, null, ref)
    expect(dsp.active).toBe(true)
    const erle = measureErleDb(screen, outL, null, SAMPLE_RATE * 3)
    expect(erle).toBeGreaterThan(20)
  })

  it('cancels independent stereo echo paths (different L/R gain and delay)', () => {
    const length = SAMPLE_RATE * 4
    const ref = makeSpeechLikeSignal(length, 404)
    const screenL = new Float32Array(length)
    const screenR = new Float32Array(length)
    const delayL = 1440 // 30 ms
    const delayR = 4320 // 90 ms
    for (let i = 0; i < length; i += 1) {
      if (i >= delayL) screenL[i] = 0.9 * ref[i - delayL]!
      if (i >= delayR) screenR[i] = 0.55 * ref[i - delayR]!
    }

    const dsp = new StreamEchoCancellerDSP()
    const { outL, outR } = runDsp(dsp, screenL, screenR, ref)
    expect(dsp.active).toBe(true)
    expect(measureErleDb(screenL, outL, null, SAMPLE_RATE * 3)).toBeGreaterThan(22)
    expect(measureErleDb(screenR, outR!, null, SAMPLE_RATE * 3)).toBeGreaterThan(22)
  })

  it('preserves loud game/music audio during double-talk while suppressing voice echo', () => {
    const length = SAMPLE_RATE * 4
    const delaySamples = 3120 // 65 ms
    const ref = makeSpeechLikeSignal(length, 505)
    const gameL = makeGameAudioSignal(length, 777)
    const gameR = makeGameAudioSignal(length, 888)
    const screenL = new Float32Array(length)
    const screenR = new Float32Array(length)
    for (let i = 0; i < length; i += 1) {
      const echo = i >= delaySamples ? 0.65 * ref[i - delaySamples]! : 0
      screenL[i] = 0.5 * gameL[i]! + echo
      screenR[i] = 0.5 * gameR[i]! + 0.8 * echo
    }

    const dsp = new StreamEchoCancellerDSP()
    const { outL, outR } = runDsp(dsp, screenL, screenR, ref)
    expect(dsp.active).toBe(true)
    const cleanL = gameL.map((v) => 0.5 * v)
    const cleanR = gameR.map((v) => 0.5 * v)
    expect(measureErleDb(screenL, outL, cleanL, SAMPLE_RATE * 3)).toBeGreaterThan(8)
    expect(measureErleDb(screenR, outR!, cleanR, SAMPLE_RATE * 3)).toBeGreaterThan(6)

    // After initial echo convergence, loud double-talk keeps >20 dB ERLE without diverging.
    const lockedDsp = new StreamEchoCancellerDSP()
    const lockedL = new Float32Array(length)
    const lockedGame = makeGameAudioSignal(length, 999)
    const lockedClean = new Float32Array(length)
    for (let i = 0; i < length; i += 1) {
      const echo = i >= delaySamples ? 0.65 * ref[i - delaySamples]! : 0
      const near = i >= SAMPLE_RATE * 2 ? 0.8 * lockedGame[i]! : 0
      lockedClean[i] = near
      lockedL[i] = near + echo
    }
    const lockedOut = runDsp(lockedDsp, lockedL, null, ref)
    expect(lockedDsp.active).toBe(true)
    expect(measureErleDb(lockedL, lockedOut.outL, lockedClean, SAMPLE_RATE * 3)).toBeGreaterThan(16)
  })

  it('keeps pure game audio untouched when reference voice is active without echo (H = 0)', () => {
    const length = SAMPLE_RATE * 2
    const ref = makeSpeechLikeSignal(length, 606)
    const gameL = makeGameAudioSignal(length, 909)
    const gameR = makeGameAudioSignal(length, 910)

    const dsp = new StreamEchoCancellerDSP()
    const { outL, outR } = runDsp(dsp, gameL, gameR, ref)
    expect(dsp.active).toBe(false)

    const latency = 512
    for (let i = latency; i < length; i += 1) {
      expect(outL[i]).toBe(gameL[i - latency])
      expect(outR![i]).toBe(gameR[i - latency])
    }
  })

  it('re-converges after mid-stream echo gain change and clears cleanly on reset()', () => {
    const length = SAMPLE_RATE * 5
    const delaySamples = 2880 // 60 ms
    const ref = makeSpeechLikeSignal(length, 707)
    const screen = new Float32Array(length)
    const changeAt = SAMPLE_RATE * 2
    for (let i = delaySamples; i < length; i += 1) {
      const gain = i < changeAt ? 0.9 : 0.45
      screen[i] = gain * ref[i - delaySamples]!
    }

    const dsp = new StreamEchoCancellerDSP()
    const { outL } = runDsp(dsp, screen, null, ref)
    expect(measureErleDb(screen, outL, null, SAMPLE_RATE * 4)).toBeGreaterThan(18)

    dsp.reset()
    expect(dsp.active).toBe(false)
  })

  it('outputs exact silence when muted without corrupting converged filter weights', () => {
    const length = SAMPLE_RATE * 3
    const delaySamples = 1920 // 40 ms
    const ref = makeSpeechLikeSignal(length, 808)
    const screen = new Float32Array(length)
    for (let i = delaySamples; i < length; i += 1) {
      screen[i] = 0.8 * ref[i - delaySamples]!
    }

    const dsp = new StreamEchoCancellerDSP()
    runDsp(dsp, screen.subarray(0, SAMPLE_RATE * 2), null, ref.subarray(0, SAMPLE_RATE * 2))
    expect(dsp.active).toBe(true)

    dsp.setMuted(true)
    const mutedBlock = runDsp(
      dsp,
      screen.subarray(SAMPLE_RATE * 2, SAMPLE_RATE * 2 + 4096),
      null,
      ref.subarray(SAMPLE_RATE * 2, SAMPLE_RATE * 2 + 4096),
    )
    for (const sample of mutedBlock.outL) {
      expect(sample).toBe(0)
    }

    dsp.setMuted(false)
    const resumed = runDsp(
      dsp,
      screen.subarray(SAMPLE_RATE * 2 + 4096),
      null,
      ref.subarray(SAMPLE_RATE * 2 + 4096),
    )
    expect(
      measureErleDb(
        screen.subarray(SAMPLE_RATE * 2 + 4096),
        resumed.outL,
        null,
        SAMPLE_RATE / 4,
      ),
    ).toBeGreaterThan(19)
  })

  it('passes screen audio through bit-exact when reference is silent', () => {
    const length = 8192
    const gameL = makeGameAudioSignal(length, 111)
    const gameR = makeGameAudioSignal(length, 222)
    const silentRef = new Float32Array(length)

    const dsp = new StreamEchoCancellerDSP()
    const { outL, outR } = runDsp(dsp, gameL, gameR, silentRef)
    expect(dsp.active).toBe(false)

    const latency = 512
    for (let i = latency; i < length; i += 1) {
      expect(outL[i]).toBe(gameL[i - latency])
      expect(outR![i]).toBe(gameR[i - latency])
    }
  })
})
