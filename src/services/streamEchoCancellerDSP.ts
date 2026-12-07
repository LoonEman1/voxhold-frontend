/**
 * Two-stage zero-allocation AEC for removing remote voice playback echo from
 * captured screen audio on virtual audio mixers (FxSound, VoiceMeeter, etc.):
 *
 * Stage 1: Dual-path Proportionate Partitioned Block Frequency-Domain Adaptive
 *          Filter (PBFDAF) covering 512 ms @ 48 kHz, guided by a 64-bin PHAT
 *          cross-spectral delay tracker and regularized instantaneous alpha
 *          gain projection for compressor/limiter tracking.
 * Stage 2: 512-pt WOLA Non-Linear Residual Echo Suppressor (Wiener post-filter)
 *          removing brickwall-limiter clipping, harmonic exciter overtones,
 *          clock-drift misalignment, and stereo ambience tails.
 */

const FFT_SIZE = 1024
const BLOCK_SIZE = 512
const HALF_BINS = FFT_SIZE / 2 + 1 // 513
const PARTITIONS = 48 // 48 * 512 = 24,576 samples (512 ms at 48 kHz)
const PROJECTIONS_PER_BLOCK = 12
const PROPORTIONATE_KAPPA = 0.55
const LEAKAGE = 1e-6
const TAIL_HOLD_BLOCKS = 12

const COARSE_BINS = 64
const COARSE_START_BIN = 4
const COARSE_STEP_BIN = 2

const RES_FFT_SIZE = 512
const RES_HOP = 256
const RES_BINS = RES_FFT_SIZE / 2 + 1 // 257
const CROSSFADE_SAMPLES = 32

/** Fixed algorithmic pipeline latency (samples) at 48 kHz: 512 + 256 = 768 (16 ms). */
export const STREAM_ECHO_CANCELLER_LATENCY_SAMPLES = BLOCK_SIZE + RES_HOP

function buildBitReverseTable(size: number): Uint16Array {
  const table = new Uint16Array(size)
  const bits = Math.round(Math.log2(size))
  for (let i = 0; i < size; i += 1) {
    let rev = 0
    let v = i
    for (let b = 0; b < bits; b += 1) {
      rev = (rev << 1) | (v & 1)
      v >>= 1
    }
    table[i] = rev
  }
  return table
}

function buildTwiddleTables(size: number): { cos: Float32Array; sin: Float32Array } {
  const half = size / 2
  const cos = new Float32Array(half)
  const sin = new Float32Array(half)
  for (let i = 0; i < half; i += 1) {
    const angle = (2 * Math.PI * i) / size
    cos[i] = Math.cos(angle)
    sin[i] = Math.sin(angle)
  }
  return { cos, sin }
}

function buildSineWindow(size: number): Float32Array {
  const win = new Float32Array(size)
  for (let n = 0; n < size; n += 1) {
    win[n] = Math.sin((Math.PI * (n + 0.5)) / size)
  }
  return win
}

const BIT_REV_1024 = buildBitReverseTable(FFT_SIZE)
const BIT_REV_512 = buildBitReverseTable(RES_FFT_SIZE)
const TWIDDLE = buildTwiddleTables(FFT_SIZE)
const WIN_512 = buildSineWindow(RES_FFT_SIZE)

/** In-place iterative Cooley-Tukey radix-2 complex FFT (supports 1024 and 512, zero allocations). */
function fft(re: Float32Array, im: Float32Array, size: number, inverse: boolean): void {
  const bitRev = size === FFT_SIZE ? BIT_REV_1024 : BIT_REV_512
  for (let i = 0; i < size; i += 1) {
    const j = bitRev[i]!
    if (i < j) {
      const tr = re[i]!
      const ti = im[i]!
      re[i] = re[j]!
      im[i] = im[j]!
      re[j] = tr
      im[j] = ti
    }
  }

  for (let len = 2; len <= size; len <<= 1) {
    const half = len >> 1
    const step = FFT_SIZE / len
    for (let start = 0; start < size; start += len) {
      for (let k = 0; k < half; k += 1) {
        const twIdx = k * step
        const wr = TWIDDLE.cos[twIdx]!
        const wi = inverse ? TWIDDLE.sin[twIdx]! : -TWIDDLE.sin[twIdx]!
        const odd = start + k + half
        const even = start + k
        const or = re[odd]!
        const oi = im[odd]!
        const tr = wr * or - wi * oi
        const ti = wr * oi + wi * or
        const er = re[even]!
        const ei = im[even]!
        re[odd] = er - tr
        im[odd] = ei - ti
        re[even] = er + tr
        im[even] = ei + ti
      }
    }
  }

  if (inverse) {
    const scale = 1 / size
    for (let i = 0; i < size; i += 1) {
      re[i] = re[i]! * scale
      im[i] = im[i]! * scale
    }
  }
}

