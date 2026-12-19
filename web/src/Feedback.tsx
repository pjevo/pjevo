import { account, librarian } from './account'
import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import {
  AudioWaveform,
  CaptionsOff,
  ChartSpline,
  Check,
  Clock3,
  createLucideIcon,
  MessageCircleMore,
  MicVocal,
  Play,
  RotateCcw,
  Send,
  SpellCheck2,
  ThumbsDown,
  ThumbsUp,
  UsersRound,
  UsersRoundCollaboration,
} from 'lucide-react'
import { api, send, runtime } from './api'
import { ProgressLine, RetryStatus } from './Preparation'
import type { Retry, Song } from './types'
import './Feedback.css'

type Props = {
  song: Song
  getPosition?: () => number
  astra?: boolean
  onSubmitted: (receipt: string) => void
  onUpdated?: () => void
  embedded?: boolean
  onTryFix: () => void
  repair?: Repair
}
type Job = {
  id: string
  status: 'queued' | 'processing' | 'review' | 'unchanged' | 'failed' | 'applied' | 'reverted'
  stage: string
  retry?: Retry
  progress?: number
  repairStep?: 'prepare' | 'parts' | 'lyrics' | 'audio' | 'verify'
  stepProgress?: number
  stageEtaSeconds?: number
  summary: string
  reasons: string[]
  position?: number | null
  previewAudio: boolean
  previewLyrics: boolean
  previewParts?: boolean
}
type State = { good: number; bad: number; job: Job | null }
export function rateGood(songId: string) {
  return send<State>('songs/' + songId + '/feedback', { rating: 'good', reasons: [] })
}

// Give the arrow the full width of the clock so its direction reads at 16px.
function timingIcon(early: boolean) {
  return createLucideIcon({
    name: early ? 'lyrics-early' : 'lyrics-late',
    size: 24,
    node: [
      ['path', { d: 'M3.3 14a9.25 9.25 0 1 1 17.4 0', key: 'dial' }],
      ['path', { d: early ? 'M12 6v5l-3 1.5' : 'M12 6v5l3 1.5', key: 'hands' }],
      ['path', { d: early ? 'M20 18H4m4-4-4 4 4 4' : 'M4 18h16m-4-4 4 4-4 4', key: 'arrow' }],
    ],
  })
}
const reasons = [
  ['early', 'Lyrics too early', timingIcon(true)],
  ['late', 'Lyrics too late', timingIcon(false)],
  ['drift', 'Timing drifts', ChartSpline],
  ['wrong_words', 'Wrong words', SpellCheck2],
  ['missing_lyrics', 'Missing lyrics', CaptionsOff],
  ['wrong_part', 'Wrong vocal part', UsersRoundCollaboration],
  ['lead_bleed', 'Lead still audible', MicVocal],
  ['backing', 'Backing vocals', UsersRound],
  ['artifacts', 'Distortion', AudioWaveform],
  ['other', 'Other', MessageCircleMore],
] as const
export type Repair = Omit<Job, 'summary' | 'position'> & {
  songId: string
  createdAt: number
  completedAt?: number
}
export const reasonLabels: Record<string, string> = Object.fromEntries(
  reasons.map(([key, text]) => [key, text]),
)
export const repairTitles = {
  queued: 'Repair queued',
  processing: 'Working on a fix',
  review: 'Not applied',
  applied: 'Fix applied',
  reverted: 'Previous version restored',
  unchanged: 'Current version kept',
  failed: 'Repair failed',
}
// A job ID alone stays the same through processing, application and undo.
export function repairVersion(job?: Repair) {
  return job && (job.status === 'applied' || job.status === 'reverted')
    ? job.id + ':' + job.status
    : ''
}

function statusMessage(job: Job) {
  if (job.status === 'review') return 'The current recording and lyrics are unchanged.'
  if (job.status === 'reverted') return job.stage
  // Retain the useful details from repairs saved before automatic application.
  return (
    job.summary
      ?.replace(' Compare the original draft with the proposed wording and timing.', '')
      .replace(' Listen to compare.', '')
      .replace('Mix candidate', 'Updated mix') || job.stage
  )
}

