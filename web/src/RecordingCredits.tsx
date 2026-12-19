import { t, tIfKnown } from './i18n.ts'
import { useEffect, useRef } from 'react'
import { ArrowUpRight, AudioLines, Captions, Disc3, FileAudio, SquarePlay, X } from 'lucide-react'
import type { Details } from './types'
import { hasSyncedReplacement } from './api'
import { catalogName, recordingLink } from './provider'
import './RecordingCredits.css'

// Local copies of the services' site icons. The two monochrome marks are
// from Simple Icons v14 (https://simpleicons.org/). No remote image requests.
import musixmatch from './credits/musixmatch.png'
import lyricfind from './credits/lyricfind.webp'
import lrclib from './credits/lrclib.ico'
import jamendo from './credits/jamendo.png'
import uvr from './credits/uvr.png'
import whisper from './credits/openai.svg'
import commons from './credits/creativecommons.svg'

type Credit = {
  name: string
  role: string
  icon?: string
  symbol?: typeof FileAudio
  url?: string
}

function providers(details: Details): Credit[] {
  const repair = details.repairCredit
  const syncedReplacement = hasSyncedReplacement(details)
  const text = [syncedReplacement ? null : details.credit, repair].filter(Boolean).join(' · ')
  const context = text.includes('Plain lyrics · ') || details.lyricsDraft
  const rows: Credit[] = []
  const track = text.match(/https:\/\/(?:www\.)?jamendo\.com\/track\/\d+[\w/.-]*/i)?.[0]
  const licence = text.match(
    /https:\/\/creativecommons\.org\/licenses\/(by(?:-sa)?)\/(\d\.\d)\//i,
  )

  const musicLyrics = /Music catalog/i.test(text)
  const name = catalogName(details.externalId, details.catalogSource)
  const recording = details.externalId
    ? recordingLink(details.externalId, details.catalogSource)
    : undefined
  const musicTrack = details.externalId && details.catalogSource !== 'video'
  if (details.externalId && !musicTrack)
    rows.push({
      name: name ?? t('Video catalog'),
      role: t('Linked recording'),
      symbol: SquarePlay,
      url: recording,
    })
  if (musicTrack || musicLyrics) {
    rows.push({
      name: (musicTrack && name) || t('Music catalog'),
      symbol: Disc3,
      role: !musicLyrics
        ? t('Linked recording')
        : musicTrack
          ? t(context ? 'Song link and lyric reference' : 'Song link and timed lyrics')
          : t(context ? 'Lyric reference' : 'Timed lyrics'),
      url: musicTrack ? recording : undefined,
    })
  }
  if (track) rows.push({ name: 'Jamendo', role: t('Recording'), icon: jamendo, url: track })
  if (!rows.length) rows.push({ name: t('Local audio'), role: t('Recording') })

  if (/Musixmatch/i.test(text))
    rows.push({
      name: 'Musixmatch',
      role: t('Lyrics'),
      icon: musixmatch,
      url: 'https://www.musixmatch.com/',
    })
  if (/LyricFind/i.test(text))
    rows.push({
      name: 'LyricFind',
      role: t('Lyrics'),
      icon: lyricfind,
      url: 'https://www.lyricfind.com/',
    })
  const lrc = text.match(/\bLRCLIB\b(?:\s*#(\d+))?/i)
  if (lrc) {
    const role = context
      ? t('Lyric reference')
      : /Word timing/i.test(text)
        ? t('Word timing')
        : t('Line timing')
    rows.push({
      name: 'LRCLIB',
      role: lrc[1] ? role + ' · #' + lrc[1] : role,
      icon: lrclib,
      url: 'https://lrclib.net/',
    })
  }
  if (/JamendoLyrics/i.test(text)) {
    rows.push({
      name: 'JamendoLyrics',
      symbol: Captions,
      role:
        t('Word timing') +
        (/Durand, Stoller & Ewert/i.test(text) ? ' · Durand, Stoller & Ewert' : ''),
      url: 'https://huggingface.co/datasets/jamendolyrics/jamendolyrics',
    })
  }
  const alignment = details.alignmentModel?.trim()
  const byWhisper = alignment && /\bWhisper\b/i.test(alignment)
  const model = syncedReplacement ? undefined : details.transcriptionModel
  const repairedByWhisper = repair && /\bWhisper\b/i.test(repair)
  const transcribed = model || (details.lyricsDraft && !repair)
  if (transcribed || byWhisper || repairedByWhisper) {
    const roles = []
    if (transcribed)
      roles.push(model ? t('Local transcription') + ' · ' + model : t('Local lyric transcription'))
    if (repairedByWhisper) roles.push(repair.split(' · ').map(tIfKnown).join(' · '))
    if (byWhisper) roles.push(t('Local word alignment') + ' · ' + alignment)
    rows.push({
      name: 'OpenAI Whisper',
      role: roles.join(' · '),
      icon: whisper,
      url: 'https://github.com/openai/whisper',
    })
  }
  if (alignment && !byWhisper) rows.push({ name: alignment, role: t('Local word alignment') })
  if (details.hasStems || /Ultimate Vocal Remover/i.test(text)) {
    rows.push({
      name: 'Ultimate Vocal Remover',
      role: t('Vocal separation models'),
      icon: uvr,
      url: 'https://ultimatevocalremover.com/',
    })
  }
  if (details.singers?.count) {
    rows.push({
      name: 'WeSpeaker',
      symbol: AudioLines,
      role: t('Local lead part analysis'),
      url: 'https://github.com/wenet-e2e/wespeaker',
    })
  }
  if (licence) {
    rows.push({
      name: 'Creative Commons',
      role: 'CC ' + licence[1].toUpperCase() + ' ' + licence[2],
      icon: commons,
      url: licence[0],
    })
  }
  return rows
}

function Mark({ credit }: { credit: Credit }) {
  const { name, icon, symbol: Symbol = FileAudio } = credit
  return (
    <span
      className="cp-credit-mark"
      data-music={Symbol === Disc3 || undefined}
      title={name}
      aria-hidden="true"
    >
      {icon ? <img src={icon} alt="" draggable={false} /> : <Symbol />}
    </span>
  )
}

export default function RecordingCredits({
  details,
  expanded,
  onOpen,
}: {
  details: Details
  expanded: boolean
  onOpen: () => void
}) {
  const credits = providers(details)
  const button = useRef<HTMLButtonElement>(null)
  useEffect(() => {
    if (!expanded || !button.current?.matches(':focus-visible')) return
    const trigger = button.current
    document.getElementById('cp-recording-sources')?.focus({ preventScroll: true })
    return () => {
      if (document.activeElement === document.body) trigger.focus({ preventScroll: true })
    }
  }, [expanded])
  const names = credits.map((credit) => credit.name).join(', ')
  return (
    <button
      type="button"
      ref={button}
      aria-controls={expanded ? 'cp-recording-sources' : undefined}
      className="cp-recording-credits"
      aria-label={t('Recording credits') + ' · ' + names}
      aria-expanded={expanded}
      title={t('Recording credits')}
      onClick={onOpen}
    >
      <span className="cp-credit-label">{t('Recording credits')}</span>
      <span className="cp-credit-icons">
        {credits.map((credit) => (
          <Mark key={credit.name} credit={credit} />
        ))}
      </span>
    </button>
  )
}

export function CreditsDetails({ details, close }: { details: Details; close: () => void }) {
  const credits = providers(details)
  return (
    <aside
      id="cp-recording-sources"
      tabIndex={-1}
      className="cp-mix cp-credits-dock"
      aria-label={t('Recording credits')}
    >
      <div className="cp-between">
        <h3>
          <Disc3 size={17} /> {t('Recording credits')}
        </h3>
        <button type="button" className="cp-icon" aria-label={t('Close credits')} onClick={close}>
          <X />
        </button>
      </div>
      <div className="cp-credit-track">
        <strong>{details.title}</strong>
        <span>{[details.artist, details.album].filter(Boolean).join(' · ')}</span>
      </div>
      <ul className="cp-credit-list">
        {credits.map((credit) => {
          const content = (
            <>
              <Mark credit={credit} />
              <span>
                <strong>{credit.name}</strong>
                <small>{credit.role}</small>
              </span>
            </>
          )
          return (
            <li key={credit.name}>
              {credit.url ? (
                <a href={credit.url} target="_blank" rel="noopener noreferrer">
                  {content}
                  <ArrowUpRight size={15} aria-hidden="true" />
                </a>
              ) : (
                <div>{content}</div>
              )}
            </li>
          )
        })}
      </ul>
      {details.credit && (
        <details className="cp-credit-source">
          <summary>{t('Original attribution')}</summary>
          <p>{details.credit}</p>
        </details>
      )}
    </aside>
  )
}
