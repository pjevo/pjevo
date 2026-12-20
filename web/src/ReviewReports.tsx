import { t, tIfKnown } from './i18n.ts'
import { useEffect, useRef, useState } from 'react'
import { Check, Crosshair, Pause, Play, X } from 'lucide-react'
import { accountHeaders } from './account'
import { api } from './api'
import { bufferSeconds, openTrack, startSeconds, type Clip, type Track } from './audioStream'
import { compactPath } from './mp3'
import { OpusStream } from './opus'
import { sectionEnd } from './opusMix'
import { reviewKey, reviewSources, type ReviewSource } from './reviewAudio'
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
type Snapshot = Pick<Details, 'audio' | 'lyrics' | 'singers' | 'instrumental' | 'opus' | 'recording'>
type Comparison = {
  status: keyof typeof repairTitles
  duration: number
  original: Snapshot
  fixed: Snapshot | null
}

export const timeLabel = (t: number) =>
  Math.floor(t / 60) + ':' + String(Math.floor(t % 60)).padStart(2, '0')

// All stems start on the same clock. A/B switches freeze that clock while
// fetching a different mix. Lyric-only switches keep the same audio running.
class Audition {
  ctx = new AudioContext()
  devices = new DeviceAudio()
  offset: number
  start = 0
  until = 0
  nodes = new Set<AudioBufferSourceNode>()
  master = this.ctx.createGain()
  constructor(readonly issue: Issue) {
    this.offset = issue.position ?? 0
    this.devices.setup(this.ctx)
    this.master.connect(this.devices.destination)
    void this.ctx.resume().catch(() => {})
    window.dispatchEvent(new Event('pjevo:review-start'))
  }
  position() {
    if (!this.start) return this.offset
    return Math.min(this.until, this.offset + Math.max(0, this.ctx.currentTime - this.start))
  }
  pause() {
    this.offset = this.position()
    for (const n of this.nodes) {
      n.onended = null
      n.stop()
      n.disconnect()
    }
    this.nodes.clear()
    this.start = 0
  }
  close() {
    this.pause()
    this.devices.close()
    void this.ctx.close()
  }
  async open(source: ReviewSource, duration: number, signal: AbortSignal): Promise<Track> {
    const headers = accountHeaders({ 'X-Pjevo-Review': this.issue.id })
    if (typeof source !== 'string') {
      const { manifest, slot } = source
      if (![manifest.urls.low, manifest.urls.high].every((path) => path.startsWith('/media/')))
        throw new Error('Invalid recording')
      return new OpusStream(manifest, headers, this.ctx).track(slot)
    }
    const url = source
    if (!url.startsWith('/media/') || new URL(url, location.href).origin !== location.origin)
      throw new Error('Invalid recording')
    if (compactPath(url) || /\.(flac|wav)$/i.test(url))
      return openTrack(url, headers, this.ctx, this.offset, signal, undefined, duration)
    // Legacy standalone recordings may still use other browser codecs.
    const response = await fetch(url, { credentials: 'same-origin', signal, cache: 'no-store', headers, redirect: 'error' })
    if (!response.ok) throw new Error('Recording unavailable')
    const bytes = await response.arrayBuffer()
    signal.throwIfAborted()
    const buffer = await this.ctx.decodeAudioData(bytes)
    return { duration: buffer.duration, clip: async () => ({ start: 0, buffer }) }
  }
  schedule(clips: Clip[], from: number, until: number, ended?: () => void) {
    const next = this.ctx.currentTime + 0.015
    if (!this.start) {
      const volume = Number(localStorage.getItem('pjevo.volume') ?? 80)
      this.master.gain.value = Number.isFinite(volume)
        ? Math.min(1, Math.max(0, volume / 100))
        : 0.8
      this.start = next
    }
    // A slow refill freezes the review clock at the last audible sample.
    if (this.start + from - this.offset < this.ctx.currentTime)
      this.start = next - (from - this.offset)
    this.until = until
    clips.forEach((clip, i) => {
      const n = this.ctx.createBufferSource()
      n.buffer = clip.buffer
      n.connect(this.master)
      this.nodes.add(n)
      n.onended = () => {
        n.disconnect()
        this.nodes.delete(n)
        if (!i) ended?.()
      }
      n.start(this.start + from - this.offset, Math.max(0, from - clip.start), until - from)
    })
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
  const cache = useRef(new Map<string, Track>())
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
  const mixes = version ? reviewSources(version) : {}
  const mix = mixes[mode] ? mode : Object.keys(mixes)[0]
  const selected = mixes[mix]
  const paths = selected?.map(reviewKey).join('|')
  const manifest =
    selected && typeof selected[0] !== 'string' ? selected[0].manifest : version?.opus
  const duration = manifest ? manifest.frames / 48_000 : data?.duration ?? 0
  const marker = Math.min(issue.position ?? 0, Math.max(0, duration - 0.1))
  useEffect(() => {
    if (!duration || !playing) return
    const controller = new AbortController()
    const { signal } = controller
    let frame = 0
    let timer: number
    async function begin() {
      setLoading(true)
      try {
        if (!paths) throw new Error()
        // Retain at most the selected mix for each version.
        const retain = new Set([
          ...((data?.fixed && reviewSources(data.fixed)[mix]?.map(reviewKey)) || []),
          ...((data && reviewSources(data.original)[mix]?.map(reviewKey)) || []),
        ])
        for (const url of cache.current.keys()) if (!retain.has(url)) cache.current.delete(url)
        if (player.offset >= duration) player.offset = marker
        const tracks = await Promise.all(
          selected.map(async (source) => {
            const url = reviewKey(source)
            const track = cache.current.get(url) ?? (await player.open(source, duration, signal))
            signal.throwIfAborted()
            cache.current.set(url, track)
            return track
          }),
        )
        signal.throwIfAborted()
        if (tracks.some((track) => Math.abs(track.duration - tracks[0].duration) > 0.2))
          throw new Error()
        const stop = Math.min(duration, ...tracks.map((track) => track.duration))
        if (player.offset >= stop) player.offset = Math.min(marker, Math.max(0, stop - 0.1))
        const ended = () => {
          player.pause()
          player.offset = marker
          setTime(marker)
          setPlaying(false)
        }
        const tick = () => {
          setTime(player.position())
          frame = requestAnimationFrame(tick)
        }
        let from = player.offset
        let first = true
        while (from < stop) {
          const next =
            typeof selected[0] === 'string'
              ? from + (first ? startSeconds : 4)
              : sectionEnd(from, stop)
          const until = stop - next < 0.001 ? stop : next
          const wait = until - player.position() - bufferSeconds
          if (wait > 0) {
            await new Promise<void>((resolve) => {
              timer = window.setTimeout(resolve, Math.ceil(wait * 1000))
            })
            signal.throwIfAborted()
            continue
          }
          const clips = await Promise.all(tracks.map((track) => track.clip(from, until, signal)))
          signal.throwIfAborted()
          if (player.ctx.state !== 'running') throw new Error()
          player.schedule(clips, from, until, until === stop ? ended : undefined)
          if (first) {
            setLoading(false)
            tick()
            first = false
          }
          from = until
        }
      } catch {
        if (signal.aborted) return
        setPlaying(false)
        setError('Can’t play this version. Try another mix or retry.')
      }
    }
    void begin()
    return () => {
      controller.abort()
      clearTimeout(timer)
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
