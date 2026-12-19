import { t, tIfKnown } from './i18n.ts'
import { useEffect, useRef, useState } from 'react'
import { Check, Crosshair, Pause, Play, X } from 'lucide-react'
import { accountHeaders } from './account'
import { api } from './api'
import { DeviceAudio } from './DeviceAudio'
import { reasonLabels, repairTitles } from './Feedback'
import { partColor } from './lyricParts'
import type { Details } from './types'

export type Issue = {
  id: string
  title: string
  reason: string
  position: number | null
  note: string
  status: string
  repair: keyof typeof repairTitles | null
}
type Snapshot = Pick<Details, 'audio' | 'lyrics' | 'singers' | 'instrumental'>
type Comparison = {
  status: keyof typeof repairTitles
  duration: number
  original: Snapshot
  fixed: Snapshot | null
}

export const timeLabel = (t: number) =>
  Math.floor(t / 60) + ':' + String(Math.floor(t % 60)).padStart(2, '0')

function sources({ audio }: Snapshot) {
  const { original, lead, backing, instrumental } = audio
  const mixes: Record<string, string[]> = {}
  if (instrumental && backing) mixes.Karaoke = [instrumental, backing]
  if (lead) mixes.Lead = [lead]
  if (backing) mixes.Backing = [backing]
  if (instrumental) mixes.Instruments = [instrumental]
  if (original) mixes.Recording = [original]
  return mixes
}

// All stems start on the same clock. A/B switches freeze that clock while
// fetching a different mix. Lyric-only switches keep the same audio running.
class Audition {
  ctx = new AudioContext()
  devices = new DeviceAudio()
  offset: number
  start = 0
  nodes: AudioBufferSourceNode[] = []
  master = this.ctx.createGain()
  constructor(readonly issue: Issue) {
    this.offset = issue.position ?? 0
    this.devices.setup(this.ctx)
    this.master.connect(this.devices.destination)
    void this.ctx.resume().catch(() => {})
    window.dispatchEvent(new Event('pjevo:review-start'))
  }
  position() {
    return (
      this.offset + (this.nodes.length ? Math.max(0, this.ctx.currentTime - this.start) : 0)
    )
  }
  pause() {
    this.offset = this.position()
    for (const n of this.nodes) {
      n.onended = null
      n.stop()
      n.disconnect()
    }
    this.nodes = []
  }
  close() {
    this.pause()
    this.devices.close()
    void this.ctx.close()
  }
  async decode(url: string, signal: AbortSignal) {
    if (!url.startsWith('/media/') || new URL(url, location.href).origin !== location.origin)
      throw new Error('Invalid recording')
    const response = await fetch(url, {
      signal,
      cache: 'no-store',
      headers: accountHeaders({ 'X-Pjevo-Review': this.issue.id }),
    })
    if (!response.ok) throw new Error('Recording unavailable')
    const bytes = await response.arrayBuffer()
    signal.throwIfAborted()
    return this.ctx.decodeAudioData(bytes)
  }
  play(buffers: AudioBuffer[], ended: () => void) {
    this.pause()
    const volume = Number(localStorage.getItem('pjevo.volume') ?? 80)
    this.master.gain.value = Number.isFinite(volume)
      ? Math.min(1, Math.max(0, volume / 100))
      : 0.8
    this.start = this.ctx.currentTime + 0.015
    this.nodes = buffers.map((buffer) => {
      const n = this.ctx.createBufferSource()
      n.buffer = buffer
      n.connect(this.master)
      n.start(this.start, this.offset)
      return n
    })
    this.nodes[0].onended = ended
  }
}