interface ChannelState {
  inBuf: Float32Array
  dPrev: Float32Array
  delayBuf: Float32Array
  outBuf: Float32Array
  wsRe: Float32Array
  wsIm: Float32Array
  wmRe: Float32Array
  wmIm: Float32Array
  esTime: Float32Array
  ymTime: Float32Array
  ymScaled: Float32Array
  emTime: Float32Array
  cohRe: Float32Array
  cohIm: Float32Array
  cohScore: Float32Array
  wolaHistE: Float32Array
  wolaHistY: Float32Array
  wolaOverlap: Float32Array
  nePower: Float32Array
  tailPower: Float32Array
  misalign: Float32Array
  gainSmooth: Float32Array
  mainActive: boolean
  mainMisaligned: boolean
  prevUsedMain: boolean
  badMainBlocks: number
  lastNeRatio: number
  smoothD: number
  smoothEs: number
  smoothEmRaw: number
}

function createChannelState(): ChannelState {
  const misalign = new Float32Array(RES_BINS)
  misalign.fill(0.06)
  const gainSmooth = new Float32Array(RES_BINS)
  gainSmooth.fill(1)
  return {
    inBuf: new Float32Array(BLOCK_SIZE),
    dPrev: new Float32Array(BLOCK_SIZE),
    delayBuf: new Float32Array(RES_HOP),
    outBuf: new Float32Array(BLOCK_SIZE),
    wsRe: new Float32Array(PARTITIONS * HALF_BINS),
    wsIm: new Float32Array(PARTITIONS * HALF_BINS),
    wmRe: new Float32Array(PARTITIONS * HALF_BINS),
    wmIm: new Float32Array(PARTITIONS * HALF_BINS),
    esTime: new Float32Array(BLOCK_SIZE),
    ymTime: new Float32Array(BLOCK_SIZE),
    ymScaled: new Float32Array(BLOCK_SIZE),
    emTime: new Float32Array(BLOCK_SIZE),
    cohRe: new Float32Array(PARTITIONS * COARSE_BINS),
    cohIm: new Float32Array(PARTITIONS * COARSE_BINS),
    cohScore: new Float32Array(PARTITIONS),
    wolaHistE: new Float32Array(RES_HOP),
    wolaHistY: new Float32Array(RES_HOP),
    wolaOverlap: new Float32Array(RES_HOP),
    nePower: new Float32Array(RES_BINS),
    tailPower: new Float32Array(RES_BINS),
    misalign,
    gainSmooth,
    mainActive: false,
    mainMisaligned: false,
    prevUsedMain: false,
    badMainBlocks: 0,
    lastNeRatio: 0,
    smoothD: 0,
    smoothEs: 0,
    smoothEmRaw: 0,
  }
}

function resetChannelState(channel: ChannelState): void {
  channel.dPrev.fill(0)
  channel.delayBuf.fill(0)
  channel.outBuf.fill(0)
  channel.wsRe.fill(0)
  channel.wsIm.fill(0)
  channel.wmRe.fill(0)
  channel.wmIm.fill(0)
  channel.esTime.fill(0)
  channel.ymTime.fill(0)
  channel.ymScaled.fill(0)
  channel.emTime.fill(0)
  channel.cohRe.fill(0)
  channel.cohIm.fill(0)
  channel.cohScore.fill(0)
  channel.wolaHistE.fill(0)
  channel.wolaHistY.fill(0)
  channel.wolaOverlap.fill(0)
  channel.nePower.fill(0)
  channel.tailPower.fill(0)
  channel.misalign.fill(0.06)
  channel.gainSmooth.fill(1)
  channel.mainActive = false
  channel.mainMisaligned = false
  channel.prevUsedMain = false
  channel.badMainBlocks = 0
  channel.lastNeRatio = 0
  channel.smoothD = 0
  channel.smoothEs = 0
  channel.smoothEmRaw = 0
}

export class StreamEchoCancellerDSP {
  private readonly refPrev = new Float32Array(BLOCK_SIZE)
  private readonly refCur = new Float32Array(BLOCK_SIZE)
  private readonly xRe = new Float32Array(PARTITIONS * HALF_BINS)
  private readonly xIm = new Float32Array(PARTITIONS * HALF_BINS)
  private readonly refEnergies = new Float32Array(PARTITIONS)
  private readonly smoothSX = new Float32Array(HALF_BINS)
  private readonly partitionEnergy = new Float32Array(PARTITIONS)
  private readonly partitionGain = new Float32Array(PARTITIONS)
  private readonly focusKernel = new Float32Array(PARTITIONS)

  // Scratch FFT and spectral buffers (single-threaded on audio render thread)
  private readonly fftRe = new Float32Array(FFT_SIZE)
  private readonly fftIm = new Float32Array(FFT_SIZE)
  private readonly dCoarseRe = new Float32Array(COARSE_BINS)
  private readonly dCoarseIm = new Float32Array(COARSE_BINS)
  private readonly errSpecRe = new Float32Array(HALF_BINS)
  private readonly errSpecIm = new Float32Array(HALF_BINS)
  private readonly mainSpecRe = new Float32Array(HALF_BINS)
  private readonly mainSpecIm = new Float32Array(HALF_BINS)