function enteredTime(input: string, duration: number) {
  const match = /^(?:(\d{1,3}):([0-5]\d)|(\d{1,5}))$/.exec(input.trim())
  if (!match) return
  const seconds = match[3] ? Number(match[3]) : Number(match[1]) * 60 + Number(match[2])
  return seconds <= duration ? seconds : undefined
}

export default function Feedback(props: Props) {
  return <Form key={props.song.id} {...props} />
}
function Form({
  song,
  getPosition,
  embedded,
  astra,
  onUpdated,
  onSubmitted,
  onTryFix,
  repair,
}: Props) {
  const path = 'songs/' + song.id + '/feedback'
  const [state, setState] = useState<State>()
  const [bad, setBad] = useState(!!embedded),
    [selected, setSelected] = useState<string[]>([]),
    [note, setNote] = useState('')
  // Sample the transport only when the panel opens or the singer explicitly re-marks it.
  const [mark, setMark] = useState(() => (embedded ? getPosition?.() : undefined))
  const [manualTime, setManualTime] = useState('')
  const wrongPart = selected.includes('wrong_part')
  const time = wrongPart && !getPosition ? enteredTime(manualTime, song.duration) : mark
  const needsTime = wrongPart && time == null
  const [busy, setBusy] = useState(false),
    [message, setMessage] = useState(''),
    [error, setError] = useState('')
  const job = state?.job
  const pending = job?.status === 'processing' || job?.status === 'queued'
  const version = useRef(0)
  // A slow save must never dismiss a different panel or lose edits made meanwhile.
  const submitted = useRef<Props['onSubmitted'] | null>(null)
  useLayoutEffect(() => {
    submitted.current = onSubmitted
    return () => {
      submitted.current = null
    }
  }, [onSubmitted])
  useEffect(() => {
    let active = true
    let timer = 0
    async function load() {
      const ref = version.current
      try {
        const feedback = await api<State>(path, { cache: 'no-store' })
        if (!active || ref !== version.current) return
        setState(feedback)
        if (feedback.job && ['queued', 'processing'].includes(feedback.job.status))
          timer = window.setTimeout(load, 1600)
      } catch (e) {
        if (active) {
          setError((e as Error).message)
          timer = window.setTimeout(load, 5000)
        }
      }
    }
    if (!busy) void load()
    return () => {
      active = false
      clearTimeout(timer)
    }
  }, [path, busy, repair?.id, repair?.status])
  async function perform(task: () => Promise<void>) {
    if (busy) return
    version.current++
    setBusy(true)
    setError('')
    setMessage('')
    try {
      await task()
    } catch (e) {
      setError((e as Error).message)
    } finally {
      setBusy(false)
    }
  }
  function vote(rating: 'good' | 'bad') {
    if (rating === 'bad' && needsTime) return
    void perform(async () => {
      const updated =
        rating === 'good'
          ? await rateGood(song.id)
          : await send<State>(path, {
              rating,
              reasons: selected,
              note: note.trim(),
              position: time,
            })
      setState(updated)
      setBad(false)
      setSelected([])
      setNote('')
      setManualTime('')
      const receipt = rating === 'good' ? 'Rating saved' : 'Report sent'
      setMessage(receipt)
      submitted.current?.(receipt)
    })
  }
  function restore() {
    if (!job) return
    const jobId = job.id
    void perform(async () => {
      const next = await send<State>(path + '/revert', { jobId })
      setState(next)
      onUpdated?.()
    })
  }
  function toggle(key: string) {
    setSelected((prev) =>
      prev.includes(key)
        ? prev.filter((k) => k !== key)
        : [
            ...prev.filter(
              (k) => !((key === 'early' && k === 'late') || (key === 'late' && k === 'early')),
            ),
            key,
          ],
    )
  }
  return (
    <section className={'fb' + (embedded ? ' embedded' : '')} aria-label="Rate this song">
      {!embedded && <h3>Song feedback</h3>}
      {!embedded && (
        <div className="fb-votes">
          <button type="button" disabled={busy} onClick={() => vote('good')} aria-label="Good">
            <ThumbsUp size={16} />
            Good {state?.good ? <small>{state.good}</small> : null}
          </button>
          <button
            type="button"
            disabled={busy}
            aria-label="Bad"
            aria-pressed={bad}
            onClick={() => {
              setBad(!bad)
              setMark(getPosition?.())
              setError('')
              setMessage('')
            }}
          >
            <ThumbsDown size={16} />
            Bad {state?.bad ? <small>{state.bad}</small> : null}
          </button>
        </div>
      )}
      {bad && (
        <div className="fb-form">
          {getPosition ? (
            <button
              type="button"
              className="fb-stamp"
              onClick={() => setMark(time == null || wrongPart ? getPosition() : undefined)}
            >
              <Clock3 size={14} />
              {time == null
                ? 'Mark current time'
                : 'Reported at ' +
                  (time ? runtime(time) : '0:00') +
                  (wrongPart ? ' · Use current time' : ' · Remove')}
            </button>
          ) : (
            <strong>What needs fixing?</strong>
          )}
          <div className="fb-options">
            {reasons.map(([key, text, Icon]) => (
              <button
                key={key}
                type="button"
                aria-pressed={selected.includes(key)}
                onClick={() => toggle(key)}
              >
                <Icon size={16} aria-hidden="true" />
                {text}
              </button>
            ))}
          </div>
          {!getPosition && wrongPart && (
            <label className="fb-time">
              Time in song
              <input
                type="text"
                aria-label="Time of wrong vocal part"
                placeholder="m:ss"
                required
                value={manualTime}
                aria-invalid={!!manualTime && needsTime}
                onChange={(e) => setManualTime(e.target.value)}
              />
              <small>0:00 – {runtime(song.duration)}</small>
            </label>
          )}
          <textarea
            maxLength={1500}
            aria-label="Feedback note"
            placeholder="Add a note (optional)"
            rows={2}
            value={note}
            onChange={(e) => setNote(e.target.value)}
          />
          <p>
            {astra && selected.some((r) => r === 'wrong_words' || r === 'missing_lyrics')
              ? 'GPT-6.3 Astra can check lyric text online. Audio stays on this device. '
              : 'Keep singing while we check the song. '}
            {account()
              ? 'Earn 2 permanent credits for the first approved report of each issue.'
              : 'Fixes apply automatically. Try the song or undo the fix in Requests.'}
          </p>
          <button
            type="button"
            className="fb-main"
            disabled={busy || !selected.length || needsTime}
            onClick={() => vote('bad')}
          >
            <Send size={15} aria-hidden="true" /> Send report
          </button>
        </div>
      )}
      {message && <p role="status">{message}</p>}
      {error && <p role="alert">{error}</p>}
      {job && (!bad || embedded || pending) && (
        <div className="fb-job">
          <strong>
            {job.status === 'applied' && <Check size={16} />}
            {repairTitles[job.status]}
          </strong>
          {pending ? (
            <>
              {job.retry ? (
                <RetryStatus retry={job.retry} />
              ) : (
                <p>{job.stage || 'Checking this song in the background'}</p>
              )}
              <ProgressLine label="Repair progress" progress={job.progress} />
            </>
          ) : (
            <p>{statusMessage(job)}</p>
          )}
          {job.status === 'applied' && (
            <div className="fb-actions">
              <button type="button" className="fb-main" disabled={busy} onClick={onTryFix}>
                <Play size={15} fill="currentColor" />
                Try fixed song
              </button>
              {librarian() && (
                <button type="button" className="fb-undo" disabled={busy} onClick={restore}>
                  <RotateCcw size={14} />
                  Restore previous version
                </button>
              )}
            </div>
          )}
        </div>
      )}
    </section>
  )
}