function ReviewPlayer({ player }: { player: Audition }) {
  const { issue } = player
  const [data, setData] = useState<Comparison>()
  const [fixed, setFixed] = useState(false)
  const [mode, setMode] = useState(
    issue.reason === 'backing'
      ? 'Backing'
      : issue.reason === 'wrong_part'
        ? 'Lead'
        : ['lead_bleed', 'artifacts', 'other'].includes(issue.reason)
          ? 'Karaoke'
          : 'Recording',
  )
  const [time, setTime] = useState(player.offset)
  const [playing, setPlaying] = useState(true)
  const [error, setError] = useState('')
  const [loading, setLoading] = useState(true)
  const [seek, setSeek] = useState(0)
  const cache = useRef(new Map<string, AudioBuffer>())
  useEffect(() => {
    const controller = new AbortController()
    let timer: number
    async function refresh() {
      try {
        const result = await api<Comparison>('account/review/' + issue.id, {
          signal: controller.signal,
          cache: 'no-store',
        })
        if (controller.signal.aborted) return
        setData(result)
        if (['queued', 'processing'].includes(result.status))
          timer = window.setTimeout(refresh, 5000)
      } catch (e) {
        if (controller.signal.aborted) return
        if ((e as { status?: number }).status === 404) setData(undefined)
        setPlaying(false)
        setError('Preview unavailable. Reopen reports to refresh.')
      }
    }
    void refresh()
    const stop = () => setPlaying(false)
    window.addEventListener('pjevo:player-start', stop)
    return () => {
      window.removeEventListener('pjevo:player-start', stop)
      controller.abort()
      clearTimeout(timer)
      player.close()
    }
  }, [player])

  const version = fixed && data?.fixed ? data.fixed : data?.original
  const mixes = version ? sources(version) : {}
  const mix = mixes[mode] ? mode : Object.keys(mixes)[0]
  const paths = mixes[mix]?.join('|')
  const duration = data?.duration ?? 0
  const marker = Math.min(issue.position ?? 0, Math.max(0, duration - 0.1))
  useEffect(() => {
    if (!duration || !playing) return
    const controller = new AbortController()
    const { signal } = controller
    let frame = 0
    async function begin() {
      setLoading(true)
      try {
        if (!paths) throw new Error()
        // Retain at most the selected mix for each version.
        const urls = paths.split('|')
        const retain = new Set([
          ...((data?.fixed && sources(data.fixed)[mix]) || []),
          ...((data && sources(data.original)[mix]) || []),
        ])
        for (const url of cache.current.keys()) if (!retain.has(url)) cache.current.delete(url)
        const buffers = await Promise.all(
          urls.map(async (url) => {
            const buffer = cache.current.get(url) ?? (await player.decode(url, signal))
            signal.throwIfAborted()
            cache.current.set(url, buffer)
            return buffer
          }),
        )
        signal.throwIfAborted()
        if (buffers.some((b) => Math.abs(b.duration - buffers[0].duration) > 0.2))
          throw new Error()
        if (player.ctx.state !== 'running') throw new Error()
        if (player.offset >= duration) player.offset = marker
        player.play(buffers, () => {
          player.pause()
          player.offset = marker
          setTime(marker)
          setPlaying(false)
        })
        setLoading(false)
        const tick = () => {
          setTime(player.position())
          frame = requestAnimationFrame(tick)
        }
        tick()
      } catch {
        if (signal.aborted) return
        setPlaying(false)
        setError('Can’t play this version. Try another mix or retry.')
      }
    }
    void begin()
    return () => {
      controller.abort()
      cancelAnimationFrame(frame)
      player.pause()
    }
  }, [player, paths, duration, playing, seek])

  function resume() {
    window.dispatchEvent(new Event('pjevo:review-start'))
    void player.ctx.resume().catch(() => {})
    setError('')
    setPlaying(true)
  }
  function jump(at: number) {
    player.pause()
    player.offset = at
    setTime(at)
    setSeek((n) => n + 1)
  }
  if (!data) return <small role="status">{tIfKnown(error) || t('Loading report…')}</small>
  const line = version?.lyrics.findLast((l) => l.start <= time)
  const singer = version?.singers?.segments.find(
    (s) => s.start <= time && time < s.end,
  )?.singer
  return (
    <section className="ac-audition" aria-label={t('Report preview')}>
      <div className="ac-versions" role="group" aria-label={t('Compare versions')}>
        <button aria-pressed={!fixed} onClick={() => setFixed(false)}>
          {t('Original')}
        </button>
        <button aria-pressed={fixed} disabled={!data.fixed} onClick={() => setFixed(true)}>
          {t('Fixed')}
        </button>
      </div>
      <div className="ac-row">
        <small role="status">{t(repairTitles[data.status] ?? 'No fix available')}</small>
        {Object.keys(mixes).length > 1 && (
          <select
            aria-label={t('Preview mix')}
            value={mix}
            onChange={(e) => setMode(e.target.value)}
          >
            {Object.keys(mixes).map((m) => (
              <option key={m} value={m}>{tIfKnown(m)}</option>
            ))}
          </select>
        )}
      </div>
      <div className="ac-line">
        {singer && <b style={{ color: partColor(singer) }}>{t('Part {number}', { number: singer })} · </b>}
        {line && time <= line.end ? (
          line.words?.length ? (
            line.words.map((w, index) => (
              <span key={index} className={time >= w.start ? 'ac-sung' : ''}>
                {w.text}{' '}
              </span>
            ))
          ) : (
            line.text
          )
        ) : (
          <small>
            {version?.instrumental || version?.lyrics.length ? t('Instrumental') : t('No timed lyrics')}
          </small>
        )}
      </div>
      <input
        type="range"
        min={0}
        max={duration}
        step="0.01"
        value={time}
        aria-label={t('Preview position')}
        aria-valuetext={timeLabel(time)}
        onChange={(e) => jump(+e.target.value)}
      />
      <div className="ac-row">
        <button
          className="ac-main"
          aria-label={playing ? t('Pause preview') : t('Play preview')}
          onClick={() => (playing ? setPlaying(false) : resume())}
        >
          {playing ? (
            <Pause size={15} fill="currentColor" />
          ) : (
            <Play size={15} fill="currentColor" />
          )}
        </button>
        <small>
          {playing && loading ? t('Loading…') : timeLabel(time) + ' / ' + timeLabel(duration)}
        </small>
        <button
          title={t('Replay from report')}
          aria-label={t('Replay from report')}
          onClick={() => {
            jump(marker)
            resume()
          }}
        >
          <Crosshair size={15} />
          {timeLabel(marker)}
        </button>
      </div>
      {error && <small role="alert">{tIfKnown(error)}</small>}
    </section>
  )
}

