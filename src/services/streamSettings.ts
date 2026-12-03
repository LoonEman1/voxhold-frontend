import type { StreamCodec, StreamMode } from '../domain/types'

export const STREAM_RESOLUTIONS = [
  { id: '720p', label: '1280 × 720', width: 1280, height: 720 },
  { id: '1080p', label: '1920 × 1080', width: 1920, height: 1080 },
  { id: '1440p', label: '2560 × 1440', width: 2560, height: 1440 },
  { id: '2160p', label: '3840 × 2160 (4K)', width: 3840, height: 2160 },
] as const
// 24 matches films, 90/120 high-refresh monitors; the browser never captures
// faster than the screen actually updates.
export const STREAM_FRAME_RATES = [15, 24, 30, 45, 60, 90, 120] as const
export const MIN_STREAM_VIDEO_BITRATE_KBPS = 500
export const MAX_STREAM_VIDEO_BITRATE_KBPS = 16000
export const STREAM_VIDEO_BITRATE_STEP_KBPS = 100
export const STREAM_AUDIO_BITRATES = [64, 96, 128, 192, 256, 320] as const
export const MAX_STREAM_VOLUME = 200

export type StreamResolution = typeof STREAM_RESOLUTIONS[number]['id']
export type StreamFrameRate = typeof STREAM_FRAME_RATES[number]
/** Video bitrate in Kbit/s; the UI edits Mbit/s with one decimal place. */
export type StreamVideoBitrate = number
export type StreamAudioBitrate = typeof STREAM_AUDIO_BITRATES[number]
export type StreamCodecPreference = 'auto' | StreamCodec
export type StreamDynamicRangePreference = 'auto' | 'sdr' | 'hdr'
/**
 * detail: text and interfaces keep full resolution, frame rate drops first.
 * motion: games and video keep smooth motion, resolution adapts instead.
 */
export type StreamContent = 'detail' | 'motion'
/**
 * auto: disables restrictOwnAudio when virtual audio mixers (FxSound, VoiceMeeter)
 *   are detected so Windows does not capture all render endpoints and double game audio.
 * restrict: always requests restrictOwnAudio: true (Chromium excludes Voxhold playback).
 * endpoint: requests restrictOwnAudio: false (single-endpoint loopback for virtual mixers).
 */
export type StreamAudioIsolation = 'auto' | 'restrict' | 'endpoint'

export interface StreamPreferences {
  mode: StreamMode
  codec: StreamCodecPreference
  dynamicRange: StreamDynamicRangePreference
  content: StreamContent
  resolution: StreamResolution
  frameRate: StreamFrameRate
  videoBitrateKbps: StreamVideoBitrate
  includeAudio: boolean
  audioIsolation: StreamAudioIsolation
  audioBitrateKbps: StreamAudioBitrate
  publishVolume: number
  playbackMuted: boolean
  playbackVolume: number
}

export const DEFAULT_STREAM_PREFERENCES: StreamPreferences = {
  mode: 'server',
  codec: 'auto',
  dynamicRange: 'auto',
  content: 'detail',
  resolution: '1080p',
  frameRate: 30,
  videoBitrateKbps: 6000,
  includeAudio: true,
  audioIsolation: 'auto',
  audioBitrateKbps: 128,
  publishVolume: 100,
  playbackMuted: false,
  playbackVolume: 100,
}

/**
 * One-click combinations for typical content. Resolution stays as chosen:
 * it depends on the publisher's screen, not on what is being shown.
 */
export const STREAM_PRESETS = [
  { id: 'desktop', label: 'Рабочий стол', hint: 'чёткий текст, 30 FPS', values: { content: 'detail', frameRate: 30, videoBitrateKbps: 6000 } },
  { id: 'games', label: 'Игры', hint: 'плавно, 60 FPS', values: { content: 'motion', frameRate: 60, videoBitrateKbps: 12000 } },
  { id: 'movies', label: 'Фильмы', hint: 'тёмные сцены без квадратов', values: { content: 'motion', frameRate: 30, videoBitrateKbps: 8000 } },
] as const satisfies ReadonlyArray<{ id: string; label: string; hint: string; values: Partial<StreamPreferences> }>

export type StreamPresetId = typeof STREAM_PRESETS[number]['id']

