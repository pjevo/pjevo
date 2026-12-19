import { useEffect, useRef, useState } from 'react'
import { Check, ExternalLink, LoaderCircle, Search } from 'lucide-react'
import { runtime, send } from './api'
import { t, tIfKnown } from './i18n'
import { artistCredits } from './musicIndex'
import type { MusicMetadata, Song } from './types'
import './MetadataEditor.css'

type Props = {
  song: Song
  online: boolean
  disabled: boolean
  onEdit: () => void
  onSaved: () => Promise<void>
}

export default function MetadataEditor({ song, online, disabled, onEdit, onSaved }: Props) {
  // Library polling can deliver a new match while the form is open. Keep the
  // revision that actually populated the fields so a stale edit cannot win.
  const [original] = useState(song)
  const [choices, setChoices] = useState<MusicMetadata[]>()
  const [busy, setBusy] = useState('')
  const [error, setError] = useState('')
  const results = useRef<HTMLElement>(null)
  useEffect(() => {
    if (choices) results.current?.scrollIntoView({ block: 'nearest' })
  }, [choices])
  const music = original.music
  const corrected = original.musicStatus === 'manual'
  const credits = artistCredits(original).map((a) => a.name)
  const changed = song.musicRevision !== original.musicRevision
  const fields = (form: HTMLFormElement) => {
    const data = new FormData(form)
    const value = (name: string) => String(data.get(name) ?? '').trim()
    return {
      title: value('title'),
      artist: value('artist'),
      album: value('album'),
      albumArtist: value('albumArtist'),
      artists: value('artists').split(';').map((s) => s.trim()).filter(Boolean),
      disc: Number(value('disc')) || undefined,
      track: Number(value('track')) || undefined,
      year: Number(value('year')) || undefined,
    }
  }

  async function submit(action: string, values: object = {}) {
    if (busy || disabled || changed) return
    setBusy(action)
    setError('')
    onEdit()
    try {
      const result = await send<{ candidates: MusicMetadata[] }>('songs/' + song.id + '/metadata', {
        revision: original.musicRevision,
        action,
        ...values,
      })
      if (action === 'search') setChoices(result.candidates)
      else await onSaved()
    } catch (e) {
      setError((e as Error).message)
    } finally {
      setBusy('')
    }
  }

  return (
    <form
      className="metadataEditor"
      onSubmit={(e) => {
        e.preventDefault()
        void submit('save', fields(e.currentTarget))
      }}
      onChange={() => {
        onEdit()
        setChoices(undefined)
        setError('')
      }}
    >
      <fieldset disabled={disabled || !!busy || changed}>
        <div className="two">
          <label>
            {t('Title')}
            <input maxLength={250} name="title" defaultValue={original.title} required />
          </label>
          <label>
            {t('Artist')}
            <input maxLength={250} name="artist" defaultValue={original.artist === 'Unknown artist' ? '' : original.artist} />
          </label>
          <label>
            {t('Album')}
            <input maxLength={250} name="album" defaultValue={original.album} />
          </label>
          <label>
            {t('Album artist')}
            <input maxLength={250} name="albumArtist" defaultValue={music?.albumArtist} />
          </label>
        </div>
        <div className="metadataNumbers">
          <label>
            {t('Year')}
            <input type="number" min={1} max={9999} name="year" defaultValue={music?.year} />
          </label>
          <label>
            {t('Disc')}
            <input type="number" min={1} max={9999} name="disc" defaultValue={music?.disc} />
          </label>
          <label>
            {t('Track number')}
            <input type="number" min={1} max={9999} name="track" defaultValue={music?.track} />
          </label>
        </div>
        <label>
          {t('Individual artists')} <small>{t('Separate names with a semicolon')}</small>
          <input name="artists" maxLength={4050} defaultValue={credits.length > 1 || credits[0] !== original.artist ? credits.join('; ') : ''} placeholder={t('Use the artist above')} />
        </label>
        <div className="metadataActions">
          <button className="btn compact primary" type="submit">
            {busy === 'save' ? <LoaderCircle className="spin" /> : <Check />}
            {t('Save details')}
          </button>
          {online && (
            <button type="button" className="btn compact" onClick={(e) => void submit('search', fields(e.currentTarget.form!))}>
              {busy === 'search' ? <LoaderCircle className="spin" /> : <Search />}
              {t('Search MusicBrainz')}
            </button>
          )}
        </div>
        {choices && (
          <section ref={results} aria-live="polite">
            <p>{choices.length
              ? t('Choose a recording to replace these details. Your audio and lyrics stay the same.')
              : t('No matches. Try a shorter title or change the artist, or save the details yourself.')}</p>
            <div className="metadataChoices">
              {choices.map(({ recordingId, releaseId, title, artist, album, year, duration, disambiguation }) => (
                <button
                  key={recordingId + '/' + releaseId}
                  type="button"
                  onClick={() => void submit('match', { recordingId, releaseId })}
                >
                  <span><strong>{title}</strong> · {artist}</span>
                  <small>{[album, year, duration && runtime(duration), disambiguation].filter(Boolean).join(' · ')}</small>
                  <span className="link">{t('Use match')}</span>
                </button>
              ))}
            </div>
          </section>
        )}
        <p>
          {corrected ? t('Manual details are protected from automatic updates.')
            : music?.recordingId ? t('Matched automatically.')
            : original.musicStatus === 'matched' ? t('Artist identified. Choose a recording to confirm the album.')
            : original.musicStatus === 'unmatched' ? t('No confident match. Original details retained.')
            : original.musicStatus === 'retry' ? t('MusicBrainz is unavailable. Pjevo will retry automatically.')
            : t('Save your own details to keep them during future lookups.')}
        </p>
        <div className="metadataActions">
          {music?.recordingId && (
            <a className="link" href={'https://musicbrainz.org/recording/' + music.recordingId} target="_blank" rel="noreferrer">
              MusicBrainz <ExternalLink size={12} />
            </a>
          )}
          {(original.musicStatus === 'matched' || music?.manual) && (
            <button type="button" className="link" onClick={() => void submit('detach')}>
              {t('Restore original details')}
            </button>
          )}
          {online && (corrected || original.musicStatus === 'unmatched') && (
            <button type="button" className="link" onClick={() => void submit('reset')}>{t('Resume automatic matching')}</button>
          )}
        </div>
      </fieldset>
      {(error || changed) && <div role="alert" className="err">
        {changed ? t('Song details changed. Reopen the song and try again.') : tIfKnown(error)}
      </div>}
    </form>
  )
}
