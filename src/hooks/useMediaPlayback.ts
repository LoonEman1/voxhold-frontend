import { useCallback, useEffect, useRef, useState } from 'react'
import { clientDiagnostics } from '../platform/clientDiagnostics'

export type MediaPlaybackState = 'idle' | 'loading' | 'playing' | 'audio_blocked' | 'stalled' | 'failed'

interface UseMediaPlaybackOptions {
  role: 'publisher' | 'viewer'
  /** Initial desired mute state; autoplay-blocked viewers fall back to muted video. */
  muted: boolean
  recovering?: boolean
  onRecoveryRequired?: () => void
  context?: Record<string, unknown>
}

/**
 * Owns the <video> element playback lifecycle for stream players: attaching
 * media, retrying play(), translating NotAllowedError into an explicit
 * audio-blocked state with a user gesture recovery path, and tracking
 * stalled/ended/error states instead of showing a silent black rectangle.
 */
export function useMediaPlayback(options: UseMediaPlaybackOptions) {
  const videoRef = useRef<HTMLVideoElement>(null)
  const [state, setState] = useState<MediaPlaybackState>('idle')
  const [muted, setMuted] = useState(options.muted)
  const [media, setMedia] = useState<MediaStream | null>(null)
  const stateRef = useRef(state)
  stateRef.current = state
  // Keep volatile fields in refs so playback effects do not re-run on every
  // render just because an inline context object changed identity.
  const contextRef = useRef(options.context)
  contextRef.current = options.context
  const recoveryRef = useRef(options.onRecoveryRequired)
  recoveryRef.current = options.onRecoveryRequired
  const interrupted = useRef(false)
  useEffect(() => { if (options.recovering) interrupted.current = true }, [options.recovering])

  const attach = useCallback((value: MediaStream | null) => {
    setMedia(value)
    setState(value ? 'loading' : 'idle')
  }, [])

  useEffect(() => {
    setMuted(options.muted)
  }, [options.muted])

  // Attach/cleanup srcObject and event listeners whenever media changes.
  useEffect(() => {
    const video = videoRef.current
    if (!video || !media) {
      if (video && !media && video.srcObject) video.srcObject = null
      return
    }
    video.srcObject = media
    const startedAt = performance.now()
    let firstFrameMs: number | null = null
    let stalledAt: number | null = null
    let stallCount = 0
    let stallMs = 0
    let frameCallback: number | null = null
    let progressAt = performance.now()
    let lastPlaybackTime = video.currentTime
    let repairAttempted = false
    let recoveryRequested = false
    let disposed = false
    let waiting = true
    const presented = () => {
      progressAt = performance.now()
      waiting = false
      interrupted.current = false
      repairAttempted = false
      recoveryRequested = false
      firstFrame()
      if (stalledAt !== null) { stallMs += performance.now() - stalledAt; stalledAt = null }
      if (stateRef.current !== 'audio_blocked') setState('playing')
      frameCallback = video.requestVideoFrameCallback(presented)
    }
    const firstFrame = () => {
      if (firstFrameMs !== null) return
      firstFrameMs = Math.round(performance.now() - startedAt)
      clientDiagnostics.record('media', 'stream_first_frame', 'info', { ...contextRef.current, role: options.role, first_frame_ms: firstFrameMs })
    }
    const loadedData = () => { if (typeof video.requestVideoFrameCallback !== 'function') { firstFrame(); waiting = false; progressAt = performance.now() } }
    if (typeof video.requestVideoFrameCallback === 'function') frameCallback = video.requestVideoFrameCallback(presented)
    const resetHiddenStall = () => { if (document.visibilityState !== 'visible') stalledAt = null }
    document.addEventListener('visibilitychange', resetHiddenStall)

    const watchedTracks = new Set<MediaStreamTrack>()
    const markPlaying = () => {
      if (stalledAt !== null) { stallMs += performance.now() - stalledAt; stalledAt = null }
      if (stateRef.current !== 'failed' && stateRef.current !== 'audio_blocked') setState('playing')
    }
    const markStalled = () => {
      waiting = true
      if (video.readyState < 3) {
        setState('stalled')
        if (firstFrameMs !== null && stalledAt === null && document.visibilityState === 'visible') { stalledAt = performance.now(); stallCount += 1 }
      }
    }
    const onTrackEnded = () => { waiting = true; setState('stalled') }
    const onTrackUnmuted = () => {
      waiting = true
      if (video.paused) void video.play().catch(() => undefined)
    }
    const markFailed = () => setState('failed')
    const syncTrackListeners = () => {
      const current = (typeof media.getVideoTracks === 'function' ? media.getVideoTracks() : []) as MediaStreamTrack[]
      const currentSet = new Set(current)
      for (const track of watchedTracks) {
        if (!currentSet.has(track)) {
          track.removeEventListener('ended', onTrackEnded)
          track.removeEventListener('mute', onTrackEnded)
          track.removeEventListener('unmute', onTrackUnmuted)
          watchedTracks.delete(track)
        }
      }
      for (const track of current) {
        if (!watchedTracks.has(track)) {
          track.addEventListener('ended', onTrackEnded)
          track.addEventListener('mute', onTrackEnded)
          track.addEventListener('unmute', onTrackUnmuted)
          watchedTracks.add(track)
        }
      }
    }
    video.addEventListener('loadedmetadata', markPlaying)
    video.addEventListener('loadeddata', loadedData)
    video.addEventListener('canplay', markPlaying)
    video.addEventListener('playing', markPlaying)
    video.addEventListener('waiting', markStalled)
    video.addEventListener('stalled', markStalled)
    video.addEventListener('error', markFailed)
    syncTrackListeners()
    const trackEvents = ['addtrack', 'removetrack', 'voxhold:tracks-changed']
    if (typeof media.addEventListener === 'function') {
      for (const name of trackEvents) media.addEventListener(name, syncTrackListeners)
    }
    const timer = options.role === 'viewer' ? window.setInterval(() => {
      if (document.visibilityState !== 'visible') { progressAt = performance.now(); return }
      if (typeof video.requestVideoFrameCallback !== 'function' && video.currentTime > lastPlaybackTime) {
        progressAt = performance.now(); waiting = false; interrupted.current = false
        repairAttempted = false; recoveryRequested = false
      }
      lastPlaybackTime = video.currentTime
      // A static screen with a healthy player is not a network failure. Arm
      // repair after a transport interruption, track mute, missing first frame,
      // stalled event or an unexpectedly paused element.
      if (!waiting && !interrupted.current && !video.paused && video.readyState >= 3) return
      const silentMs = performance.now() - progressAt
      if (silentMs < 10_000 || recoveryRequested) return
      if (!repairAttempted) {
        repairAttempted = true
        setState('stalled')
        clientDiagnostics.record('media', 'stream_player_repair', 'warn', { ...contextRef.current, paused: video.paused, ready_state: video.readyState })
        // Rebind the same live media without stopping tracks or the publisher.
        video.srcObject = null
        video.srcObject = media
        void video.play().catch(() => undefined)
      } else if (silentMs >= 20_000) {
        recoveryRequested = true
        clientDiagnostics.record('media', 'stream_player_recovery_requested', 'warn', contextRef.current)
        if (!disposed) recoveryRef.current?.()
      }
    }, 2_000) : null

    return () => {
      disposed = true
      if (timer !== null) window.clearInterval(timer)
      if (stalledAt !== null) stallMs += performance.now() - stalledAt
      clientDiagnostics.record('media', 'stream_playback_summary', 'info', { ...contextRef.current, role: options.role, duration_ms: Math.round(performance.now() - startedAt), first_frame_ms: firstFrameMs, stall_count: stallCount, stall_ms: Math.round(stallMs) })
      document.removeEventListener('visibilitychange', resetHiddenStall)
      if (frameCallback !== null) video.cancelVideoFrameCallback?.(frameCallback)
      video.removeEventListener('loadeddata', loadedData)
      video.removeEventListener('loadedmetadata', markPlaying)
      video.removeEventListener('canplay', markPlaying)
      video.removeEventListener('playing', markPlaying)
      video.removeEventListener('waiting', markStalled)
      video.removeEventListener('stalled', markStalled)
      video.removeEventListener('error', markFailed)
      if (typeof media.removeEventListener === 'function') {
        for (const name of trackEvents) media.removeEventListener(name, syncTrackListeners)
      }
      for (const track of watchedTracks) {
        track.removeEventListener('ended', onTrackEnded)
        track.removeEventListener('mute', onTrackEnded)
        track.removeEventListener('unmute', onTrackUnmuted)
      }
      watchedTracks.clear()
      if (video.srcObject === media) video.srcObject = null
    }
  }, [media, options.role])

  // Attempt playback whenever media or mute intent changes.
  useEffect(() => {
    const video = videoRef.current
    if (!video || !media) return
    let cancelled = false
    video.muted = muted
    video.play().then(() => {
      if (cancelled) return
      clientDiagnostics.record('media', 'stream_playback_started', 'info', {
        role: options.role,
        muted,
        ...contextRef.current,
      })
      if (stateRef.current !== 'failed' && stateRef.current !== 'audio_blocked') setState('playing')
    }).catch((error: unknown) => {
      if (cancelled) return
      const name = error instanceof DOMException ? error.name : typeof error
      clientDiagnostics.record('media', 'stream_playback_blocked', 'warn', {
        role: options.role,
        error_name: name,
        ...contextRef.current,
      })
      if (error instanceof DOMException && error.name === 'NotAllowedError') {
        if (!options.muted && options.role === 'viewer') {
          // Show the picture immediately without sound and surface the
          // explicit "enable audio" action.
          video.muted = true
          stateRef.current = 'audio_blocked'
          setMuted(true)
          setState('audio_blocked')
          void video.play().catch(() => undefined)
        } else {
          stateRef.current = 'audio_blocked'
          setState('audio_blocked')
        }
        return
      }
      if (error instanceof DOMException && error.name === 'AbortError') return
      stateRef.current = 'failed'
      setState('failed')
    })
    return () => { cancelled = true }
  }, [media, muted, options.role, options.muted])

  /** Must be called directly from a user click handler to satisfy autoplay policy. */
  const enableAudio = useCallback(() => {
    const video = videoRef.current
    stateRef.current = 'loading'
    setMuted(false)
    if (!video) return
    video.muted = false
    video.play().then(() => setState('playing')).catch((error: unknown) => {
      clientDiagnostics.record('media', 'stream_unmute_blocked', 'warn', {
        role: options.role,
        error_name: error instanceof Error ? error.name : typeof error,
      })
      stateRef.current = 'audio_blocked'
      setState('audio_blocked')
    })
  }, [options.role])

  const resume = useCallback(() => {
    const video = videoRef.current
    if (!video) return
    void video.play().catch(() => undefined)
  }, [])

  return { videoRef, state, muted, attach, enableAudio, resume }
}