export function ReviewReports({
  issues,
  review,
}: {
  issues?: Issue[]
  review: (id: string, approve: boolean) => void
}) {
  const [player, setPlayer] = useState<Audition>()
  if (!issues?.length) return <small>{t('No reports yet')}</small>
  return (
    <>
      {issues.map((i) => (
        <article className="ac-issue" key={i.id}>
          <strong>{i.title || t('Song unavailable')}</strong>
          <small>
            {reasonLabels[i.reason] ? t(reasonLabels[i.reason]) : i.reason} · {timeLabel(i.position ?? 0)}
          </small>
          {i.note && <p>{i.note}</p>}
          {player?.issue.id === i.id ? (
            <ReviewPlayer player={player} />
          ) : (
            <button
              className="ac-listen"
              disabled={!i.title || !i.repair}
              onClick={() => setPlayer(new Audition(i))}
            >
              <Play size={14} fill="currentColor" />{' '}
              {t('Play at {time}', { time: timeLabel(i.position ?? 0) })}
              <small>{i.repair ? t(repairTitles[i.repair]) : t('Unavailable')}</small>
            </button>
          )}
          <div className="ac-row ac-decide">
            <button onClick={() => review(i.id, true)}>
              <Check size={15} />
              {t('Approve')}
            </button>
            <button onClick={() => review(i.id, false)}>
              <X size={15} />
              {t('Reject')}
            </button>
          </div>
        </article>
      ))}
    </>
  )
}
