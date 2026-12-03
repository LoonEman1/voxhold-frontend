import { useSpeakingUsers } from './MediaActivity'
import { useMemo, type MouseEvent as ReactMouseEvent, type ReactNode } from 'react'
import type { ActiveStream, Channel, ServerMember, ServerRole, VoiceParticipant } from '../domain/types'
import type { StreamPreferences } from '../services/streamSettings'
import type { StreamQualityStats } from '../services/stream'
import { roleMeta } from '../lib/roles'
import { Avatar } from './Avatar'
import { Icon } from './Icon'
import { CameraTile } from './CameraTile'
import { E2EE_CAMERA_NOTICE, E2EE_RECORDING_NOTICE, E2EE_STREAM_NOTICE, E2EE_VOICE_NOTICE } from '../services/e2ee/notices'
import type { StreamPanel as LoadedStreamPanel } from './StreamPanel'
import { lazy, Suspense, type ComponentProps } from 'react'
const LazyStreamPanel = lazy(() => import('./StreamPanel').then((module) => ({ default: module.StreamPanel })))
function StreamPanel(props: ComponentProps<typeof LoadedStreamPanel>) { return props.stream || props.media || props.error ? <Suspense fallback={null}><LazyStreamPanel {...props}/></Suspense> : null }

export type VoiceConnectionStatus = 'idle' | 'requesting' | 'signaling' | 'connected'

interface VoicePanelProps {
  cameras?: Record<string, MediaStream>
  onPlaybackRecovery?: () => void
  controls?: ReactNode
  chat?: ReactNode
  recordingLabel?: string
  /** End-to-end encryption state of this channel (FEAT-13). */
  encryption?: { active: boolean; changedKeyNames: string[] }
  channel: Channel
  activeChannel: Pick<Channel, 'id' | 'name'> | null
  participants: VoiceParticipant[]
  members: ServerMember[]
  currentUserId: number
  speakingUserIds?: number[]
  connectionStatus: VoiceConnectionStatus
  realtimeOnline: boolean
  selfMute: boolean
  selfDeaf: boolean
  error: string
  /** Automatic reconnection after a short signalling loss is in progress. */
  recovering?: boolean
  /** Microphone reacquire failed; receiving others still works. */
  micUnavailable?: boolean
  onRetryMic?: () => void
  /** Browser blocked audible playback; an explicit user action can fix it. */
  playbackBlocked?: boolean
  onEnablePlayback?: () => void
  onJoin: () => Promise<void>
  onLeave: () => void
  onToggleMute: () => void
  onToggleDeaf: () => void
  onOpenProfile: (userId: number, role: ServerRole) => void
  onParticipantContextMenu?: (event: ReactMouseEvent, participant: VoiceParticipant, member: ServerMember | undefined) => void
  stream: ActiveStream | null
  streamList?: ActiveStream[]
  streamRole?: 'publisher' | 'viewer' | null
  multipleStreams?: boolean
  streamStatus: 'idle' | 'requesting' | 'signaling' | 'connected'
  streamError: string
  streamMedia: MediaStream | null
  streamPreferences: StreamPreferences
  outputDeviceId?: string
  streamQuality?: StreamQualityStats | null
  onStreamPreferencesChange: (value: StreamPreferences) => void
  onOpenStreamSettings: () => void
  onWatchStream: (publisherId?: string) => void
  onLeaveStream: () => void
  onExpandStream: () => void
  onFullscreenStream?: () => void
  /** Publisher only: the outgoing stream audio is muted for viewers. */
  streamAudioMuted?: boolean
  onToggleStreamAudio?: () => void
}

const statusLabel: Record<VoiceConnectionStatus, string> = {
  idle: 'Не подключён',
  requesting: 'Запрашиваем микрофон',
  signaling: 'Устанавливаем защищённое соединение',
  connected: 'Голосовая связь установлена',
}

