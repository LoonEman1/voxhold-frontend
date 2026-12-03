import { memo } from 'react'
import { useLiveDuration } from '../hooks/useLiveDuration'

interface LiveDurationProps {
  startedAtMs?: number
  prefix?: string
  suffix?: string
}

/** Isolates 1-second duration ticks so parent video player trees do not re-render. */
export const LiveDuration = memo(function LiveDuration({ startedAtMs, prefix = '', suffix = '' }: LiveDurationProps) {
  const duration = useLiveDuration(startedAtMs)
  if (!duration) return null
  return <>{prefix}{duration}{suffix}</>
})
