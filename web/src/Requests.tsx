import { t, tIfKnown } from './i18n.ts'
import { useEffect, useLayoutEffect, useState, type ReactNode } from 'react'
import { CircleAlert, CircleCheck, Clock3, FolderUp, Inbox, RotateCcw } from 'lucide-react'
import { canRetrySource, type Modal } from './api'
import { urlFor, type Route } from './navigation'
import type { Repair } from './Feedback'
import { RepairPreparation, stageLabel } from './Preparation'
import { canAcquire } from './provider'
import type { Requester, Song } from './types'

export type RequestHistory = {
  songs: string[]
  repairs: Repair[]
  requesters?: Record<string, Requester[]>
}

function requestStatus({ status, stage, error }: Song, saved: boolean) {
  // Give known worker failures a short headline and one next step.
  if (status === 'failed' && error === 'Audio unavailable. Attach an authorized recording.')
    return { label: t('Audio unavailable'), detail: t('Attach an authorized recording.') }
  if (status === 'failed' && error === 'Processing failed. Retry this recording.')
    return {
      label: t('Processing failed'),
      detail: saved ? t('Retry processing with the existing audio file.') : null,
    }
  return {
    label: status === 'failed' ? t('Processing failed') : stageLabel(stage),
    detail: error && tIfKnown(error),
  }
}

export function RequestActions({
  song,
  cancel,
  open,
}: {
  song: Song
  cancel: ReactNode
  open: (modal: Modal) => void
}) {
  const failed = song.status === 'failed'
  const saved = canRetrySource(song)
  const canProcess = saved || canAcquire(song.externalId, song.catalogSource)
  const preferAttach = failed ? !saved : !canProcess
  const { label, detail } = requestStatus(song, saved)
  return (
    <div className="reqActions" role="group" aria-label={song.title}>
      <div className="reqStatus">
        <strong className={failed ? 'failed' : undefined}>
          {failed ? <CircleAlert size={16} /> : <Clock3 size={16} />}
          {label}
        </strong>
        {detail && detail !== label && <p>{detail}</p>}
      </div>
      <div className="flex">
        {cancel}
        <button
          className={'btn compact' + (preferAttach ? ' suggested' : '')}
          onClick={() => open({ type: 'import', song })}
        >
          <FolderUp /> {t('Attach audio')}
        </button>
        {canProcess && (
          <button
            className={'btn compact' + (preferAttach ? '' : ' suggested')}
            onClick={() => open({ type: 'acquire', song })}
          >
            {failed && <RotateCcw />} {failed ? t('Retry') : t('Retrieve')}
          </button>
        )}
      </div>
    </div>
  )
}

export function RequestAttribution({
  people,
  repair,
  full = false,
}: {
  people?: Requester[]
  repair?: Repair
  full?: boolean
}) {
  if (!people) return null
  function label(users: Requester[], report: boolean, expand: boolean) {
    if (!users.length) return t(report ? 'Unknown reporter' : 'Unknown requester')
    const names = users
      .map(({ name, id }) => `${name} #${expand ? id : id.slice(0, 8)}`)
      .join(', ')
    return t(report ? 'Reported by {names}' : 'Requested by {names}', { names })
  }
  function line(users: Requester[], report: boolean) {
    return (
      <small className="requestBy" title={label(users, report, true)}>
        {label(users, report, full)}
      </small>
    )
  }
  return (
    <>
      {(!repair || full || people.length > 0) && line(people, false)}
      {repair && line(repair.requesters ?? [], true)}
    </>
  )
}

type Entry = { song: Song; job?: Repair }
const retry = ({ song, job }: Entry) => job?.retry ?? song.retry

