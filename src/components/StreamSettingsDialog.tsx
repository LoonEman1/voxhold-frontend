import { useEffect, useId, useRef, useState } from 'react'
import {
  applyStreamPreset,
  matchingStreamPreset,
  STREAM_AUDIO_BITRATES,
  STREAM_FRAME_RATES,
  STREAM_PRESETS,
  STREAM_RESOLUTIONS,
  MIN_STREAM_VIDEO_BITRATE_KBPS,
  MAX_STREAM_VIDEO_BITRATE_KBPS,
  STREAM_VIDEO_BITRATE_STEP_KBPS,
  normalizeStreamVideoBitrate,
  type StreamPreferences,
} from '../services/streamSettings'
import { detectHDRCapabilities, type HDRCapabilities } from '../services/hdrCapabilities'
import { selectedStreamCodec, supportedStreamCodecs } from '../services/stream'
import { detectedVirtualAudioMixer, refreshVirtualAudioMixerDetection } from '../services/screenCapture'
import { Icon } from './Icon'
import { Modal } from './Modal'

interface StreamSettingsDialogProps {
  open: boolean
  busy: boolean
  preferences: StreamPreferences
  onChange: (value: StreamPreferences) => void
  onClose: () => void
  onStart: () => void
  live?: boolean
  liveHasAudio?: boolean
  onApply?: (value: StreamPreferences) => Promise<void>
  onCheckEcho?: (signal: AbortSignal) => Promise<string>
  error?: string
  replacingViewer?: boolean
}

function StreamEchoCheck({ disabled, check }: { disabled: boolean; check: (signal: AbortSignal) => Promise<string> }) {
  const [running, setRunning] = useState(false)
  const [result, setResult] = useState('')
  const active = useRef<AbortController | null>(null)
  useEffect(() => () => active.current?.abort(), [])
  const run = async () => {
    if (active.current) return
    const controller = new AbortController()
    active.current = controller
    setRunning(true)
    setResult('')
    try {
      const message = await check(controller.signal)
      if (!controller.signal.aborted) setResult(message)
    } catch (error) {
      if (!controller.signal.aborted) setResult(error instanceof Error ? error.message : 'Не удалось проверить эхо')
    } finally {
      active.current = null
      if (!controller.signal.aborted) setRunning(false)
    }
  }
  return <div>
    <button type="button" className="button button--ghost" disabled={disabled || running} onClick={() => void run()}>Проверить эхо</button>
    <p role="status" className="stream-warning">{running ? 'Воспроизводим тестовый сигнал…' : result || 'Прозвучит короткий сигнал. При эхо его могут услышать зрители.'}</p>
  </div>
}

function VideoBitrateField({ value, disabled, onChange }: { value: number; disabled: boolean; onChange: (value: number) => void }) {
  const [draft, setDraft] = useState(String(value / 1000))
  const input = useRef<HTMLInputElement>(null), hint = useId()
  useEffect(() => { if (document.activeElement !== input.current) setDraft(String(value / 1000)) }, [value])
  const commit = () => {
    const parsed = input.current?.valueAsNumber
    const next = typeof parsed === 'number' && Number.isFinite(parsed) ? normalizeStreamVideoBitrate(parsed * 1000) : value
    setDraft(String(next / 1000)); onChange(next)
  }
  return <label className="stream-bitrate-field"><span>Видео</span><div className="stream-bitrate-input">
    <input ref={input} type="number" inputMode="decimal" min={MIN_STREAM_VIDEO_BITRATE_KBPS / 1000} max={MAX_STREAM_VIDEO_BITRATE_KBPS / 1000} step={STREAM_VIDEO_BITRATE_STEP_KBPS / 1000} value={draft} disabled={disabled} aria-label="Битрейт видео, Мбит/с" aria-describedby={hint} onBlur={commit} onKeyDown={(event) => { if (event.key === 'Enter') { event.preventDefault(); commit() } }} onChange={(event) => {
      const raw = event.target.value, parsed = event.target.valueAsNumber
      if (!Number.isFinite(parsed) || parsed * 1000 < MIN_STREAM_VIDEO_BITRATE_KBPS) { setDraft(raw); return }
      const next = normalizeStreamVideoBitrate(parsed * 1000)
      setDraft(Math.abs(next / 1000 - parsed) > 1e-9 ? String(next / 1000) : raw)
      onChange(next)
    }}/><span aria-hidden="true">Мбит/с</span></div><small id={hint}>0,5–16 Мбит/с · шаг 0,1</small></label>
}

export function StreamSettingsDialog(props: StreamSettingsDialogProps) {
  if (!props.open) return null
  return props.live ? <LiveStreamSettingsDialog {...props}/> : <StreamSettingsFields {...props}/>
}