  // Stage 2 WOLA scratch buffers (512-pt)
  private readonly resRe = new Float32Array(RES_FFT_SIZE)
  private readonly resIm = new Float32Array(RES_FFT_SIZE)
  private readonly eSpecRe = new Float32Array(RES_BINS)
  private readonly eSpecIm = new Float32Array(RES_BINS)
  private readonly pE = new Float32Array(RES_BINS)
  private readonly pY = new Float32Array(RES_BINS)
  private readonly gainRaw = new Float32Array(RES_BINS)
  private readonly gainFreq = new Float32Array(RES_BINS)

  private readonly channels: [ChannelState, ChannelState] = [
    createChannelState(),
    createChannelState(),
  ]

  private head = 0
  private blockCount = 0
  private ioPos = 0
  private tailHold = 0
  private refSpectrumCleared = true
  private muted = false

  get active(): boolean {
    return this.channels[0].mainActive || this.channels[1].mainActive
  }

  setMuted(muted: boolean): void {
    this.muted = muted
  }

  reset(): void {
    this.refPrev.fill(0)
    this.refCur.fill(0)
    this.xRe.fill(0)
    this.xIm.fill(0)
    this.refEnergies.fill(0)
    this.smoothSX.fill(0)
    this.head = 0
    this.blockCount = 0
    this.tailHold = 0
    this.refSpectrumCleared = true
    resetChannelState(this.channels[0])
    resetChannelState(this.channels[1])
  }

  process(
    screenL: Float32Array,
    screenR: Float32Array | null,
    ref: Float32Array,
    outL: Float32Array,
    outR: Float32Array | null,
  ): void {
    const frames = screenL.length
    const hasRight = screenR !== null
    const ch0 = this.channels[0]
    const ch1 = this.channels[1]

    for (let i = 0; i < frames; i += 1) {
      const pos = this.ioPos
      const sampleL = this.muted ? 0 : ch0.outBuf[pos]!
      outL[i] = sampleL
      if (outR !== null) {
        outR[i] = this.muted ? 0 : hasRight ? ch1.outBuf[pos]! : sampleL
      }

      ch0.inBuf[pos] = screenL[i]!
      ch1.inBuf[pos] = screenR !== null ? screenR[i]! : 0
      this.refCur[pos] = ref[i]!

      const nextPos = pos + 1
      if (nextPos === BLOCK_SIZE) {
        this.ioPos = 0
        this.processBlock(hasRight)
      } else {
        this.ioPos = nextPos
      }
    }
  }

  private processBlock(hasRight: boolean): void {
    // 1. Update reference delay line & energy tracking
    this.head = (this.head - 1 + PARTITIONS) % PARTITIONS
    const headSlot = this.head

    let refEnergy = 0
    for (let n = 0; n < BLOCK_SIZE; n += 1) {
      const s = this.refCur[n]!
      refEnergy += s * s
      this.fftRe[n] = this.refPrev[n]!
      this.fftRe[BLOCK_SIZE + n] = s
      this.fftIm[n] = 0
      this.fftIm[BLOCK_SIZE + n] = 0
      this.refPrev[n] = s
    }
    this.refEnergies[headSlot] = refEnergy / BLOCK_SIZE

    let maxRefEnergy = 0
    for (let m = 0; m < PARTITIONS; m += 1) {
      const e = this.refEnergies[m]!
      if (e > maxRefEnergy) maxRefEnergy = e
    }

    if (maxRefEnergy >= 1e-9) {
      this.tailHold = TAIL_HOLD_BLOCKS
    } else if (this.tailHold > 0) {
      this.tailHold -= 1
    }

    if (maxRefEnergy < 1e-9 && this.tailHold === 0) {
      if (!this.refSpectrumCleared) {
        this.xRe.fill(0)
        this.xIm.fill(0)
        this.refSpectrumCleared = true
      }
      for (let k = 0; k < HALF_BINS; k += 1) {
        this.smoothSX[k] = 0.5 * this.smoothSX[k]!
      }
      this.passthroughChannel(this.channels[0])
      if (hasRight) this.passthroughChannel(this.channels[1])
      this.blockCount += 1
      return
    }

    this.refSpectrumCleared = false
    fft(this.fftRe, this.fftIm, FFT_SIZE, false)
    const slotBase = headSlot * HALF_BINS
    for (let k = 0; k < HALF_BINS; k += 1) {
      this.xRe[slotBase + k] = this.fftRe[k]!
      this.xIm[slotBase + k] = this.fftIm[k]!
    }

    // 2. Smooth per-bin reference power across all partitions
    for (let k = 0; k < HALF_BINS; k += 1) {
      let sx = 0
      for (let m = 0; m < PARTITIONS; m += 1) {
        const idx = m * HALF_BINS + k
        const xr = this.xRe[idx]!
        const xi = this.xIm[idx]!
        sx += xr * xr + xi * xi
      }
      this.smoothSX[k] = 0.7 * this.smoothSX[k]! + 0.3 * sx
    }

    // 3. Process active screen channels independently
    this.processChannel(this.channels[0], maxRefEnergy)
    if (hasRight) {
      this.processChannel(this.channels[1], maxRefEnergy)
    }
    this.blockCount += 1
  }

