import type { StreamCodec, StreamRendition } from '../domain/types'
import type { HDRCaptureProbe } from './hdrCapabilities'
import { clientDiagnostics } from '../platform/clientDiagnostics'
import { startFrameClock } from './frameClock'
import { isSDRFrame } from './videoColor'

export interface StreamPublishPipeline {
  stream: MediaStream
  renditions: StreamRendition[]
  close: () => void
  configureCapture?: (constraints: MediaTrackConstraints) => Promise<void>
}

// Kept as an alias for callers compiled against the experimental HDR API.
export type HDRPublishPipeline = StreamPublishPipeline

type VideoWithFrameCallbacks = HTMLVideoElement & {
  requestVideoFrameCallback?: (callback: () => void) => number
  cancelVideoFrameCallback?: (handle: number) => void
}

type CanvasWithCapture = HTMLCanvasElement & {
  captureStream?: (frameRate?: number) => MediaStream
}

interface TrackProcessorLike {
  readable: ReadableStream<VideoFrame>
}

interface TrackGeneratorLike {
  writable: WritableStream<VideoFrame>
  track?: MediaStreamTrack
}

type TrackProcessorConstructor = new (options: { track: MediaStreamTrack; maxBufferSize?: number }) => TrackProcessorLike
type TrackGeneratorConstructor = new (options?: { kind: 'video' }) => TrackGeneratorLike
type Canvas2DTarget = HTMLCanvasElement | OffscreenCanvas

function frameTransformConstructors() {
  const scope = globalThis as typeof globalThis & {
    MediaStreamTrackProcessor?: TrackProcessorConstructor
    VideoTrackGenerator?: TrackGeneratorConstructor
    MediaStreamTrackGenerator?: TrackGeneratorConstructor
  }
  return {
    Processor: scope.MediaStreamTrackProcessor,
    Generator: scope.VideoTrackGenerator ?? scope.MediaStreamTrackGenerator,
  }
}

function sdrProfile(codec: StreamCodec) {
  if (codec === 'vp9') return '0'
  if (codec === 'h264') return 'baseline'
  if (codec === 'av1') return 'main'
  return ''
}

export function buildSDRStreamRenditions(codec: StreamCodec): StreamRendition[] {
  return [{
    id: 'sdr',
    codec,
    profile: sdrProfile(codec),
    dynamic_range: 'sdr',
    bit_depth: 8,
    color_primaries: 'bt709',
    transfer: 'bt709',
    matrix: 'bt709',
  }]
}

export function buildHDRStreamRenditions(
  sdrCodec: StreamCodec,
  probe: HDRCaptureProbe,
): StreamRendition[] {
  if (!probe.supported || !probe.codecProfile) {
    throw new Error(probe.reason || 'HDR capture probe did not pass')
  }
  return [
    ...buildSDRStreamRenditions(sdrCodec),
    {
      id: 'hdr',
      codec: probe.codecProfile.codec,
      profile: probe.codecProfile.profile,
      dynamic_range: probe.sourceRange === 'hlg' ? 'hlg' : 'hdr10',
      bit_depth: 10,
      color_primaries: 'bt2020',
      transfer: probe.sourceRange === 'hlg' ? 'hlg' : 'pq',
      matrix: 'bt2020-ncl',
    },
  ]
}

function waitForRenderableVideo(video: HTMLVideoElement, timeoutMs = 5_000) {
  if (video.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA) return Promise.resolve()
  return new Promise<void>((resolve, reject) => {
    const cleanup = () => {
      window.clearTimeout(timeout)
      video.removeEventListener('loadeddata', ready)
      video.removeEventListener('error', failed)
    }
    const ready = () => {
      cleanup()
      resolve()
    }
    const failed = () => {
      cleanup()
      reject(new Error('Браузер не смог декодировать захваченный экран для SDR-преобразования'))
    }
    const timeout = window.setTimeout(() => {
      cleanup()
      reject(new Error('Истёк таймаут подготовки SDR-преобразования экрана'))
    }, timeoutMs)
    video.addEventListener('loadeddata', ready, { once: true })
    video.addEventListener('error', failed, { once: true })
  })
}

