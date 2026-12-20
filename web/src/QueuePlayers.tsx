import { t } from './i18n.ts'
import { useEffect, useRef, useState } from 'react'
import { ArrowLeftRight, Check } from 'lucide-react'
import { songDetails } from './songDetails'
import { partColors } from './lyricParts'
import {
  loadPlayers,
  playerLabels,
  resolvePlayers,
  reverseParts,
  savePlayers,
  type PlayerSetup,
} from './players'
import type { Details, Song } from './types'
import { previewPitches, readPitches } from './useVocalPitches'

// Decode at most one uncached local lead at a time. Catalog requests, current
// playback and manually assigned rows never have to wait for this work.
let pending = Promise.resolve()
function measure(details: Details, signal: AbortSignal) {
  const job = pending.then(() => (signal.aborted ? undefined : previewPitches(details, signal)))
  pending = job.then(
    () => {},
    () => {},
  )
  return job
}

function Labels({ setup }: { setup: PlayerSetup }) {
  const names = playerLabels(setup.names)
  const order = [...new Set(setup.owners)]
  const groups = order.map((owner) => {
    const parts = setup.owners.flatMap((who, i) => (who === owner ? [i + 1] : []))
    return { owner, name: names[owner - 1], parts }
  })
  const summary = groups
    .map(
      ({ name, parts }) =>
        name + ' · ' + t(parts.length > 1 ? 'Parts' : 'Part') + ' ' + parts.join(', '),
    )
    .join(' / ')
  return (
    <span className="sq-players" role="group" title={summary} aria-label={summary}>
      {groups.map(({ owner, name, parts }) => (
        <span
          key={owner}
          className="sq-player"
          style={{ color: partColors[setup.colors[owner - 1]] }}
        >
          <span>{name}</span>
          <span>{parts.join(', ')}</span>
        </span>
      ))}
    </span>
  )
}

export function CurrentPlayers({ setup }: { setup?: PlayerSetup }) {
  return setup?.enabled ? <Labels setup={setup} /> : null
}

export function UpcomingPlayers({ song }: { song: Song }) {
  const anchor = useRef<HTMLDivElement>(null)
  const [setup, setSetup] = useState<PlayerSetup>()
  const [matching, setMatching] = useState(false)
  const [swapped, setSwapped] = useState(false)
  const timer = useRef<number | undefined>(undefined)
  const id = song.id
  useEffect(() => {
    const node = anchor.current!
    const controller = new AbortController()
    const { signal } = controller
    async function load() {
      try {
        const details = await songDetails(song, signal)
        const count = details.singers?.count
        if (signal.aborted || !count || count < 2) return
        const base = loadPlayers(id, count)
        if (!base.enabled) return
        let pitches = readPitches(details)
        const lead = details.audio.lead || details.opus?.high.lead
        if (!base.manual && new Set(base.voices).size > 1 && !pitches && lead) {
          setMatching(true)
          pitches = await measure(details, signal)
        }
        if (!signal.aborted) setSetup(resolvePlayers(base, pitches))
      } catch {
        // Queue playback and reordering remain available when metadata is missing.
      } finally {
        if (!signal.aborted) setMatching(false)
      }
    }
    const observer =
      typeof IntersectionObserver !== 'undefined' &&
      new IntersectionObserver(
        ([entry]) => {
          if (!entry.isIntersecting) return
          if (observer) observer.disconnect()
          void load()
        },
        { root: node.closest('.sq-items'), rootMargin: '200px 0px' },
      )
    if (observer) observer.observe(node.parentElement!)
    else void load()
    return () => {
      if (observer) observer.disconnect()
      controller.abort()
      window.clearTimeout(timer.current)
    }
  }, [id])
  function swap() {
    if (!setup) return
    const next = reverseParts(setup)
    savePlayers(id, next)
    setSetup(next)
    setSwapped(true)
    window.clearTimeout(timer.current)
    timer.current = window.setTimeout(() => setSwapped(false), 1200)
  }
  return (
    <div className="sq-assignment" ref={anchor}>
      {matching && <small>{t('Matching parts…')}</small>}
      {setup && (
        <>
          <Labels setup={setup} />
          <button
            type="button"
            className="sq-swap"
            title={t('Swap parts for this song')}
            aria-label={t('Swap parts for {title}', { title: song.title })}
            onClick={swap}
          >
            {swapped ? <Check size={16} /> : <ArrowLeftRight size={16} />}
            <span className="sq-announcement" role="status">
              {swapped ? t('Parts swapped for {title}', { title: song.title }) : ''}
            </span>
          </button>
        </>
      )}
    </div>
  )
}