function LiveStreamSettingsDialog(props: StreamSettingsDialogProps) {
  const [draft, setDraft] = useState(props.preferences), [applying, setApplying] = useState(false), [error, setError] = useState('')
  const pending = useRef(false), active = useRef(true)
  useEffect(() => { active.current = true; return () => { active.current = false } }, [])
  const apply = async () => {
    if (pending.current || !props.onApply) return
    pending.current = true; setApplying(true); setError('')
    try { await props.onApply(draft); if (active.current) props.onClose() }
    catch (failure) { if (active.current) setError(failure instanceof Error ? failure.message : 'Не удалось применить настройки') }
    finally { pending.current = false; if (active.current) setApplying(false) }
  }
  return <StreamSettingsFields {...props} preferences={draft} onChange={setDraft} busy={props.busy || applying} error={error} onStart={() => void apply()}/>
}

function StreamSettingsFields({ open, busy, preferences, onChange, onClose, onStart, live = false, liveHasAudio, error, replacingViewer = false, onCheckEcho }: StreamSettingsDialogProps) {
  const [hdrCapabilities, setHDRCapabilities] = useState<HDRCapabilities | null>(null)
  const [virtualMixer, setVirtualMixer] = useState<string | null>(() => detectedVirtualAudioMixer())
  useEffect(() => {
    if (!open || live) return
    let active = true
    void detectHDRCapabilities().then((value) => { if (active) setHDRCapabilities(value) })
    void refreshVirtualAudioMixerDetection().then((mixer) => { if (active) setVirtualMixer(mixer) })
    return () => { active = false }
  }, [open, live])
  const supportedCodecs = supportedStreamCodecs()
  let automaticCodec = ''
  try {
    automaticCodec = selectedStreamCodec({ ...preferences, codec: 'auto' }).toUpperCase()
  } catch {
    // The start button below will remain unavailable when no codec exists.
  }
  const patch = <K extends keyof StreamPreferences>(key: K, value: StreamPreferences[K]) => {
    onChange({ ...preferences, [key]: value })
  }
  const activePreset = matchingStreamPreset(preferences)
  const heavy = preferences.frameRate >= 90 || preferences.resolution === '2160p'

  return <Modal open={open} title={live ? 'Настройки трансляции' : 'Поделиться экраном'} eyebrow={live ? 'В ЭФИРЕ' : 'ТРАНСЛЯЦИЯ ЭКРАНА'} size="medium" onClose={busy ? () => undefined : onClose}>
    {replacingViewer && <p>После выбора экрана ваш просмотр завершится и начнётся своя трансляция. Другие трансляции в канале продолжатся.</p>}
    {live && <p className="stream-settings-live-note"><Icon name="monitor" size={18}/><span>Качество изменится для текущих зрителей без остановки трансляции. Источник, кодек, диапазон и захват звука выбираются перед запуском.</span></p>}
    <div className="stream-presets" role="group" aria-label="Быстрые настройки">
      {STREAM_PRESETS.map((preset) => <button key={preset.id} type="button" disabled={busy} className={activePreset === preset.id ? 'is-active' : ''} aria-pressed={activePreset === preset.id} onClick={() => onChange(applyStreamPreset(preferences, preset.id))}>
        <b>{preset.label}</b><small>{preset.hint}</small>
      </button>)}
      <span className={`stream-presets__custom ${activePreset ? '' : 'is-active'}`} title="Любое поле ниже можно настроить вручную"><b>Своё</b><small>настройки ниже</small></span>
    </div>
    <div className="stream-settings-grid">
      <label><span>Передача</span><select disabled={live || busy} value={preferences.mode} onChange={(event) => patch('mode', event.target.value as StreamPreferences['mode'])}><option value="server">Через сервер (стабильнее)</option><option value="p2p">Напрямую P2P</option></select></label>
      <label><span>Видеокодек</span><select disabled={live || busy} value={preferences.codec} onChange={(event) => patch('codec', event.target.value as StreamPreferences['codec'])}><option value="auto">Автоматически{automaticCodec ? ` (${automaticCodec})` : ''}</option><option value="vp9" disabled={!supportedCodecs.includes('vp9')}>VP9{!supportedCodecs.includes('vp9') ? ' — недоступен' : ''}</option><option value="h264" disabled={!supportedCodecs.includes('h264')}>H.264{!supportedCodecs.includes('h264') ? ' — недоступен' : ''}</option><option value="av1" disabled={!supportedCodecs.includes('av1')}>AV1{!supportedCodecs.includes('av1') ? ' — недоступен' : ''}</option><option value="vp8" disabled={!supportedCodecs.includes('vp8')}>VP8{!supportedCodecs.includes('vp8') ? ' — недоступен' : ''}</option></select></label>
      <label><span>Диапазон</span><select disabled={live || busy} value={preferences.dynamicRange} onChange={(event) => patch('dynamicRange', event.target.value as StreamPreferences['dynamicRange'])}><option value="auto">Автоматически (сейчас SDR)</option><option value="sdr">Только SDR</option><option value="hdr" disabled={preferences.mode === 'p2p' || !hdrCapabilities?.canPublishHDR}>HDR (экспериментально){hdrCapabilities && !hdrCapabilities.canPublishHDR ? ' — недоступен' : ''}</option></select></label>
      <label><span>Содержимое</span><select disabled={busy} value={preferences.content} onChange={(event) => patch('content', event.target.value as StreamPreferences['content'])}><option value="detail">Текст и интерфейс (чёткость)</option><option value="motion">Игры и видео (плавность)</option></select></label>
      <label><span>Разрешение</span><select disabled={busy} value={preferences.resolution} onChange={(event) => patch('resolution', event.target.value as StreamPreferences['resolution'])}>{STREAM_RESOLUTIONS.map((item) => <option value={item.id} key={item.id}>{item.label}</option>)}</select></label>
      <label><span>Кадры</span><select disabled={busy} value={preferences.frameRate} onChange={(event) => patch('frameRate', Number(event.target.value) as StreamPreferences['frameRate'])}>{STREAM_FRAME_RATES.map((fps) => <option value={fps} key={fps}>{fps} FPS</option>)}</select></label>
      <VideoBitrateField value={preferences.videoBitrateKbps} disabled={busy} onChange={(value) => patch('videoBitrateKbps', value)}/>
      <label><span>Звук трансляции</span><select value={preferences.audioBitrateKbps} disabled={busy || !preferences.includeAudio || live && liveHasAudio === false} onChange={(event) => patch('audioBitrateKbps', Number(event.target.value) as StreamPreferences['audioBitrateKbps'])}>{STREAM_AUDIO_BITRATES.map((rate) => <option value={rate} key={rate}>{rate} Кбит/с</option>)}</select></label>
      <label><span>Захват звука</span><select disabled={live || busy || !preferences.includeAudio} value={preferences.audioIsolation} onChange={(event) => patch('audioIsolation', event.target.value as StreamPreferences['audioIsolation'])}><option value="auto">{virtualMixer ? 'Авто (защита от дублирования)' : 'Авто'}</option><option value="restrict">Исключать голос Voxhold</option><option value="endpoint">Совместимость с микшерами (FxSound, VoiceMeeter)</option></select></label>
      <label className="stream-audio-toggle"><input type="checkbox" disabled={live || busy} checked={preferences.includeAudio} onChange={(event) => patch('includeAudio', event.target.checked)}/><span>Передавать звук источника</span></label>
    </div>
    {!live && preferences.includeAudio && (virtualMixer || preferences.audioIsolation === 'endpoint') && (
      <p className="stream-warning">
        {virtualMixer
          ? `Обнаружен виртуальный микшер (${virtualMixer}): включены защита от дублирования звука и автоматическое подавление эха голосов. Для полного аппаратного разделения также можно выбрать физические наушники в настройках голоса или транслировать окно игры.`
          : 'Режим совместимости с микшерами (FxSound, VoiceMeeter) предотвращает двоение звука и включает автоматическое подавление эха голосов. Для полного аппаратного разделения также можно выбрать физические наушники в настройках голоса или транслировать окно игры.'}
      </p>
    )}
    {live && liveHasAudio !== false && onCheckEcho && <StreamEchoCheck disabled={busy} check={onCheckEcho}/>}
    {heavy && <p className="stream-warning">4K и 90+ FPS сильно нагружают процессор и исходящий канал: если картинка начнёт дёргаться, снизьте разрешение или частоту кадров.</p>}
    {hdrCapabilities && !hdrCapabilities.canPublishHDR && <p className="stream-warning">HDR отключён: {hdrCapabilities.reason}</p>}
    {preferences.mode === 'p2p' && <p className="stream-warning">P2P раскрывает IP участникам и расходует ваш исходящий трафик отдельно на каждого зрителя. Максимум — 8 зрителей.</p>}
    {error && <p className="form-error" role="alert">{error}</p>}
    <div className="stream-dialog-actions">
      <button className="button button--ghost" type="button" disabled={busy} onClick={onClose}>Отмена</button>
      <button className="button button--primary" type="button" disabled={busy || !live && (!automaticCodec || (preferences.codec !== 'auto' && !supportedCodecs.includes(preferences.codec)))} onClick={onStart}><Icon name="monitor"/>{live ? busy ? 'Применяем…' : 'Применить' : busy ? 'Выберите экран…' : 'Начать трансляцию'}</button>
    </div>
  </Modal>
}