function createSRGBContext(canvas: Canvas2DTarget) {
  const target = canvas as unknown as {
    getContext: (
      contextId: '2d',
      options?: CanvasRenderingContext2DSettings,
    ) => CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D | null
  }
  try {
    const context = target.getContext('2d', {
      alpha: false,
      colorSpace: 'srgb',
      desynchronized: true,
    } as CanvasRenderingContext2DSettings)
    if (context) return context
  } catch {
    // Older engines reject newer context attributes. Their default 2D canvas
    // is still 8-bit sRGB, which is the compatibility path we need here.
  }
  return target.getContext('2d', { alpha: false })
}

function createFrameCanvas(width: number, height: number): Canvas2DTarget | null {
  if (typeof OffscreenCanvas !== 'undefined') return new OffscreenCanvas(width, height)
  if (typeof document === 'undefined') return null
  const canvas = document.createElement('canvas')
  canvas.width = width
  canvas.height = height
  return canvas
}

/**
 * Screen capture delivers frames only when the picture changes, and an
 * encoder can answer a key frame request only with a new input frame. On a
 * static screen late joiners therefore stayed black and the viewer decode
 * watchdog escalated to reconnects. The pipelines re-emit the last picture
 * at this interval while the source is idle.
 */
const IDLE_REFRESH_MS = 500

export interface SDRPipelineOptions {
  /**
   * Skip the worker transform, e.g. when repairing a stalled one. The
   * frame-driven transform stays preferred over the canvas compatibility path,
   * which depends on page visibility.
   */
  avoidWorker?: boolean
  idleRefreshMs?: number
}

function contentHintOf(source: MediaStreamTrack) {
  return source.contentHint === 'motion' ? 'motion' : 'detail'
}

async function createWorkerSDRPipeline(capture: MediaStream, codec: StreamCodec, onFailure: ((error: Error) => void) | undefined, idleRefreshMs: number): Promise<StreamPublishPipeline | null> {
  const { Processor, Generator } = frameTransformConstructors()
  if (!Processor || !Generator || typeof Worker === 'undefined' || typeof OffscreenCanvas === 'undefined' || typeof VideoFrame === 'undefined') return null
  const source = capture.getVideoTracks()[0]!
  const processorTrack = source.clone()
  let output: MediaStreamTrack | undefined
  let worker: Worker | undefined
  let closed = false
  const close = () => { if (closed) return; closed = true; worker?.terminate(); processorTrack.stop(); output?.stop() }
  try {
    const processor = new Processor({ track: processorTrack, maxBufferSize: 1 })
    const generator = new Generator({ kind: 'video' })
    output = generator.track ?? generator as unknown as MediaStreamTrack
    output.contentHint = contentHintOf(source)
    worker = new Worker(new URL('./sdrTransform.worker.ts', import.meta.url), { type: 'module' })
    await new Promise<void>((resolve, reject) => {
      const timeout = window.setTimeout(() => reject(new Error('SDR worker startup timed out')), 1_500)
      worker!.onerror = () => { window.clearTimeout(timeout); reject(new Error('SDR worker could not start')) }
      worker!.onmessage = ({ data }) => {
        window.clearTimeout(timeout)
        if (data.type === 'ready') resolve()
        else reject(new Error(data.reason || 'SDR worker could not start'))
      }
      try {
        worker!.postMessage({ readable: processor.readable, writable: generator.writable, idleRefreshMs }, [processor.readable, generator.writable] as unknown as Transferable[])
      } catch (error) { window.clearTimeout(timeout); reject(error) }
    })
    worker.onmessage = ({ data }) => { if (!closed && data.type === 'error') onFailure?.(new Error(data.reason || 'SDR worker stopped')) }
    worker.onerror = () => { if (!closed) onFailure?.(new Error('SDR worker stopped')) }
    clientDiagnostics.record('media', 'stream_processing_path', 'info', { path: 'worker_conversion' })
    return { stream: new MediaStream([output, ...capture.getAudioTracks()]), renditions: buildSDRStreamRenditions(codec), close, configureCapture: (constraints) => processorTrack.applyConstraints(constraints) }
  } catch {
    close()
    return null
  }
}