  private passthroughChannel(channel: ChannelState): void {
    const d = channel.inBuf
    if (this.muted) {
      channel.outBuf.fill(0)
      channel.delayBuf.set(d.subarray(RES_HOP, BLOCK_SIZE))
      channel.wolaHistE.fill(0)
      channel.wolaHistY.fill(0)
      channel.wolaOverlap.fill(0)
      channel.dPrev.set(d)
      channel.prevUsedMain = false
      return
    }

    for (let n = 0; n < RES_HOP; n += 1) {
      channel.outBuf[n] = channel.delayBuf[n]!
      channel.outBuf[RES_HOP + n] = d[n]!
    }

    if (channel.prevUsedMain) {
      for (let n = 0; n < CROSSFADE_SAMPLES; n += 1) {
        const w = WIN_512[RES_HOP + n]!
        const w2 = w * w
        const prevSample = w2 > 1e-4 ? channel.wolaOverlap[n]! / w2 : channel.delayBuf[n]!
        const alpha = n / CROSSFADE_SAMPLES
        channel.outBuf[n] = prevSample * (1 - alpha) + channel.delayBuf[n]! * alpha
      }
      channel.prevUsedMain = false
    }

    channel.delayBuf.set(d.subarray(RES_HOP, BLOCK_SIZE))
    channel.wolaHistE.set(d.subarray(RES_HOP, BLOCK_SIZE))
    channel.wolaHistY.fill(0)
    for (let n = 0; n < RES_HOP; n += 1) {
      const w = WIN_512[RES_HOP + n]!
      channel.wolaOverlap[n] = w * w * d[RES_HOP + n]!
    }
    channel.dPrev.set(d)
  }

  private updateDelayCoherence(
    channel: ChannelState,
    energyD: number,
  ): { cohBestM: number; cohLocked: boolean } {
    const d = channel.inBuf
    for (let n = 0; n < BLOCK_SIZE; n += 1) {
      this.fftRe[n] = channel.dPrev[n]!
      this.fftRe[BLOCK_SIZE + n] = d[n]!
      this.fftIm[n] = 0
      this.fftIm[BLOCK_SIZE + n] = 0
    }
    channel.dPrev.set(d)
    fft(this.fftRe, this.fftIm, FFT_SIZE, false)

    for (let b = 0; b < COARSE_BINS; b += 1) {
      const k = COARSE_START_BIN + b * COARSE_STEP_BIN
      this.dCoarseRe[b] = this.fftRe[k]!
      this.dCoarseIm[b] = this.fftIm[k]!
    }

    let cohBestM = 0
    let cohPeak = 0
    let cohSum = 0
    const updateActive = energyD > 1e-9

    for (let m = 0; m < PARTITIONS; m += 1) {
      const slot = (this.head + m) % PARTITIONS
      const slotActive = updateActive && this.refEnergies[slot]! > 1e-8
      const slotBase = slot * HALF_BINS
      const cohBase = m * COARSE_BINS
      let score = 0

      if (slotActive) {
        for (let b = 0; b < COARSE_BINS; b += 1) {
          const k = COARSE_START_BIN + b * COARSE_STEP_BIN
          const xr = this.xRe[slotBase + k]!
          const xi = this.xIm[slotBase + k]!
          const dr = this.dCoarseRe[b]!
          const di = this.dCoarseIm[b]!
          const crossRe = dr * xr + di * xi
          const crossIm = di * xr - dr * xi
          const invMag = 1 / (Math.sqrt(crossRe * crossRe + crossIm * crossIm) + 1e-9)
          const idx = cohBase + b
          const cr = 0.82 * channel.cohRe[idx]! + 0.18 * crossRe * invMag
          const ci = 0.82 * channel.cohIm[idx]! + 0.18 * crossIm * invMag
          channel.cohRe[idx] = cr
          channel.cohIm[idx] = ci
          score += cr * cr + ci * ci
        }
        score /= COARSE_BINS
        channel.cohScore[m] = score
      } else {
        score = channel.cohScore[m]!
      }

      cohSum += score
      if (score > cohPeak) {
        cohPeak = score
        cohBestM = m
      }
    }

    const cohMean = cohSum / PARTITIONS
    const cohLocked = cohPeak > 0.19 && cohPeak > 1.75 * cohMean
    return { cohBestM, cohLocked }
  }