export function applyStreamPreset(preferences: StreamPreferences, id: StreamPresetId): StreamPreferences {
  const preset = STREAM_PRESETS.find((item) => item.id === id)
  return preset ? { ...preferences, ...preset.values } : preferences
}

export function matchingStreamPreset(preferences: StreamPreferences): StreamPresetId | null {
  const preset = STREAM_PRESETS.find((item) => (
    item.values.content === preferences.content
    && item.values.frameRate === preferences.frameRate
    && item.values.videoBitrateKbps === preferences.videoBitrateKbps
  ))
  return preset?.id ?? null
}

const STORAGE_KEY = 'voxhold.stream.preferences.v1'

export function normalizeStreamPreferences(value: unknown): StreamPreferences {
  const source = value && typeof value === 'object' ? value as Partial<StreamPreferences> : {}
  return {
    mode: source.mode === 'p2p' ? 'p2p' : 'server',
    codec: source.codec === 'vp8' || source.codec === 'vp9' || source.codec === 'h264' || source.codec === 'av1'
      ? source.codec
      : 'auto',
    dynamicRange: source.dynamicRange === 'sdr' || source.dynamicRange === 'hdr'
      ? source.dynamicRange
      : 'auto',
    content: source.content === 'motion' ? 'motion' : 'detail',
    resolution: STREAM_RESOLUTIONS.some((item) => item.id === source.resolution)
      ? source.resolution as StreamResolution
      : DEFAULT_STREAM_PREFERENCES.resolution,
    frameRate: STREAM_FRAME_RATES.includes(source.frameRate as StreamFrameRate)
      ? source.frameRate as StreamFrameRate
      : DEFAULT_STREAM_PREFERENCES.frameRate,
    videoBitrateKbps: normalizeStreamVideoBitrate(source.videoBitrateKbps),
    includeAudio: source.includeAudio !== false,
    audioIsolation: source.audioIsolation === 'restrict' || source.audioIsolation === 'endpoint'
      ? source.audioIsolation
      : DEFAULT_STREAM_PREFERENCES.audioIsolation,
    audioBitrateKbps: STREAM_AUDIO_BITRATES.includes(source.audioBitrateKbps as StreamAudioBitrate)
      ? source.audioBitrateKbps as StreamAudioBitrate
      : DEFAULT_STREAM_PREFERENCES.audioBitrateKbps,
    publishVolume: typeof source.publishVolume === 'number' && Number.isFinite(source.publishVolume)
      ? Math.max(0, Math.min(MAX_STREAM_VOLUME, Math.round(source.publishVolume))) : 100,
    playbackMuted: source.playbackMuted === true,
    playbackVolume: typeof source.playbackVolume === 'number' && Number.isFinite(source.playbackVolume)
      ? Math.max(0, Math.min(MAX_STREAM_VOLUME, Math.round(source.playbackVolume)))
      : DEFAULT_STREAM_PREFERENCES.playbackVolume,
  }
}

export function normalizeStreamVideoBitrate(value: unknown): StreamVideoBitrate {
  if (typeof value !== 'number' || !Number.isFinite(value)) return DEFAULT_STREAM_PREFERENCES.videoBitrateKbps
  return Math.max(MIN_STREAM_VIDEO_BITRATE_KBPS, Math.min(MAX_STREAM_VIDEO_BITRATE_KBPS, Math.round(value / STREAM_VIDEO_BITRATE_STEP_KBPS) * STREAM_VIDEO_BITRATE_STEP_KBPS))
}

export function loadStreamPreferences(): StreamPreferences {
  try {
    const raw = localStorage.getItem(STORAGE_KEY)
    return normalizeStreamPreferences(raw ? JSON.parse(raw) : null)
  } catch {
    return { ...DEFAULT_STREAM_PREFERENCES }
  }
}

export function saveStreamPreferences(value: StreamPreferences) {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(normalizeStreamPreferences(value)))
  } catch {
    // Screen sharing still works when persistent browser storage is blocked.
  }
}

export function selectedStreamResolution(value: StreamPreferences) {
  return STREAM_RESOLUTIONS.find((item) => item.id === value.resolution)
    ?? STREAM_RESOLUTIONS[1]
}