function createFrameDrivenSDRPipeline(
  capture: MediaStream,
  codec: StreamCodec,
  onFailure: ((error: Error) => void) | undefined,
  idleRefreshMs: number,
): StreamPublishPipeline | null {
  const { Processor, Generator } = frameTransformConstructors()
  if (!Processor || !Generator || typeof VideoFrame === 'undefined') return null
  const source = capture.getVideoTracks()[0]
  if (!source) throw new Error('Источник экрана не предоставил видеодорожку')
  const settings = source.getSettings()
  const width = Math.max(1, settings.width ?? 1920)
  const height = Math.max(1, settings.height ?? 1080)
  const canvas = createFrameCanvas(width, height)
  if (!canvas) return null
  const context = createSRGBContext(canvas)
  if (!context) return null

  const processorTrack = source.clone()
  const processor = new Processor({ track: processorTrack, maxBufferSize: 1 })
  const generator = new Generator({ kind: 'video' })
  const sdrTrack = generator.track ?? generator as unknown as MediaStreamTrack
  sdrTrack.contentHint = contentHintOf(source)
  const reader = processor.readable.getReader()
  const writer = generator.writable.getWriter()
  let closed = false
  let failureReported = false
  let hasPicture = false
  // Output timestamps (µs) must stay strictly increasing across captured and
  // repeated frames; repeated frames advance by the elapsed wall time.
  let lastTimestamp = Number.NEGATIVE_INFINITY
  let lastEmittedAt = 0
  let writing = false
  let lastPicture: VideoFrame | null = null

  const reportFailure = (value: unknown) => {
    if (closed || failureReported) return
    failureReported = true
    onFailure?.(value instanceof Error ? value : new Error('SDR frame pipeline stopped'))
  }

  // VideoFrame snapshots the canvas synchronously and the writer queues
  // writes in call order, so captured and repeated frames never reorder.
  const emit = async (timestamp: number, duration?: number) => {
    if (writing) return
    writing = true
    let output: VideoFrame | null = null
    try {
      output = new VideoFrame(lastPicture ?? canvas, { timestamp, duration, alpha: 'discard' })
      lastTimestamp = timestamp
      lastEmittedAt = performance.now()
      await writer.write(output)
    } finally {
      output?.close()
      writing = false
    }
  }

  const pump = async () => {
    while (!closed) {
      const sample = await reader.read()
      if (sample.done || !sample.value) break
      const input = sample.value
      try {
        if (writing) continue
        lastPicture?.close()
        lastPicture = null
        if (isSDRFrame(input)) {
          lastPicture = new VideoFrame(input)
        } else {
          // Follow resolution changes (resized window, switched surface)
          // instead of stretching every frame into the initial size.
          const frameWidth = input.displayWidth || canvas.width
          const frameHeight = input.displayHeight || canvas.height
          if (frameWidth !== canvas.width || frameHeight !== canvas.height) {
            canvas.width = frameWidth
            canvas.height = frameHeight
          }
          context.drawImage(input, 0, 0, canvas.width, canvas.height)
        }
        hasPicture = true
        await emit(Math.max(input.timestamp, lastTimestamp + 1), input.duration ?? undefined)
      } finally {
        input.close()
      }
    }
    if (!closed) await writer.close()
  }
  void pump().catch(reportFailure)

  const refresh = window.setInterval(() => {
    if (closed || !hasPicture || writing || performance.now() - lastEmittedAt < idleRefreshMs) return
    const elapsedMicros = Math.max(1, Math.round((performance.now() - lastEmittedAt) * 1000))
    emit(lastTimestamp + elapsedMicros).catch(reportFailure)
  }, Math.max(16, Math.round(idleRefreshMs / 2)))

  return {
    stream: new MediaStream([sdrTrack, ...capture.getAudioTracks()]),
    renditions: buildSDRStreamRenditions(codec),
    configureCapture: (constraints) => processorTrack.applyConstraints(constraints),
    close: () => {
      if (closed) return
      closed = true
      window.clearInterval(refresh)
      lastPicture?.close()
      lastPicture = null
      void reader.cancel().catch(() => undefined)
      void writer.abort(new Error('SDR pipeline closed')).catch(() => undefined)
      processorTrack.stop()
      sdrTrack.stop()
    },
  }
}