  private projectPartition(channel: ChannelState, partition: number): void {
    const projBase = partition * HALF_BINS
    for (let k = 0; k < HALF_BINS; k += 1) {
      this.fftRe[k] = channel.wsRe[projBase + k]!
      this.fftIm[k] = k === 0 || k === BLOCK_SIZE ? 0 : channel.wsIm[projBase + k]!
    }
    for (let k = 1; k < BLOCK_SIZE; k += 1) {
      this.fftRe[FFT_SIZE - k] = this.fftRe[k]!
      this.fftIm[FFT_SIZE - k] = -this.fftIm[k]!
    }
    fft(this.fftRe, this.fftIm, FFT_SIZE, true)
    for (let n = BLOCK_SIZE; n < FFT_SIZE; n += 1) {
      this.fftRe[n] = 0
      this.fftIm[n] = 0
    }
    for (let n = 0; n < BLOCK_SIZE; n += 1) {
      this.fftIm[n] = 0
    }
    fft(this.fftRe, this.fftIm, FFT_SIZE, false)
    for (let k = 0; k < HALF_BINS; k += 1) {
      channel.wsRe[projBase + k] = this.fftRe[k]!
      channel.wsIm[projBase + k] = k === 0 || k === BLOCK_SIZE ? 0 : this.fftIm[k]!
    }
  }

  private applyResHop(
    channel: ChannelState,
    emPrev: Float32Array,
    emCur: Float32Array,
    ymPrev: Float32Array,
    ymCur: Float32Array,
    compStress: number,
    outSlice: Float32Array,
    outOffset: number,
  ): void {
    // 1. Windowed 512-pt FFT of residual error e = [emPrev, emCur]
    for (let n = 0; n < RES_HOP; n += 1) {
      this.resRe[n] = emPrev[n]! * WIN_512[n]!
      this.resRe[RES_HOP + n] = emCur[n]! * WIN_512[RES_HOP + n]!
      this.resIm[n] = 0
      this.resIm[RES_HOP + n] = 0
    }
    fft(this.resRe, this.resIm, RES_FFT_SIZE, false)
    for (let k = 0; k < RES_BINS; k += 1) {
      const er = this.resRe[k]!
      const ei = this.resIm[k]!
      this.eSpecRe[k] = er
      this.eSpecIm[k] = ei
      this.pE[k] = er * er + ei * ei
    }

    // 2. Windowed 512-pt FFT of linear echo estimate y = [ymPrev, ymCur]
    for (let n = 0; n < RES_HOP; n += 1) {
      this.resRe[n] = ymPrev[n]! * WIN_512[n]!
      this.resRe[RES_HOP + n] = ymCur[n]! * WIN_512[RES_HOP + n]!
      this.resIm[n] = 0
      this.resIm[RES_HOP + n] = 0
    }
    fft(this.resRe, this.resIm, RES_FFT_SIZE, false)
    let voiceEchoSum = 0
    let sumY = 0
    let sumNe = 0
    for (let k = 0; k < RES_BINS; k += 1) {
      const yr = this.resRe[k]!
      const yi = this.resIm[k]!
      const py = yr * yr + yi * yi
      this.pY[k] = py
      sumY += py
      if (k >= 1 && k <= 40) voiceEchoSum += py
    }

    // 3. Track near-end game/music spectrum first so double-talk freezes misalignment
    for (let k = 0; k < RES_BINS; k += 1) {
      const pe = this.pE[k]!
      const py = this.pY[k]!
      const dtMult = k > 64 ? 3.6 : 1.45
      if (py < 0.18 * (pe + 1e-10) || pe > dtMult * (py + 1e-10)) {
        channel.nePower[k] = 0.7 * channel.nePower[k]! + 0.3 * pe
      } else {
        channel.nePower[k] = 0.94 * channel.nePower[k]!
      }
      sumNe += channel.nePower[k]!
    }

    const neRatio = sumNe / (sumNe + sumY + 1e-10)
    channel.lastNeRatio = neRatio

    for (let k = 0; k < RES_BINS; k += 1) {
      const pe = this.pE[k]!
      const py = this.pY[k]!
      const pNe = channel.nePower[k]!
      if (neRatio < 0.15 && pNe < 0.2 * pe && py > 1e-9) {
        const obsMis = Math.min(1.2, pe / (py + 1e-10))
        const updated = 0.88 * channel.misalign[k]! + 0.12 * obsMis
        channel.misalign[k] = Math.max(0.03, Math.min(1.2, updated))
      }
      channel.tailPower[k] = Math.max(
        0.7 * channel.tailPower[k]!,
        0.06 * channel.misalign[k]! * py,
      )
    }

    const dtBypass = Math.min(1, Math.max(0, (neRatio - 0.12) / 0.26))
    const suppressWeight = Math.max(compStress, 1 - dtBypass)
    const gFloor = 1 - suppressWeight * (1 - 0.018)
    const eta = (0.6 + 1.5 * suppressWeight) * suppressWeight
    const nlScale = suppressWeight * (0.018 + 0.09 * compStress) * (voiceEchoSum / 96)
    const stressFactor = suppressWeight * 0.25 * compStress

    for (let k = 0; k < RES_BINS; k += 1) {
      const pe = this.pE[k]!
      const py = this.pY[k]!
      const hfDrift = 0.35 * (k / RES_BINS)
      const nlFloor = k >= 2 && k <= 160 ? nlScale : 0
      const pRes = (channel.misalign[k]! + hfDrift + stressFactor) * py + channel.tailPower[k]! + nlFloor
      const postClean = Math.max(0, pe - eta * pRes)
      this.gainRaw[k] = Math.max(gFloor, Math.min(1, postClean / (pe + 1e-10)))
    }

    // 4. 3-bin spectral smoothing + asymmetric temporal smoothing
    for (let k = 0; k < RES_BINS; k += 1) {
      const prev = k > 0 ? this.gainRaw[k - 1]! : this.gainRaw[0]!
      const cur = this.gainRaw[k]!
      const next = k < RES_BINS - 1 ? this.gainRaw[k + 1]! : this.gainRaw[RES_BINS - 1]!
      this.gainFreq[k] = 0.2 * prev + 0.6 * cur + 0.2 * next
    }

    for (let k = 0; k < RES_BINS; k += 1) {
      const gTarget = this.gainFreq[k]!
      const gOld = channel.gainSmooth[k]!
      const g = gTarget < gOld ? 0.35 * gOld + 0.65 * gTarget : 0.82 * gOld + 0.18 * gTarget
      channel.gainSmooth[k] = g
      const re = this.eSpecRe[k]! * g
      const im = k === 0 || k === RES_HOP ? 0 : this.eSpecIm[k]! * g
      this.resRe[k] = re
      this.resIm[k] = im
      if (k > 0 && k < RES_HOP) {
        this.resRe[RES_FFT_SIZE - k] = re
        this.resIm[RES_FFT_SIZE - k] = -im
      }
    }

    // 5. IFFT + synthesis window + WOLA overlap-add
    fft(this.resRe, this.resIm, RES_FFT_SIZE, true)
    for (let n = 0; n < RES_HOP; n += 1) {
      outSlice[outOffset + n] = channel.wolaOverlap[n]! + this.resRe[n]! * WIN_512[n]!
      channel.wolaOverlap[n] = this.resRe[RES_HOP + n]! * WIN_512[RES_HOP + n]!
    }
  }