export function VoicePanel({ cameras = {}, onPlaybackRecovery, channel, activeChannel, participants, members, currentUserId, speakingUserIds, connectionStatus, realtimeOnline, selfMute, selfDeaf, error, recovering = false, micUnavailable = false, onRetryMic, playbackBlocked = false, onEnablePlayback, onJoin, onLeave, onToggleMute, onToggleDeaf, onOpenProfile, onParticipantContextMenu, stream, streamList, streamRole, multipleStreams = false, streamStatus, streamError, streamMedia, streamPreferences, outputDeviceId, streamQuality, onStreamPreferencesChange, onOpenStreamSettings, onWatchStream, onLeaveStream, onExpandStream, onFullscreenStream, streamAudioMuted = false, onToggleStreamAudio, controls, chat, recordingLabel, encryption }: VoicePanelProps) {
  const encrypted = !!channel.e2ee_required
  const activeHere = activeChannel?.id === channel.id
  const availableStreams = streamList ?? (stream ? [stream] : [])
  const connecting = activeHere && (connectionStatus === 'requesting' || connectionStatus === 'signaling')
  const speakers = useSpeakingUsers(speakingUserIds)
  const speakingUsers = useMemo(() => new Set(speakers), [speakers])
  const statusText = recovering
    ? 'Восстанавливаем соединение…'
    : micUnavailable
      ? 'Микрофон недоступен'
      : statusLabel[connectionStatus]

  return (
    <section className="voice-stage-layout" data-voice-state={connectionStatus} data-voice-channel-id={channel.id}><div className="chat-panel voice-room voice-room--active">
      <header className="voice-stage-status"><span><i className={connectionStatus === 'connected' ? 'connection-dot connection-dot--online' : 'connection-dot'}/>{activeHere ? statusText : channel.name}</span>{encrypted && <span className="voice-e2ee-badge" title={E2EE_VOICE_NOTICE}><Icon name="lock" size={13}/>Сквозное шифрование</span>}{recordingLabel && <span className="recording-label" title={encrypted ? E2EE_RECORDING_NOTICE : undefined}><i className="record-dot is-active"/>Записывает {recordingLabel}{encrypted && <small> · {E2EE_RECORDING_NOTICE.toLowerCase()}</small>}</span>}</header>
      {activeHere && encryption?.active && <p className="voice-e2ee-note"><Icon name="lock" size={13}/>{E2EE_VOICE_NOTICE}</p>}
      {activeHere && encryption?.changedKeyNames.map((name) => <div key={name} className="voice-e2ee-warning" role="alert">Ключ устройства {name} изменился. Сверьте код безопасности в профиле участника</div>)}
      {encrypted && (stream || streamMedia) && <p className="voice-e2ee-note voice-e2ee-note--muted">{E2EE_STREAM_NOTICE}</p>}
      {encrypted && activeHere && Object.keys(cameras).length > 0 && <p className="voice-e2ee-note voice-e2ee-note--muted">{E2EE_CAMERA_NOTICE}</p>}{error && <div className="voice-error" role="alert">{error}</div>}
      {micUnavailable && onRetryMic && <button className="button button--ghost" onClick={onRetryMic}>Повторить подключение микрофона</button>}
      {playbackBlocked && onEnablePlayback && <button className="button button--primary" onClick={onEnablePlayback}>Включить звук</button>}
      <div className="voice-stage-content">

      {availableStreams.length > 0 && <div className="voice-streams-heading"><span><Icon name="monitor" size={16}/>Трансляции <b>{availableStreams.length}</b></span>{activeHere && connectionStatus === 'connected' && streamRole !== 'publisher' && streamStatus !== 'requesting' && multipleStreams && availableStreams.length < 8 && <button type="button" className="button button--secondary button--small" onClick={onOpenStreamSettings}><Icon name="add" size={15}/>Показать свой экран</button>}</div>}
      <section className={`voice-participants ${!participants.length && !availableStreams.length && !streamMedia && !streamError ? 'is-empty' : ''}`}>
        {participants.length || availableStreams.length || streamMedia || streamError ? <div className="voice-participant-grid">{availableStreams.map((item) => {
          const selected = item.publisher_connection_id === stream?.publisher_connection_id
          return <StreamPanel key={item.publisher_connection_id} tile onPlaybackRecovery={onPlaybackRecovery} stream={item} currentUserId={currentUserId} publisherName={members.find((member) => member.user_id === item.publisher_user_id)?.username} voiceActive={activeHere && connectionStatus === 'connected' && streamRole !== 'publisher'} watchBlockedReason={streamRole === 'publisher' && item.publisher_user_id !== currentUserId ? 'Завершите свой показ, чтобы смотреть другую трансляцию' : undefined} status={selected ? streamStatus : 'idle'} error={selected ? streamError : ''} media={selected ? streamMedia : null} preferences={streamPreferences} outputDeviceId={outputDeviceId} quality={selected ? streamQuality : null} audioMuted={streamAudioMuted} onPreferencesChange={onStreamPreferencesChange} onOpenSettings={onOpenStreamSettings} onWatch={() => onWatchStream(item.publisher_connection_id)} onLeave={onLeaveStream} onExpand={onExpandStream} onFullscreen={onFullscreenStream} onToggleAudio={onToggleStreamAudio}/>
        })}
        {(!availableStreams.length || !stream && streamMedia) && <StreamPanel tile stream={null} currentUserId={currentUserId} voiceActive={activeHere && connectionStatus === 'connected'} status={streamStatus} error={streamError} media={streamMedia} preferences={streamPreferences} outputDeviceId={outputDeviceId} audioMuted={streamAudioMuted} onPreferencesChange={onStreamPreferencesChange} onOpenSettings={onOpenStreamSettings} onWatch={() => onWatchStream()} onLeave={onLeaveStream} onExpand={onExpandStream} onFullscreen={onFullscreenStream} onToggleAudio={onToggleStreamAudio}/>}
        {participants.map((participant) => {
          const member = members.find((item) => item.user_id === participant.user_id)
          const username = member?.username ?? `Пользователь #${participant.user_id}`
          const role = member?.role ?? 'member'
          const isMe = participant.user_id === currentUserId
          const muted = participant.self_mute || participant.server_mute
          const isSpeaking = !participant.reconnecting && !muted && speakingUsers.has(participant.user_id)
          const camera = activeHere && !participant.reconnecting && (isMe || participant.self_video) ? cameras[participant.connection_id] : undefined
          if (camera) return <CameraTile key={participant.connection_id} media={camera} name={username} isMe={isMe} speaking={isSpeaking} onContextMenu={(event) => onParticipantContextMenu?.(event, participant, member)}/>
          return <button className={`voice-participant ${isMe ? 'is-me' : ''} ${isSpeaking ? 'is-speaking' : ''}`} key={participant.connection_id} onClick={() => onOpenProfile(participant.user_id, role)} onContextMenu={(event) => onParticipantContextMenu?.(event, participant, member)}>
            <div className="voice-participant__avatar"><Avatar userId={participant.user_id} name={username}/><i className={muted ? 'is-muted' : ''}/></div>
            <span><b className={`member-name--${role}`}>{username}{isMe && <small>вы</small>}</b><em>{roleMeta[role].shortLabel}</em></span>
            {availableStreams.some((item) => item.publisher_user_id === participant.user_id) && <b className="voice-participant__live" title="Показывает экран"><Icon name="monitor" size={11}/>В эфире</b>}
            <div className="voice-participant__state">
              {participant.reconnecting && <span className="voice-participant__reconnecting" title="Восстанавливает соединение" role="img" aria-label="Восстанавливает соединение"><Icon name="wifiOff" size={14}/></span>}
              {participant.self_deaf && <span title="Звук выключен"><Icon name="headphonesOff" size={14}/></span>}
              {muted && <span title={participant.server_mute ? "Микрофон заглушён на сервере" : "Микрофон выключен"}><Icon name="micOff" size={14}/></span>}
            </div>
          </button>
        })}</div> : <div className="voice-empty"><span><Icon name="people" size={25}/></span><div><b>Здесь пока тихо</b><p>Подключитесь первым — остальные увидят вас в комнате сразу.</p></div></div>}
      </section></div>
      <footer className="voice-stage-footer">{activeHere ? controls ?? <div className="voice-controls"><button disabled={connecting} onClick={onToggleMute}>{selfMute ? 'Включить микрофон' : 'Выключить микрофон'}</button><button onClick={onToggleDeaf}>{selfDeaf ? 'Включить звук' : 'Выключить звук'}</button><button onClick={onLeave}>Отключиться</button></div> : <button className="button button--primary" disabled={!realtimeOnline} onClick={() => void onJoin()}><Icon name="volume"/>{activeChannel ? 'Перейти в канал' : 'Подключиться к каналу'}</button>}</footer>
    </div>{chat}</section>
  )
}
