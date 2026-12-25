import { getLanguage, t, tIfKnown } from './i18n.ts'
import { librarian } from './account'
import { useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import {
  AudioLines,
  BadgeCheck,
  ClipboardList,
  Check,
  Clock3,
  Download,
  FileMusic,
  HardDrive,
  ListMusic,
  ListPlus,
  ListStart,
  LoaderCircle,
  Mic2,
  UsersRound,
} from 'lucide-react'
import type { Repair } from './Feedback'
import type { Retry, Song } from './types'
import { isAudioRetry } from './provider'
import { ProgressTrack } from './progress'
import './preparation.css'

// Translate only at display time. Server stages also drive queue ordering,
// progress animation and retries, and may include a percentage suffix.
export function stageLabel(stage: string) {
  const [name, ...detail] = stage.split(' · ')
  return [tIfKnown(name), ...detail].join(' · ')
}

function minutesAndSeconds(total: number) {
  const minutes = Math.floor(total / 60)
  const seconds = total % 60
  if (!minutes) return t('{seconds}s', { seconds })
  if (!seconds) return t('{minutes}m', { minutes })
  return t('{minutes}m {seconds}s', { minutes, seconds })
}

// Active requests are polled already. Only the server starts another attempt,
// including when the local clock is ahead or the worker is still occupied.
function retryTime({ retryAt }: Retry) {
  const seconds = Math.ceil((retryAt - Date.now()) / 1000)
  if (seconds <= 0) return t('Auto-retry due')
  const min = Math.floor(seconds / 60)
  const time =
    min >= 60
      ? t('{hours}h {minutes}m', { hours: Math.floor(min / 60), minutes: min % 60 })
      : minutesAndSeconds(seconds)
  return t('Auto-retry in {time}', { time })
}

function waitingForAudio(s: Song) {
  return s.stage === 'Retrieving audio' && !s.hasSource && !s.hasDecoded
}

function retryStep(retry: Retry, download = false) {
  if (isAudioRetry(retry.provider) || download) return t('Download')
  return t(retry.provider === 'astra' ? 'Lyric review' : 'Timed lyrics')
}

export function RetryStatus({ retry, download }: { retry: Retry; download?: boolean }) {
  const step = retryStep(retry, download)
  const provider =
    retry.provider === 'astra' ? 'GPT-6.3 Astra' : retry.provider === 'lrclib' ? 'LRCLIB' : null
  return (
    <div className="prepHeader prepRetry">
      <strong>
        {provider
          ? t('{step} paused · {provider} rate limit', { step, provider })
          : t('{step} paused · Rate limit reached', { step })}
      </strong>
      <span
        title={t('Attempt {attempt} · {date}', {
          attempt: retry.attempt,
          date: new Date(retry.retryAt).toLocaleString(getLanguage()),
        })}
      >
        <Clock3 size={15} />
        {retryTime(retry)}
      </span>
    </div>
  )
}

export function estimate(s: Song) {
  if (s.retry) return retryStep(s.retry, waitingForAudio(s)) + ' · ' + retryTime(s.retry)
  if (s.stage === 'Waiting for disk space') return t('Resumes with 5 GiB free')
  if (s.stage === 'Waiting for repairs') return t('After repairs')
  if (s.etaSeconds == null) return t('Estimating…')
  if (s.etaSeconds < 6) return t('Almost ready')
  const seconds = Math.ceil(s.etaSeconds / 5) * 5
  return t('About {time} left', { time: minutesAndSeconds(seconds) })
}
export function queueStatus(s: Song) {
  if (s.status === 'failed') return t('Needs attention')
  if (s.status === 'processing') return (s.retry ? '' : (s.progress ?? 0) + '% · ') + estimate(s)
  return s.instrumental ? [s.artist, t('Instrumental')].filter(Boolean).join(' · ') : s.artist
}

// Each visible percentage has its own clock. Mounting a running job picks up
// its real progress. A new stage on a visible card starts at zero, while the
// total carries over its last displayed value.
function useMeter(
  value: number | undefined,
  phase: string | undefined,
  finished: boolean,
  eta?: number,
  ceiling = 100,
  step = false,
  rate?: number,
) {
  const meter = useRef<{ phase: string; track: ProgressTrack } | null>(null)
  const mounted = useRef(false)
  const baseline = useRef(0)
  const [shown, setShown] = useState(value == null ? undefined : Math.min(value, 99))
  useLayoutEffect(() => {
    const now = performance.now() / 1000
    const prev = meter.current
    const first = !mounted.current
    mounted.current = true
    if (finished) {
      // Already completed steps have no animation when opening the page.
      if (!prev && step) {
        setShown(undefined)
        return
      }
      // A very fast job can go from queued to ready in a single poll.
      if (!prev) {
        const track = new ProgressTrack()
        track.report(baseline.current, now)
        meter.current = { phase: '', track }
      }
      meter.current!.track.finish(now)
    } else if (phase == null || value == null) {
      meter.current = null
      baseline.current = Math.min(value ?? 0, 99)
      setShown(value == null ? undefined : baseline.current)
      return
    } else {
      const changed = prev?.phase !== phase
      if (changed) meter.current = { phase, track: new ProgressTrack() }
      const start = changed && !first ? (prev?.track.read(now) ?? baseline.current) : undefined
      meter.current!.track.report(value, now, eta, ceiling, step ? 7 : 3, start, rate)
    }
    const { track } = meter.current!
    let frame = 0
    let timer: number | undefined
    let last: number | undefined
    function tick() {
      const t = performance.now() / 1000
      const n = track.read(t)
      const displayed =
        n === 100 ? 100 : Math.min(99, step ? Math.round(n) : Math.round(n * 100) / 100)
      // Only the bar needs fractional updates. A step is text only.
      if (last !== displayed) {
        last = displayed
        setShown(displayed)
      }
      if (track.moving(t)) frame = requestAnimationFrame(tick)
      else if (finished && step) {
        timer = window.setTimeout(() => {
          meter.current = null
          setShown(undefined)
        }, 350)
      }
    }
    tick()
    return () => {
      cancelAnimationFrame(frame)
      clearTimeout(timer)
    }
  }, [value, phase, finished, eta, ceiling, step, rate])
  return shown
}

export function ProgressLine({
  label,
  progress,
  smooth,
  description,
}: {
  label: string
  progress?: number
  smooth?: boolean
  description?: string
}) {
  return (
    <div className="prepLine" data-smooth={smooth}>
      <div
        role="progressbar"
        aria-label={label}
        aria-valuenow={progress == null ? undefined : Math.round(progress)}
        aria-valuetext={description}
        aria-valuemin={0}
        aria-valuemax={100}
      >
        {progress != null && <div style={{ width: progress + '%' }} />}
      </div>
      {progress != null && <strong>{Math.round(progress)}%</strong>}
    </div>
  )
}

// Keep animation state local to the bar. The request card, buttons and all
// the other stages only need to render when fresh server data arrives.
function MeterLine({
  label,
  value,
  phase,
  finished,
  eta,
  ceiling,
  rate,
  download,
}: {
  label: string
  value?: number
  phase?: string
  finished: boolean
  eta?: number
  ceiling?: number
  rate?: number
  download?: string
}) {
  const progress = useMeter(value, phase, finished, eta, ceiling, false, rate)
  return (
    <ProgressLine
      label={label}
      progress={progress}
      smooth={phase != null || finished}
      description={
        download && progress != null
          ? t('{percent}% overall, download {download}', {
              percent: Math.round(progress),
              download: tIfKnown(download),
            })
          : undefined
      }
    />
  )
}

type Step = { label: string; Icon: typeof Mic2; state: string }
function StepIndicator({ label, Icon, state, eta }: Step & { eta?: number }) {
  const done = state === 'Done' || state === 'Ready' || state === 'Instrumental'
  const value = state.endsWith('%') ? parseInt(state) : undefined
  const shown = useMeter(value, label, done, done ? undefined : eta, 100, true)
  const title = tIfKnown(label)
  const text = shown == null ? tIfKnown(state) : Math.round(shown) + '%'
  const active = !done && state !== 'Waiting' && state !== 'Unavailable'
  return (
    <li
      title={title + ' · ' + text}
      aria-label={title + ' · ' + text}
      data-value={shown != null || undefined}
      data-activity={
        ['Transcribing', 'Analyzing parts', 'Matching'].includes(state) || undefined
      }
      className={done ? 'done' : state === 'Paused' ? 'paused' : active ? 'working' : ''}
    >
      <div className="prepIcon" aria-hidden="true">
        {done ? <Check size={14} /> : <Icon size={14} />}
      </div>
      <div className="prepLabel">
        <b>{title}</b>
        <small>{text}</small>
      </div>
    </li>
  )
}
function Steps({ stages, eta }: { stages: Step[]; eta?: number }) {
  return (
    <ol className="prepSteps">
      {stages.map((step) => (
        <StepIndicator
          key={step.label}
          {...step}
          eta={step.state.endsWith('%') ? eta : undefined}
        />
      ))}
    </ol>
  )
}

const repairSteps = [
  ['prepare', 'Prepare', ClipboardList],
  ['parts', 'Vocal parts', UsersRound],
  ['lyrics', 'Lyrics', ListMusic],
  ['audio', 'Vocal mix', AudioLines],
  ['verify', 'Verify', BadgeCheck],
] as const

export function RepairPreparation({ song, job }: { song: Song; job: Repair }) {
  const paused = job.retry && (job.repairStep ?? 'lyrics')
  const wants = (...reasons: string[]) => reasons.some((r) => job.reasons.includes(r))
  const visible = repairSteps.filter(
    ([key]) =>
      key === 'prepare' ||
      key === 'verify' ||
      key === paused ||
      key === job.repairStep ||
      (key === 'parts' && wants('wrong_part')) ||
      (key === 'lyrics' &&
        wants('early', 'late', 'drift', 'wrong_words', 'wrong_language', 'missing_lyrics', 'other')) ||
      (key === 'audio' && wants('lead_bleed', 'backing', 'artifacts')),
  )
  const queued = job.status === 'queued'
  const active = job.status === 'processing' && !job.retry
  const finished =
    job.status === 'applied' || job.status === 'unchanged' || job.status === 'review'
  const percent = job.stepProgress
  const current = queued ? -1 : visible.findIndex(([key]) => key === job.repairStep)
  const stages = visible.map(([step, label, Icon], i) => ({
    label,
    Icon,
    state: finished
      ? 'Done'
      : step === paused
        ? 'Paused'
        : i < current
          ? 'Done'
          : i > current
            ? 'Waiting'
            : step !== 'prepare' && step !== 'verify' && percent != null
              ? percent + '%'
              : 'In progress',
  }))
  return (
    <section className="prep" aria-label={t('Repairing {title}', { title: song.title })}>
      {job.retry ? (
        <RetryStatus retry={job.retry} />
      ) : (
        <div className="prepHeader">
          <strong>{job.stage ? stageLabel(job.stage) : t(queued ? 'Queued' : 'Checking the song')}</strong>
        </div>
      )}
      <MeterLine
        label={t('Repair progress for {title}', { title: song.title })}
        value={job.progress ?? (queued ? 0 : undefined)}
        phase={active ? (job.repairStep ?? '') : undefined}
        finished={finished}
      />
      {(finished || queued || current !== -1) && (
        <Steps stages={stages} eta={job.stageEtaSeconds} />
      )}
    </section>
  )
}

export function Preparation({
  song: s,
  position,
  until,
  addToQueue,
  openQueue,
  prioritize,
  prioritizing,
  cancel,
}: {
  song: Song
  position: number
  until?: number
  addToQueue: () => void
  openQueue: () => void
  prioritize: () => void
  prioritizing: string
  cancel: ReactNode
}) {
  const finished = s.status === 'ready'
  const pausedDownload = !!s.retry && (isAudioRetry(s.retry.provider) || waitingForAudio(s))
  const afterRepairs = s.stage === 'Waiting for repairs'
  const p = afterRepairs || s.retry ? 'Queued' : s.stage
  const queued = p === 'Queued' || p === 'Waiting for disk space'
  const downloading = p === 'Retrieving audio'
  const reading = p === 'Reading audio'
  const ahead = (s.processingPosition ?? 1) - 1
  const heading = finished
    ? 'Ready to sing'
    : p === 'Queued' && ahead > 0
      ? 'Waiting'
      : p.split(' · ')[0]
  const saving = finished || p === 'Saving stems' || p === 'Finding lead parts and doubles'
  const mix = finished
    ? 'done'
    : (s.mixStage ??
      (p === 'Finding lead parts and doubles' ? 'parts' : saving ? 'saving' : null))
  const transcribing = p.startsWith('Transcribing')
  const backing = p.startsWith('Isolating')
  const voices = p.startsWith('Separating')
  const active =
    !s.retry && (voices || backing || downloading || reading || saving || transcribing)
  const rawStep = downloading ? s.downloadProgress : p.match(/(\d+)%/)?.[1]
  // An import running ahead of the processing queue has a cumulative ETA,
  // which includes other tracks. Only its own transfer rate is meaningful.
  const transferEta = s.stageEtaSeconds ?? (ahead === 0 ? s.etaSeconds : undefined)
  const eta = downloading || reading ? transferEta : s.etaSeconds
  const pct = rawStep == null ? undefined : Math.min(99, Number(rawStep)) + '%'
  const download = pct ?? 'Fetching'
  const lyrics =
    s.retry && !pausedDownload
      ? 'Paused'
      : s.hasLyrics
        ? 'Ready'
        : s.lyricsStage === 'unavailable' || saving
          ? 'Unavailable'
          : transcribing
            ? 'Transcribing'
            : s.lyricsStage === 'matching'
              ? 'Matching'
              : 'Waiting'
  const stages = [
    {
      label: s.externalId || pausedDownload ? 'Download' : 'Import',
      Icon: s.externalId ? Download : FileMusic,
      state: pausedDownload
        ? 'Paused'
        : downloading
          ? download
          : queued && !s.hasSource && !s.hasDecoded
            ? 'Waiting'
            : 'Done',
    },
    {
      label: 'Decode',
      Icon: AudioLines,
      state: reading
        ? 'Reading'
        : (queued || downloading) && !s.hasDecoded
          ? 'Waiting'
          : 'Done',
    },
    {
      label: 'Lead vocals',
      Icon: Mic2,
      state:
        backing || transcribing || saving ? 'Done' : voices ? pct || 'Separating' : 'Waiting',
    },
    {
      label: 'Harmonies',
      Icon: UsersRound,
      state: saving || transcribing ? 'Done' : backing ? pct || 'Separating' : 'Waiting',
    },
    {
      label: 'Save mix',
      Icon: HardDrive,
      state: mix
        ? { parts: 'Analyzing parts', saving: 'Saving', done: 'Done' }[mix]
        : 'Waiting',
    },
  ]
  // Matching starts alongside separation. Only transcription needs both vocal stems.
  const afterVocals =
    transcribing ||
    s.lyricsDraft ||
    ((voices || backing) && !s.hasLyrics && s.lyricsStage === 'pending')
  stages.splice(afterVocals ? 4 : 2, 0, {
    label: 'Timed lyrics',
    Icon: ListMusic,
    state: s.instrumental ? 'Instrumental' : lyrics,
  })
  const risk =
    until != null &&
    (afterRepairs ||
      p === 'Waiting for disk space' ||
      (s.etaSeconds != null && until < s.etaSeconds))
  return (
    <section className="prep" aria-label={t('Processing {title}', { title: s.title })}>
      {s.retry ? (
        <RetryStatus retry={s.retry} download={pausedDownload} />
      ) : (
        <div className="prepHeader">
          <strong>
            {tIfKnown(heading)}
            {ahead > 0 && (queued || downloading || reading) && ' · ' + t('{ahead} ahead', { ahead })}
          </strong>
          {!finished && (
            <span>
              <Clock3 size={15} />
              {estimate(s)}
            </span>
          )}
        </div>
      )}
      <MeterLine
        label={t('Preparing {title}', { title: s.title })}
        value={s.progress ?? 0}
        phase={active ? heading : undefined}
        finished={finished}
        eta={active && !finished ? eta : undefined}
        ceiling={downloading ? 5 : reading ? 7 : 100}
        rate={s.progressRate}
        download={downloading ? download : undefined}
      />
      <Steps stages={stages} eta={s.stageEtaSeconds ?? eta} />
      <div className="prepFoot">
        {position === 0 ? (
          <button onClick={addToQueue} aria-label={t('Add to queue {title}', { title: s.title })}>
            <ListPlus size={15} />
            {t('Add to queue')}
          </button>
        ) : (
          <button onClick={openQueue}>
            <ListMusic size={15} />
            {t('No. {position} in play queue', { position })}
          </button>
        )}
        {!finished && !s.retry && librarian() && s.canPrioritize && (
          <button
            type="button"
            title={t('Process next')}
            aria-label={t('Process next · {title}', { title: s.title })}
            disabled={!!prioritizing}
            aria-busy={prioritizing === s.id}
            onClick={prioritize}
          >
            {prioritizing === s.id ? (
              <LoaderCircle size={15} className="spin" />
            ) : (
              <ListStart size={15} />
            )}
            {t('Process next')}
          </button>
        )}
        {cancel}
        {!finished && position > 0 && !s.retry && until != null && s.etaSeconds != null && (
          <span
            className={risk ? 'risk' : ''}
            title={risk ? t('May finish after its turn') : t('On track for its turn')}
          >
            {risk ? t('May be late') : t('On track')}
          </span>
        )}
      </div>
    </section>
  )
}