/**
 * Produces an actual SDR video track instead of merely labelling the captured
 * HDR pixels as BT.709. Rendering into the default 8-bit sRGB canvas invokes
 * the browser's color-managed HDR/WCG -> SDR conversion before WebRTC encodes
 * the canvas track.
 */
export async function createSDRPublishPipeline(
  capture: MediaStream,
  codec: StreamCodec,
  onFailure?: (error: Error) => void,
  options: SDRPipelineOptions = {},
): Promise<StreamPublishPipeline> {
  const idleRefreshMs = options.idleRefreshMs ?? IDLE_REFRESH_MS
  const sourceTrack = capture.getVideoTracks()[0]
  if (!sourceTrack) throw new Error('Источник экрана не предоставил видеодорожку')
  const workerPipeline = options.avoidWorker ? null : await createWorkerSDRPipeline(capture, codec, onFailure, idleRefreshMs)
  if (workerPipeline) return workerPipeline
  // A frame-driven transform is independent of page visibility. Unlike
  // requestVideoFrameCallback/requestAnimationFrame, it continues to receive
  // the active getDisplayMedia track while the publisher opens another tab.
  const frameDriven = createFrameDrivenSDRPipeline(capture, codec, onFailure, idleRefreshMs)
  if (frameDriven) {
    clientDiagnostics.record('media', 'stream_processing_path', 'info', { path: 'compatibility_frame_transform' })
    return frameDriven
  }

  if (typeof document === 'undefined') throw new Error('SDR-преобразование доступно только в браузере')
  const source = capture.getVideoTracks()[0]
  if (!source) throw new Error('Источник экрана не предоставил видеодорожку')

  const playbackTrack = source.clone()
  const video = document.createElement('video') as VideoWithFrameCallbacks
  const canvas = document.createElement('canvas') as CanvasWithCapture
  const settings = source.getSettings()
  canvas.width = Math.max(1, settings.width ?? 1920)
  canvas.height = Math.max(1, settings.height ?? 1080)
  const context = createSRGBContext(canvas)
  if (!context || typeof canvas.captureStream !== 'function') {
    playbackTrack.stop()
    throw new Error('Браузер не поддерживает безопасное HDR → SDR преобразование экрана')
  }

  video.muted = true
  video.autoplay = true
  video.playsInline = true
  video.srcObject = new MediaStream([playbackTrack])

  try {
    // Start the readiness timeout concurrently: a few engines leave play()
    // pending forever when a capture track dies during initialization.
    await Promise.all([video.play(), waitForRenderableVideo(video)])
    context.drawImage(video, 0, 0, canvas.width, canvas.height)
  } catch (error) {
    video.pause()
    video.srcObject = null
    playbackTrack.stop()
    throw error
  }

  const frameRate = Math.max(1, Math.min(120, settings.frameRate ?? 30))
  // Leave headroom for live FPS increases; the sender caps the actual rate.
  const canvasStream = canvas.captureStream(120)
  const sdrTrack = canvasStream.getVideoTracks()[0]
  if (!sdrTrack) {
    video.pause()
    video.srcObject = null
    playbackTrack.stop()
    canvasStream.getTracks().forEach((track) => track.stop())
    throw new Error('Браузер не создал SDR-видеодорожку')
  }
  sdrTrack.contentHint = contentHintOf(source)

  let closed = false
  let frameCallback: number | null = null
  let interval: number | null = null
  let failureReported = false
  let lastDrawAt = performance.now()
  const reportFailure = (value: unknown) => {
    if (closed || failureReported) return
    failureReported = true
    onFailure?.(value instanceof Error ? value : new Error('SDR-преобразование экрана остановлено'))
  }
  const draw = () => {
    if (closed) return
    try {
      if (video.videoWidth > 0 && video.videoHeight > 0 &&
        (video.videoWidth !== canvas.width || video.videoHeight !== canvas.height)) {
        canvas.width = video.videoWidth
        canvas.height = video.videoHeight
      }
      context.drawImage(video, 0, 0, canvas.width, canvas.height)
      lastDrawAt = performance.now()
    } catch (error) {
      reportFailure(error)
    }
  }
  let frameIntervalMs = Math.max(8, Math.round(1000 / frameRate))
  let framePending = false
  const scheduleFrame = () => {
    if (closed || framePending || typeof video.requestVideoFrameCallback !== 'function') return
    framePending = true
    frameCallback = video.requestVideoFrameCallback(() => {
      framePending = false
      draw()
      scheduleFrame()
    })
  }
  if (typeof video.requestVideoFrameCallback === 'function') {
    scheduleFrame()
    // Video frame callbacks stop on a static screen; any redraw makes the
    // canvas track emit a frame again.
    interval = window.setInterval(() => {
      if (performance.now() - lastDrawAt >= idleRefreshMs) draw()
    }, Math.max(16, Math.round(idleRefreshMs / 2)))
  } else {
    interval = window.setInterval(draw, frameIntervalMs)
  }
  // A hidden page gets no video frame callbacks and ~1 Hz window timers, so
  // viewers saw the frame rate collapse when the publisher switched tabs.
  // While hidden, a worker clock keeps drawing at the capture rate.
  let stopHiddenClock: (() => void) | null = null
  const followVisibility = () => {
    if (closed) return
    if (document.visibilityState === 'hidden') {
      stopHiddenClock ??= startFrameClock(frameIntervalMs, draw)
      return
    }
    stopHiddenClock?.()
    stopHiddenClock = null
    scheduleFrame()
  }
  followVisibility()
  document.addEventListener('visibilitychange', followVisibility)
  const videoError = () => reportFailure(new Error('Браузер потерял кадры SDR-преобразования'))
  video.addEventListener('error', videoError)

  const stream = new MediaStream([sdrTrack, ...capture.getAudioTracks()])
  clientDiagnostics.record('media', 'stream_processing_path', 'info', { path: 'compatibility_canvas' })
  return {
    stream,
    renditions: buildSDRStreamRenditions(codec),
    configureCapture: async (constraints) => {
      await playbackTrack.applyConstraints(constraints)
      if (closed) throw new Error('Трансляция уже завершена')
      const rate = typeof constraints.frameRate === 'object' ? constraints.frameRate.max : constraints.frameRate
      frameIntervalMs = Math.max(8, Math.round(1000 / (rate || 30)))
      if (typeof video.requestVideoFrameCallback !== 'function') {
        if (interval !== null) window.clearInterval(interval)
        interval = window.setInterval(draw, frameIntervalMs)
      }
      stopHiddenClock?.(); stopHiddenClock = null; followVisibility()
    },
    close: () => {
      if (closed) return
      closed = true
      video.removeEventListener('error', videoError)
      document.removeEventListener('visibilitychange', followVisibility)
      stopHiddenClock?.()
      stopHiddenClock = null
      if (frameCallback !== null && typeof video.cancelVideoFrameCallback === 'function') {
        video.cancelVideoFrameCallback(frameCallback)
      }
      if (interval !== null) window.clearInterval(interval)
      video.pause()
      video.srcObject = null
      playbackTrack.stop()
      canvasStream.getTracks().forEach((track) => track.stop())
    },
  }
}

export async function createHDRPublishPipeline(
  capture: MediaStream,
  sdrCodec: StreamCodec,
  probe: HDRCaptureProbe,
  onFailure?: (error: Error) => void,
): Promise<StreamPublishPipeline> {
  const source = capture.getVideoTracks()[0]
  if (!source) throw new Error('HDR source has no video track')
  const renditions = buildHDRStreamRenditions(sdrCodec, probe)

  // The previous WebGPU path requested Rec.2020 conversion and then treated
  // the converted samples as untouched PQ/HLG, applying the transfer twice.
  const sdrPipeline = await createSDRPublishPipeline(capture, sdrCodec, onFailure)
  const sdrTrack = sdrPipeline.stream.getVideoTracks()[0]
  if (!sdrTrack) {
    sdrPipeline.close()
    throw new Error('HDR pipeline did not create its mandatory SDR rendition')
  }
  return {
    stream: new MediaStream([sdrTrack, source, ...capture.getAudioTracks()]),
    renditions,
    close: sdrPipeline.close,
    configureCapture: sdrPipeline.configureCapture,
  }
}
