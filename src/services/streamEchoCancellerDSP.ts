/**
 * Dual-path Proportionate Partitioned Block Frequency-Domain Adaptive Filter
 * (PBFDAF) for removing remote voice playback echo from captured screen audio
 * when Chromium falls back to single-endpoint loopback (e.g. FxSound/VoiceMeeter).
 *
 * Runs with zero heap allocations per audio render quantum so it is safe on
 * the AudioWorklet rendering thread.
 */

const FFT_SIZE = 1024
const BLOCK_SIZE = 512
const HALF_BINS = FFT_SIZE / 2 + 1 // 513
const PARTITIONS = 28 // 28 * 512 = 14,336 samples (~299 ms at 48 kHz)
const CROSSFADE_SAMPLES = 32
const PROPORTIONATE_KAPPA = 0.55
const LEAKAGE = 1e-6
const PROJECTIONS_PER_BLOCK = 7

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

const BIT_REV = buildBitReverseTable(FFT_SIZE)
const TWIDDLE = buildTwiddleTables(FFT_SIZE)

/** In-place iterative Cooley-Tukey radix-2 complex FFT (zero allocations). */
function fft(re: Float32Array, im: Float32Array, inverse: boolean): void {
  for (let i = 0; i < FFT_SIZE; i += 1) {
    const j = BIT_REV[i]!
    if (i < j) {
      const tr = re[i]!
      const ti = im[i]!
      re[i] = re[j]!
      im[i] = im[j]!
      re[j] = tr
      im[j] = ti
    }
  }

  for (let len = 2; len <= FFT_SIZE; len <<= 1) {
    const half = len >> 1
    const step = FFT_SIZE / len
    for (let start = 0; start < FFT_SIZE; start += len) {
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
    const scale = 1 / FFT_SIZE
    for (let i = 0; i < FFT_SIZE; i += 1) {
      re[i] = re[i]! * scale
      im[i] = im[i]! * scale
    }
  }
}

interface ChannelState {
  inBuf: Float32Array
  outBuf: Float32Array
  wsRe: Float32Array
  wsIm: Float32Array
  wmRe: Float32Array
  wmIm: Float32Array
  esTime: Float32Array
  emTime: Float32Array
  mainActive: boolean
  prevUsedMain: boolean
  smoothD: number
  smoothEs: number
  smoothEm: number
}

function createChannelState(): ChannelState {
  return {
    inBuf: new Float32Array(BLOCK_SIZE),
    outBuf: new Float32Array(BLOCK_SIZE),
    wsRe: new Float32Array(PARTITIONS * HALF_BINS),
    wsIm: new Float32Array(PARTITIONS * HALF_BINS),
    wmRe: new Float32Array(PARTITIONS * HALF_BINS),
    wmIm: new Float32Array(PARTITIONS * HALF_BINS),
    esTime: new Float32Array(BLOCK_SIZE),
    emTime: new Float32Array(BLOCK_SIZE),
    mainActive: false,
    prevUsedMain: false,
    smoothD: 0,
    smoothEs: 0,
    smoothEm: 0,
  }
}

function resetChannelState(channel: ChannelState): void {
  channel.wsRe.fill(0)
  channel.wsIm.fill(0)
  channel.wmRe.fill(0)
  channel.wmIm.fill(0)
  channel.esTime.fill(0)
  channel.emTime.fill(0)
  channel.mainActive = false
  channel.prevUsedMain = false
  channel.smoothD = 0
  channel.smoothEs = 0
  channel.smoothEm = 0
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

  // Scratch FFT buffers (single-threaded on audio render thread)
  private readonly fftRe = new Float32Array(FFT_SIZE)
  private readonly fftIm = new Float32Array(FFT_SIZE)
  private readonly errSpecRe = new Float32Array(HALF_BINS)
  private readonly errSpecIm = new Float32Array(HALF_BINS)
  private readonly mainSpecRe = new Float32Array(HALF_BINS)
  private readonly mainSpecIm = new Float32Array(HALF_BINS)

  private readonly channels: [ChannelState, ChannelState] = [
    createChannelState(),
    createChannelState(),
  ]

  private head = 0
  private blockCount = 0
  private ioPos = 0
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
    // 1. Update reference delay line & compute FFT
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

    if (maxRefEnergy < 1e-9) {
      // Nobody is speaking anywhere in the ~300 ms reference window:
      // skip FFT and pass screen audio through untouched.
      this.xRe.fill(0)
      this.xIm.fill(0)
      this.smoothSX.fill(0)
      this.passthroughChannel(this.channels[0])
      if (hasRight) this.passthroughChannel(this.channels[1])
      this.blockCount += 1
      return
    }

    fft(this.fftRe, this.fftIm, false)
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
    channel.outBuf.set(channel.inBuf)
    channel.prevUsedMain = false
  }

  private processChannel(channel: ChannelState, maxRefEnergy: number): void {
    const d = channel.inBuf
    let energyD = 0
    for (let n = 0; n < BLOCK_SIZE; n += 1) {
      const s = d[n]!
      energyD += s * s
    }

    if (this.muted) {
      channel.outBuf.fill(0)
      channel.prevUsedMain = false
      return
    }
    if (energyD < 1e-10) {
      channel.outBuf.set(d)
      channel.prevUsedMain = false
      return
    }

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
    fft(this.fftRe, this.fftIm, true)

    let energyEs = 0
    for (let n = 0; n < BLOCK_SIZE; n += 1) {
      const err = d[n]! - this.fftRe[BLOCK_SIZE + n]!
      channel.esTime[n] = err
      energyEs += err * err
    }

    let energyEm = energyD
    if (useMainFilter) {
      for (let k = 0; k < HALF_BINS; k += 1) {
        this.fftRe[k] = this.mainSpecRe[k]!
        this.fftIm[k] = this.mainSpecIm[k]!
      }
      for (let k = 1; k < BLOCK_SIZE; k += 1) {
        this.fftRe[FFT_SIZE - k] = this.fftRe[k]!
        this.fftIm[FFT_SIZE - k] = -this.fftIm[k]!
      }
      fft(this.fftRe, this.fftIm, true)

      energyEm = 0
      for (let n = 0; n < BLOCK_SIZE; n += 1) {
        const err = d[n]! - this.fftRe[BLOCK_SIZE + n]!
        channel.emTime[n] = err
        energyEm += err * err
      }
    }

    // Shadow error FFT: [zeros(512), esTime]
    for (let n = 0; n < BLOCK_SIZE; n += 1) {
      this.fftRe[n] = 0
      this.fftIm[n] = 0
      this.fftRe[BLOCK_SIZE + n] = channel.esTime[n]!
      this.fftIm[BLOCK_SIZE + n] = 0
    }
    fft(this.fftRe, this.fftIm, false)
    for (let k = 0; k < HALF_BINS; k += 1) {
      this.errSpecRe[k] = this.fftRe[k]!
      this.errSpecIm[k] = this.fftIm[k]!
    }

    // Proportionate partition gains (IPNLMS-style)
    let pSum = 0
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
    }

    const uniform = (1 - PROPORTIONATE_KAPPA) / PARTITIONS
    const pNorm = pSum + 1e-10
    for (let m = 0; m < PARTITIONS; m += 1) {
      this.partitionGain[m] = uniform + PROPORTIONATE_KAPPA * (this.partitionEnergy[m]! / pNorm)
    }

    // Constrained proportionate frequency-domain NLMS update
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
      const denom = Math.max(weightedPower, this.smoothSX[k]! * invPartitions) + 1.5 * errPower + 1e-8

      for (let m = 0; m < PARTITIONS; m += 1) {
        const step = (0.55 * this.partitionGain[m]!) / denom
        const xIdx = ((this.head + m) % PARTITIONS) * HALF_BINS + k
        const wIdx = m * HALF_BINS + k
        const xr = this.xRe[xIdx]!
        const xi = this.xIm[xIdx]!

        // conj(X) * E = (xr*er + xi*ei) + j*(xr*ei - xi*er)
        const gradRe = xr * er + xi * ei
        const gradIm = xr * ei - xi * er
        channel.wsRe[wIdx] = oneMinusLeak * channel.wsRe[wIdx]! + step * gradRe
        channel.wsIm[wIdx] = oneMinusLeak * channel.wsIm[wIdx]! + step * gradIm
      }
    }

    // Round-robin overlap-save gradient constraint
    for (let p = 0; p < PROJECTIONS_PER_BLOCK; p += 1) {
      const projPartition = (this.blockCount * PROJECTIONS_PER_BLOCK + p) % PARTITIONS
      const projBase = projPartition * HALF_BINS
      for (let k = 0; k < HALF_BINS; k += 1) {
        this.fftRe[k] = channel.wsRe[projBase + k]!
        this.fftIm[k] = k === 0 || k === BLOCK_SIZE ? 0 : channel.wsIm[projBase + k]!
      }
      for (let k = 1; k < BLOCK_SIZE; k += 1) {
        this.fftRe[FFT_SIZE - k] = this.fftRe[k]!
        this.fftIm[FFT_SIZE - k] = -this.fftIm[k]!
      }
      fft(this.fftRe, this.fftIm, true)
      for (let n = BLOCK_SIZE; n < FFT_SIZE; n += 1) {
        this.fftRe[n] = 0
        this.fftIm[n] = 0
      }
      for (let n = 0; n < BLOCK_SIZE; n += 1) {
        this.fftIm[n] = 0
      }
      fft(this.fftRe, this.fftIm, false)
      for (let k = 0; k < HALF_BINS; k += 1) {
        channel.wsRe[projBase + k] = this.fftRe[k]!
        channel.wsIm[projBase + k] = k === 0 || k === BLOCK_SIZE ? 0 : this.fftIm[k]!
      }
    }

    // Dual-path decision & divergence protection
    if (maxRefEnergy > 1e-7) {
      channel.smoothD = 0.85 * channel.smoothD + 0.15 * energyD
      channel.smoothEs = 0.85 * channel.smoothEs + 0.15 * energyEs
      channel.smoothEm = useMainFilter
        ? 0.85 * channel.smoothEm + 0.15 * energyEm
        : channel.smoothD

      if (channel.smoothEs < 0.95 * channel.smoothEm && channel.smoothEs < 0.95 * channel.smoothD) {
        channel.wmRe.set(channel.wsRe)
        channel.wmIm.set(channel.wsIm)
        channel.emTime.set(channel.esTime)
        energyEm = energyEs
        channel.mainActive = true
        channel.smoothEm = channel.smoothEs
      } else if (channel.mainActive && channel.smoothEs > 1.05 * channel.smoothEm) {
        channel.wsRe.set(channel.wmRe)
        channel.wsIm.set(channel.wmIm)
        channel.smoothEs = channel.smoothEm
      }

      if (channel.mainActive && channel.smoothEm > 1.08 * channel.smoothD) {
        channel.wmRe.fill(0)
        channel.wmIm.fill(0)
        channel.mainActive = false
        channel.smoothEm = channel.smoothD
      }
    }

    // Per-block output selection with click-free crossfade on transitions
    const outputMain = channel.mainActive && energyEm <= 1.15 * energyD
    const target = outputMain ? channel.emTime : d
    if (outputMain !== channel.prevUsedMain) {
      const other = outputMain ? d : channel.emTime
      for (let n = 0; n < CROSSFADE_SAMPLES; n += 1) {
        const alpha = n / CROSSFADE_SAMPLES
        channel.outBuf[n] = other[n]! * (1 - alpha) + target[n]! * alpha
      }
      for (let n = CROSSFADE_SAMPLES; n < BLOCK_SIZE; n += 1) {
        channel.outBuf[n] = target[n]!
      }
      channel.prevUsedMain = outputMain
    } else {
      channel.outBuf.set(target)
    }
  }
}