// The API returns one latest repair per song. It moves the existing recording
// between lists, so a repair never competes with a duplicate import row.
export function requestLists(songs: Song[], { songs: ids, repairs }: RequestHistory) {
  const requested = new Set(ids)
  const jobs = new Map(repairs.map((job) => [job.songId, job]))
  const active: Entry[] = []
  const completed: Entry[] = []
  for (const song of songs) {
    const job = jobs.get(song.id)
    // Ready songs are shared. A personal repair also counts as a request,
    // even if another account originally imported the recording.
    if (!requested.has(song.id) && !job) continue
    if (song.status !== 'ready') {
      active.push({ song })
      continue
    }
    if (job?.status === 'processing' || job?.status === 'queued') active.push({ song, job })
    else if (job || !song.id.startsWith('jam-')) completed.push({ song, job })
  }
  // An import already using the separator finishes first. Downloads and decodes
  // further down the queue can be running in parallel without claiming its slot.
  function rank(entry: Entry) {
    if (retry(entry)) return 4
    const { song, job } = entry
    if (job) return job.status === 'processing' ? 0 : 2
    if (song.status !== 'processing') return 5
    return (song.processingPosition ?? 1) === 1 &&
      !['Queued', 'Waiting for repairs', 'Waiting for disk space'].includes(song.stage)
      ? 1
      : 3
  }
  const position = ({ song, job }: Entry) =>
    job?.createdAt ?? song.processingPosition ?? Infinity
  const finished = ({ song, job }: Entry) =>
    job?.completedAt ?? job?.createdAt ?? song.completedAt ?? song.createdAt
  active.sort(
    (a, b) =>
      rank(a) - rank(b) ||
      (retry(a)?.retryAt ?? 0) - (retry(b)?.retryAt ?? 0) ||
      Number(!!b.job) - Number(!!a.job) ||
      position(a) - position(b),
  )
  completed.sort((a, b) => finished(b) - finished(a))
  return { active, completed }
}

// Keep the same keyed card for its final sweep. Queue positions, tab counts
// and playback still use the server's actual state immediately.
function useVisibleRequests(active: Entry[], completed: Entry[], history: boolean) {
  type Visible = Entry & { leaveAt?: number }
  const [rows, setRows] = useState<Visible[]>(active)
  useLayoutEffect(() => {
    if (history) {
      setRows([])
      return
    }
    const done = new Map(completed.map((entry) => [entry.song.id, entry]))
    const now = performance.now()
    setRows((previous) => {
      const next: Visible[] = [...active]
      previous.forEach(({ song, job, leaveAt }, index) => {
        const result = done.get(song.id)
        if (!result || (leaveAt && leaveAt <= now)) return
        if (job) {
          if (
            job.id !== result.job?.id ||
            !['applied', 'unchanged', 'review'].includes(result.job.status)
          )
            return
        } else if (result.job || (song.status !== 'processing' && !leaveAt)) return
        next.splice(index, 0, { ...result, leaveAt: leaveAt ?? now + 1100 })
      })
      return next
    })
  }, [active, completed, history])
  useEffect(() => {
    const deadline = rows.reduce(
      (time, row) => Math.min(time, row.leaveAt ?? Infinity),
      Infinity,
    )
    if (!Number.isFinite(deadline)) return
    const timer = window.setTimeout(
      () => {
        setRows((current) => current.filter((row) => !row.leaveAt || row.leaveAt > deadline))
      },
      Math.max(0, deadline - performance.now()),
    )
    return () => clearTimeout(timer)
  }, [rows])
  return rows
}

export default function Requests({
  route,
  select,
  lists: { active, completed },
  importSong,
  requestRow,
  songRow,
  empty,
}: {
  route: Route
  select: (next: Route) => void
  lists: ReturnType<typeof requestLists>
  importSong: () => void
  requestRow: (song: Song) => ReactNode
  songRow: (song: Song, job?: Repair) => ReactNode
  empty: ReactNode
}) {
  const history = !!route.completed
  const visible = useVisibleRequests(active, completed, history)
  function tab(label: string, count: number, done: boolean) {
    const next = { ...route, completed: done || undefined }
    return (
      <a
        href={urlFor(next)}
        aria-current={history === done ? 'page' : undefined}
        onClick={(event) => {
          if (event.metaKey || event.ctrlKey || event.altKey || event.shiftKey || event.button)
            return
          event.preventDefault()
          if (history !== done) select(next)
        }}
      >
        {done ? <CircleCheck size={16} /> : <Inbox size={16} />}
        {label} <span>{count}</span>
      </a>
    )
  }
  return (
    <>
      <div className="between">
        <h1>{t('Requests')}</h1>
        <button className="btn compact" onClick={importSong}>
          <FolderUp /> {t('Import')}
        </button>
      </div>
      <div className="requestTabs" role="navigation" aria-label={t('Requests')}>
        {tab(t('Active'), active.length, false)}
        {tab(t('Completed'), completed.length, true)}
      </div>
      {history ? (
        completed.length ? (
          completed.map(({ song, job }) => songRow(song, job))
        ) : (
          <div className="empty">
            <CircleCheck size={34} />
            <h3>{t('No completed requests yet')}</h3>
          </div>
        )
      ) : visible.length ? (
        visible.map(({ song, job }) =>
          job ? (
            <div className="requestEntry preparing" key={song.id}>
              {songRow(song, job)}
              <RepairPreparation key={job.id} song={song} job={job} />
            </div>
          ) : (
            requestRow(song)
          ),
        )
      ) : (
        empty
      )}
    </>
  )
}