  private processChannel(channel: ChannelState, maxRefEnergy: number): void {
    const d = channel.inBuf
    let energyD = 0
    for (let n = 0; n < BLOCK_SIZE; n += 1) {
      const s = d[n]!
      energyD += s * s
    }

    if (this.muted) {
      this.passthroughChannel(channel)
      return
    }
    if (energyD < 1e-10) {
      this.passthroughChannel(channel)
      return
    }

    const { cohBestM, cohLocked } = this.updateDelayCoherence(channel, energyD)

    // Shadow and optional Main filter frequency-domain convolution
    const useMainFilter = channel.mainActive
    this.fftRe.fill(0)
    this.fftIm.fill(0)

    for (let k = 0; k < HALF_BINS; k += 1) {
      let ysRe = 0
      let ysIm = 0
      let ymRe = 0
      let ymIm = 0

      for (let m = 0; m < PARTITIONS; m += 1) {
        const xIdx = ((this.head + m) % PARTITIONS) * HALF_BINS + k
        const wIdx = m * HALF_BINS + k
        const xr = this.xRe[xIdx]!
        const xi = this.xIm[xIdx]!

        const wsr = channel.wsRe[wIdx]!
        const wsi = channel.wsIm[wIdx]!
        ysRe += wsr * xr - wsi * xi
        ysIm += wsr * xi + wsi * xr

        if (useMainFilter) {
          const wmr = channel.wmRe[wIdx]!
          const wmi = channel.wmIm[wIdx]!
          ymRe += wmr * xr - wmi * xi
          ymIm += wmr * xi + wmi * xr
        }
      }

      this.fftRe[k] = ysRe
      this.fftIm[k] = k === 0 || k === BLOCK_SIZE ? 0 : ysIm
      if (useMainFilter) {
        this.mainSpecRe[k] = ymRe
        this.mainSpecIm[k] = k === 0 || k === BLOCK_SIZE ? 0 : ymIm
      }
    }

    // Conjugate symmetry for shadow IFFT
    for (let k = 1; k < BLOCK_SIZE; k += 1) {
      this.fftRe[FFT_SIZE - k] = this.fftRe[k]!
      this.fftIm[FFT_SIZE - k] = -this.fftIm[k]!
    }
    fft(this.fftRe, this.fftIm, FFT_SIZE, true)

    let energyEs = 0
    for (let n = 0; n < BLOCK_SIZE; n += 1) {
      const err = d[n]! - this.fftRe[BLOCK_SIZE + n]!
      channel.esTime[n] = err
      energyEs += err * err
    }

    let energyEmRaw = energyD
    let energyEm = energyD
    let rDy = 0
    let alpha = 1
    if (useMainFilter) {
      for (let k = 0; k < HALF_BINS; k += 1) {
        this.fftRe[k] = this.mainSpecRe[k]!
        this.fftIm[k] = this.mainSpecIm[k]!
      }
      for (let k = 1; k < BLOCK_SIZE; k += 1) {
        this.fftRe[FFT_SIZE - k] = this.fftRe[k]!
        this.fftIm[FFT_SIZE - k] = -this.fftIm[k]!
      }
      fft(this.fftRe, this.fftIm, FFT_SIZE, true)

      let energyYm = 0
      energyEmRaw = 0
      for (let n = 0; n < BLOCK_SIZE; n += 1) {
        const y = this.fftRe[BLOCK_SIZE + n]!
        const dn = d[n]!
        const diff = dn - y
        channel.ymTime[n] = y
        energyYm += y * y
        rDy += dn * y
        energyEmRaw += diff * diff
      }

      // Regularized compressor/limiter gain projection (alpha)
      const excessNear = Math.max(0, energyD - energyYm)
      const reg = (1.2 * excessNear) / (energyYm + 1e-10)
      alpha = energyYm > 1e-10
        ? Math.min(2.2, Math.max(0, (Math.max(0, rDy) + reg * energyYm) / ((1 + reg) * energyYm + 1e-10)))
        : 1

      energyEm = 0
      for (let n = 0; n < BLOCK_SIZE; n += 1) {
        const ys = alpha * channel.ymTime[n]!
        const err = d[n]! - ys
        channel.ymScaled[n] = ys
        channel.emTime[n] = err
        energyEm += err * err
      }
      channel.mainMisaligned = energyYm > 1e-8 && energyEmRaw > 0.08 * energyYm && channel.lastNeRatio < 0.2
    } else {
      channel.mainMisaligned = false
    }

    // Proportionate partition energies (always needed for sparsity gate & IPNLMS)
    let pSum = 0
    let peakPartition = 0
    let top1 = 0
    let top2 = 0
    for (let m = 0; m < PARTITIONS; m += 1) {
      let pm = 0
      const base = m * HALF_BINS
      for (let k = 0; k < HALF_BINS; k += 1) {
        const wr = channel.wsRe[base + k]!
        const wi = channel.wsIm[base + k]!
        pm += wr * wr + wi * wi
      }
      this.partitionEnergy[m] = pm
      pSum += pm
      if (pm >= top1) {
        top2 = top1
        top1 = pm
        peakPartition = m
      } else if (pm > top2) {
        top2 = pm
      }
    }

    // Adapt shadow filter only when reference is non-silent
    if (maxRefEnergy >= 1e-8) {
      for (let n = 0; n < BLOCK_SIZE; n += 1) {
        this.fftRe[n] = 0
        this.fftIm[n] = 0
        this.fftRe[BLOCK_SIZE + n] = channel.esTime[n]!
        this.fftIm[BLOCK_SIZE + n] = 0
      }
      fft(this.fftRe, this.fftIm, FFT_SIZE, false)
      for (let k = 0; k < HALF_BINS; k += 1) {
        this.errSpecRe[k] = this.fftRe[k]!
        this.errSpecIm[k] = this.fftIm[k]!
      }

      const uniform = (1 - PROPORTIONATE_KAPPA) / PARTITIONS
      const epsP = 1e-8
      const epsPerPart = epsP / PARTITIONS
      const pDenom = pSum + epsP
      for (let m = 0; m < PARTITIONS; m += 1) {
        this.partitionGain[m] = uniform + PROPORTIONATE_KAPPA * ((this.partitionEnergy[m]! + epsPerPart) / pDenom)
      }

      if (cohLocked) {
        this.focusKernel.fill(0)
        const offsets = [-1, 0, 1, 2]
        const weights = [0.35, 0.45, 0.15, 0.05]
        let kSum = 0
        for (let i = 0; i < 4; i += 1) {
          const idx = cohBestM + offsets[i]!
          if (idx >= 0 && idx < PARTITIONS) {
            this.focusKernel[idx] = weights[i]!
            kSum += weights[i]!
          }
        }
        const focusWeight = pSum < 1e-4 ? 0.55 : 0.2
        const ipnlmsWeight = 1 - focusWeight
        for (let m = 0; m < PARTITIONS; m += 1) {
          this.partitionGain[m] = ipnlmsWeight * this.partitionGain[m]! + focusWeight * (this.focusKernel[m]! / kSum)
        }
      }

      const fastShadow = cohLocked && channel.lastNeRatio < 0.25 && (!channel.mainActive || channel.mainMisaligned)
      const mu = fastShadow ? 0.75 : 0.55
      const errBrake = fastShadow ? 0.35 : 1.45
      const invPartitions = 1 / PARTITIONS
      const oneMinusLeak = 1 - LEAKAGE

      for (let k = 0; k < HALF_BINS; k += 1) {
        let weightedPower = 0
        for (let m = 0; m < PARTITIONS; m += 1) {
          const xIdx = ((this.head + m) % PARTITIONS) * HALF_BINS + k
          const xr = this.xRe[xIdx]!
          const xi = this.xIm[xIdx]!
          weightedPower += this.partitionGain[m]! * (xr * xr + xi * xi)
        }

        const er = this.errSpecRe[k]!
        const ei = this.errSpecIm[k]!
        const errPower = er * er + ei * ei
        const denom = Math.max(weightedPower, this.smoothSX[k]! * invPartitions) + errBrake * errPower + 1e-8

        for (let m = 0; m < PARTITIONS; m += 1) {
          const step = (mu * this.partitionGain[m]!) / denom
          const xIdx = ((this.head + m) % PARTITIONS) * HALF_BINS + k
          const wIdx = m * HALF_BINS + k
          const xr = this.xRe[xIdx]!
          const xi = this.xIm[xIdx]!
          const gradRe = xr * er + xi * ei
          const gradIm = xr * ei - xi * er
          channel.wsRe[wIdx] = oneMinusLeak * channel.wsRe[wIdx]! + step * gradRe
          channel.wsIm[wIdx] = oneMinusLeak * channel.wsIm[wIdx]! + step * gradIm
        }
      }

      let projectedPeak = false
      let projectedCoh = !cohLocked
      for (let p = 0; p < PROJECTIONS_PER_BLOCK; p += 1) {
        const projPartition = (this.blockCount * PROJECTIONS_PER_BLOCK + p) % PARTITIONS
        if (projPartition === peakPartition) projectedPeak = true
        if (projPartition === cohBestM) projectedCoh = true
        this.projectPartition(channel, projPartition)
      }
      if (!projectedPeak) this.projectPartition(channel, peakPartition)
      if (!projectedCoh && cohBestM !== peakPartition) this.projectPartition(channel, cohBestM)
    }

    // Dual-path decision & non-destructive divergence protection
    if (maxRefEnergy > 1e-7) {
      const top2Energy = top1 + top2
      const sparseEnough = pSum > 1e-9 && (top2Energy > 0.14 * pSum || cohLocked)

      channel.smoothD = 0.85 * channel.smoothD + 0.15 * energyD
      channel.smoothEs = 0.85 * channel.smoothEs + 0.15 * energyEs
      channel.smoothEmRaw = useMainFilter
        ? 0.85 * channel.smoothEmRaw + 0.15 * energyEmRaw
        : channel.smoothD

      const promoteInitial = !channel.mainActive && sparseEnough && channel.smoothEs < 0.88 * channel.smoothD
      const promoteRatio = channel.lastNeRatio < 0.2 ? 0.97 : 0.92
      const promoteUpdate = channel.mainActive
        && sparseEnough
        && channel.smoothEs < promoteRatio * channel.smoothEmRaw
        && channel.smoothEs < 0.95 * channel.smoothD

      if (promoteInitial || promoteUpdate) {
        channel.wmRe.set(channel.wsRe)
        channel.wmIm.set(channel.wsIm)
        channel.emTime.set(channel.esTime)
        for (let n = 0; n < BLOCK_SIZE; n += 1) {
          channel.ymScaled[n] = d[n]! - channel.esTime[n]!
        }
        energyEm = energyEs
        alpha = 1
        channel.mainActive = true
        channel.smoothEmRaw = channel.smoothEs
        channel.badMainBlocks = 0
      } else if (
        channel.mainActive
        && channel.smoothEs > 1.65 * channel.smoothEmRaw
        && channel.smoothEmRaw < 0.65 * channel.smoothD
      ) {
        channel.wsRe.set(channel.wmRe)
        channel.wsIm.set(channel.wmIm)
        channel.smoothEs = channel.smoothEmRaw
      }

      if (useMainFilter && rDy <= 0 && energyEmRaw > 1.2 * energyD) {
        channel.badMainBlocks += 1
      } else {
        channel.badMainBlocks = 0
      }

      if (channel.mainActive && channel.badMainBlocks >= 36) {
        channel.wmRe.fill(0)
        channel.wmIm.fill(0)
        channel.mainActive = false
        channel.badMainBlocks = 0
        channel.smoothEmRaw = channel.smoothD
      }
    }

    // Stage 2 WOLA Non-Linear Residual Echo Suppressor or constant-latency passthrough
    const outputMain = channel.mainActive && energyEm <= 1.15 * energyD
    if (!outputMain) {
      this.passthroughChannel(channel)
      return
    }

    const compStress = Math.min(1, 1.25 * Math.abs(alpha - 1))
    const emFirst = channel.emTime.subarray(0, RES_HOP)
    const emSecond = channel.emTime.subarray(RES_HOP, BLOCK_SIZE)
    const ymFirst = channel.ymScaled.subarray(0, RES_HOP)
    const ymSecond = channel.ymScaled.subarray(RES_HOP, BLOCK_SIZE)

    this.applyResHop(channel, channel.wolaHistE, emFirst, channel.wolaHistY, ymFirst, compStress, channel.outBuf, 0)
    this.applyResHop(channel, emFirst, emSecond, ymFirst, ymSecond, compStress, channel.outBuf, RES_HOP)

    channel.wolaHistE.set(emSecond)
    channel.wolaHistY.set(ymSecond)
    channel.delayBuf.set(d.subarray(RES_HOP, BLOCK_SIZE))
    channel.prevUsedMain = true
  }
}
