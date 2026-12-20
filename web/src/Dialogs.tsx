import { plural, t, tIfKnown, type MessageKey } from './i18n.ts'
import { account, librarian, metered, price } from './account'
import { useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react'
import {
  X,
  ExternalLink,
  LoaderCircle,
  FileMusic,
  Plus,
  FolderUp,
  Search,
  Trash2,
  Play,
  Sparkles,
  Check,
} from 'lucide-react'
import MetadataEditor from './MetadataEditor'
import { RequestAttribution } from './Requests'
import { LibraryCredits } from './MusicLibrary'
import Feedback, { repairVersion, type Repair } from './Feedback'
import { queueStatus } from './Preparation'
import { invalidateSongDetails, songDetails } from './songDetails'
import type { Song, Details, Line, Requester } from './types'
import { api, asSong, canRetrySource, hasSyncedReplacement, send, type Modal, type Page } from './api'
import {
  acceptsLink,
  canAcquire,
  catalogSearch,
  creditText,
  supportsCatalog,
  type Provider,
} from './provider'
type Props = {
  sponsored: boolean
  requesters?: Requester[]
  repair?: Repair
  tryFix: (song: Song) => void
  astra: boolean
  musicBrainz: boolean
  localOnly: boolean
  catalog: Provider
  importPreset?: Pick<Song, 'artist' | 'title'> & { album?: string }
  hosted: boolean
  modal: Modal
  open: (m: Modal) => void
  close: () => void
  go: (page: Page) => void
  refresh: () => Promise<void>
  notify: (msg: MessageKey) => void
  queueRequest: (song: Song) => void
  play: (s: Song) => void
  remove: (s: Song) => void
}
export default function Dialogs({
  sponsored,
  requesters,
  repair,
  tryFix,
  astra,
  musicBrainz,
  localOnly,
  catalog,
  importPreset,
  hosted,
  modal,
  open,
  close,
  go,
  refresh,
  notify,
  queueRequest,
  play,
  remove,
}: Props) {
  const song = 'song' in modal ? modal.song : undefined
  const reviewCancel = account()?.reviewer && !song?.requestedByMe
  const preset = modal.type === 'import' && !song ? importPreset : undefined
  const [error, setError] = useState(''),
    [busy, setBusy] = useState(''),
    [check, setCheck] = useState(false),
    [name, setName] = useState('')
  const [details, setDetails] = useState<Details>(),
    [review, setReview] = useState<Line[]>(),
    [confirm, setConfirm] = useState(false)
  const [editingDetails, setEditingDetails] = useState(false)
  const dialog = useRef<HTMLDialogElement>(null)
  useEffect(() => {
    const d = dialog.current!
    d.showModal()
    return () => d.close()
  }, [])
  const revision = repairVersion(repair)
  const syncedReplacement = details && hasSyncedReplacement(details)
  const credit = syncedReplacement ? '' : creditText(details?.credit)
  const repairCredit = creditText(details?.repairCredit)
  const model = !syncedReplacement && details?.transcriptionModel
  // Keep the original text for the manual review's stale-edit check.
  const reviewing = !!review || busy === 'Reviewing'
  useEffect(() => {
    if (modal.type !== 'details' || reviewing) return
    const request = new AbortController()
    songDetails(modal.song, request.signal, revision)
      .then((fresh) => {
        if (!request.signal.aborted) setDetails(fresh)
      })
      .catch((e) => {
        if (!request.signal.aborted) setError(e.message)
      })
    return () => request.abort()
  }, [modal.type, song?.id, revision, reviewing])
  function run(task: string, fn: () => Promise<void>) {
    if (busy) return
    setBusy(task)
    setError('')
    fn()
      .catch((e) => setError(e.message))
      .finally(() => setBusy(''))
  }
  const label =
    modal.type === 'request'
      ? 'Request a song'
      : modal.type === 'import'
        ? song
          ? 'Attach audio'
          : 'Import music'
        : modal.type === 'details'
          ? 'Song details'
          : modal.type === 'acquire'
            ? 'Process recording'
            : modal.type === 'cancel'
              ? 'Cancel request?'
              : hosted ? 'Hosted library' : 'Local library'
  const save = async (msg: MessageKey) => {
    if (song) invalidateSongDetails(song.id)
    await refresh()
    close()
    notify(msg)
  }
  const cloud = canAcquire(song?.externalId, song?.catalogSource) && !canRetrySource(song)
  const resolve = catalog.mode === 'service' && supportsCatalog('resolve')
  const download = catalog.mode === 'service' && supportsCatalog('audio')
  const fields = (
    <>
      <label>
        {t('Title')}
        <input
          maxLength={250}
          name="title"
          defaultValue={song?.title ?? preset?.title}
          placeholder={t('Use the file title')}
        />
      </label>
      <label>
        {t('Artist')}
        <input
          maxLength={250}
          name="artist"
          defaultValue={song?.artist === 'Unknown artist' ? '' : song?.artist ?? preset?.artist}
          placeholder={t('Artist name')}
        />
      </label>
    </>
  )
  const rights = (
    <label className="check">
      <input type="checkbox" checked={check} onChange={(e) => setCheck(e.target.checked)} />
      <span>
        {t('I have permission from the provider and rights holders to retrieve and process this recording.')}
      </span>
    </label>
  )
  function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault()
    const body = new FormData(e.currentTarget)
    run('Saving', async () => {
      if (modal.type === 'details' && song) {
        await send(
          'songs/' + song.id,
          { title: body.get('title'), artist: body.get('artist') },
          'PATCH',
        )
        await save('Song updated')
        return
      }
      let item: Song
      if (modal.type === 'request') {
        const q = String(body.get('url')).trim()
        if (!acceptsLink(q)) throw Error('Use an HTTPS link from a connected catalog.')
        const [recording] = await catalogSearch(new URLSearchParams({ q }))
        if (!recording) throw Error('Couldn’t find this recording.')
        if (check && !canAcquire(recording.externalId, recording.catalogSource))
          throw Error('This catalog only supplies metadata. Save the request and attach audio.')
        item = await send('requests', { ...asSong(recording), acquire: check })
      } else if (modal.type === 'acquire' && song)
        item = await send('songs/' + song.id + '/retry', { acquire: cloud && check })
      else {
        if (song) body.set('requestId', song.id)
        const link = String(body.get('catalogLink') ?? '').trim()
        if (!link) body.delete('catalogLink')
        else if (!acceptsLink(link)) throw Error('Use an HTTPS link from a connected catalog.')
        else body.set('catalogLink', link)
        const lrc = body.get('lrc') as File
        if (lrc?.size) body.set('lyrics', await lrc.text())
        body.delete('lrc')
        if (!(body.get('cover') as File)?.size) body.delete('cover')
        item = await api('import', { method: 'POST', body })
      }
      await refresh()
      if (item.status === 'ready') {
        if (modal.type === 'import') go('Songs')
        else close()
        notify('Already in your library')
        return
      }
      queueRequest(item)
      if (modal.type === 'import') go('Requests')
      else close()
      notify(
        item.status === 'requested'
          ? 'Song requested'
          : hosted ? 'Queued for processing' : 'Processing on this device',
      )
    })
  }
  function submitBtn(text: string, disabled = false) {
    return (
      <button type="submit" className="btn primary full" disabled={!!busy || disabled}>
        {busy === 'Saving' && <LoaderCircle className="spin" />}
        {text}
      </button>
    )
  }
  function tryReview() {
    run('Reviewing', async () => {
      const r = await send<{ lyrics: Line[] }>('songs/' + song!.id + '/review')
      setReview(r.lyrics)
    })
  }
  function apply() {
    run('Updating', async () => {
      // The stale-edit check needs its own read after the user chose Apply.
      const fresh = await api<Details>('songs/' + song!.id, { cache: 'no-store' })
      if (JSON.stringify(fresh.lyrics) !== JSON.stringify(details?.lyrics))
        throw Error('Lyrics have changed. Reopen this song and run a new review.')
      const updated = await send<Details>('songs/' + song!.id, { lyrics: review }, 'PATCH')
      window.dispatchEvent(new CustomEvent('pjevo:lyrics', { detail: updated }))
      await save('Lyric edits saved')
    })
  }
  const preview = review
    ?.map((l, i) => ({ before: details?.lyrics[i]?.text, after: l.text }))
    .filter((l) => l.before !== l.after)
  function row(s: Song, actions?: ReactNode) {
    return (
      <div className="queueItem" key={s.id}>
        <button
          className="rowTitle grow"
          onClick={() => (s.status === 'ready' ? play(s) : go('Requests'))}
        >
          {s.cover && <img className="art" alt="" src={s.cover} />}
          <div className="info">
            <strong>{s.title}</strong>
            <small
              className={
                s.status === 'processing' ? 'pending' : s.status === 'failed' ? 'issue' : ''
              }
            >
              {queueStatus(s)}
            </small>
            {s.status === 'processing' && (
              <div className="queueMeter">
                <i style={{ width: (s.progress ?? 0) + '%' }} />
              </div>
            )}
          </div>
        </button>
        {actions}
      </div>
    )
  }
  const content = sponsored && ['import', 'request', 'acquire'].includes(modal.type) ? (
    <div className="inside">
      <h2 id="modalHeading">{t(label)}</h2>
      <p>{t('Ask the host to prepare new songs for the party.')}</p>
      <button className="btn primary" onClick={close}>{t('Done')}</button>
    </div>
  ) : (
    <div className="inside">
      <div className="between">
        <h2 id="modalHeading">{t(label)}</h2>
        <button className="icon" aria-label={t('Close dialog')} onClick={close}>
          <X />
        </button>
      </div>
      {modal.type === 'request' && !resolve && (
        <button className="btn primary" onClick={() => open({ type: 'import' })}>
          <FolderUp /> {t('Import audio')}
        </button>
      )}
      {modal.type === 'request' && resolve && (
        <>
          <form onSubmit={submit}>
            <label>
              {t('Song or video link')}
              <input
                autoFocus
                type="url"
                required
                name="url"
                placeholder={t('Paste a link from your catalog')}
                defaultValue={modal.url}
              />
            </label>
            <p>
              {t('Save the request now and attach your own recording later.')}
              {!check && metered() && ' ' + t('If this recording is queued or processing, your request costs 10 credits.')}
              {download && ' ' + t('To start retrieval immediately, confirm permission below.')}
            </p>
            {download && rights}
            {submitBtn(check ? price(t('Request and retrieve')) : t('Request song'))}
          </form>
          <div className="two">
            {(supportsCatalog('search') || supportsCatalog('charts')) && (
              <button className="btn" onClick={() => go('Explore')}>
                <Search />
                {t('Explore')}
              </button>
            )}
            <button className="btn" onClick={() => open({ type: 'import' })}>
              <FolderUp />
              {t('Import audio')}
            </button>
          </div>
        </>
      )}
      {modal.type === 'import' && (
        <form onSubmit={submit}>
          <label className="file">
            <FileMusic size={30} />
            <span>{name || t('Choose an audio file')}</span>
            <small>{t('MP3, WAV, FLAC, M4A, Ogg or WebM · 150 MB · 20 min')}</small>
            <input
              type="file"
              name="file"
              aria-label={t('Audio file')}
              required
              accept="audio/*,.webm,.m4a,.mp4"
              onChange={(e) => setName(e.target.files?.[0]?.name || '')}
            />
          </label>
          <div className="two">{fields}</div>
          <label>
            {t('Album')} <small>{t('Optional')}</small>
            <input name="album" maxLength={250} defaultValue={song?.album ?? preset?.album} />
          </label>
          {!song && resolve && (
            <label>
              {t('Catalog link')} <small>{t('Optional')}</small>
              <input type="url" name="catalogLink" maxLength={1024} placeholder={t('Paste a song or video link')} />
            </label>
          )}
          <label>
            {t('Timed lyrics')} <small>{t('Optional .lrc')}</small>
            <input type="file" name="lrc" accept=".lrc,.txt" />
          </label>
          <label>
            {t('Cover art')} <small>{t('Optional')}</small>
            <input type="file" name="cover" accept="image/jpeg,image/png,image/webp" />
          </label>
          <p>
            {t('Use audio you own or can process. Pjevo separates the vocals and can draft missing lyrics.')}
          </p>
          {submitBtn(price(t('Create karaoke mix')))}
        </form>
      )}
      {modal.type === 'acquire' && song && !cloud && !canRetrySource(song) && (
        <button className="btn primary" onClick={() => open({ type: 'import', song })}>
          <FolderUp /> {t('Attach audio')}
        </button>
      )}
      {modal.type === 'acquire' && song && (cloud || canRetrySource(song)) && (
        <form onSubmit={submit}>
          <h3>{song.title}</h3>
          {cloud ? (
            <>
              <p>
                {t(
                  'Pjevo will try to retrieve the recording and save it in your library. If it’s unavailable, you can still attach a local audio file.',
                )}
              </p>
              {rights}
            </>
          ) : (
            <p>{t('Retry processing with the existing audio file.')}</p>
          )}
          {submitBtn(
            cloud ? price(t('Retrieve and process')) : price(t('Retry processing')),
            cloud && !check,
          )}
        </form>
      )}
      {modal.type === 'cancel' && song && (
        <>
          <strong className="cancelTitle">{song.title}</strong>
          {song.canCancel ? (
            <>
              {reviewCancel ? (
                <p>{t('You’re canceling this request as a library reviewer.')}</p>
              ) : account() && (
                <p>
                  {song.status === 'requested'
                    ? t('Anyone else who requested this song will keep it in their requests.')
                    : t('If someone else requested this song, it stays queued for them.')}
                  {song.status === 'processing' && metered() &&
                    ' ' + t('Any credits reserved for your request will be released.')}
                </p>
              )}
              {song.hasSource && (
                <p>{t('Canceling the last request deletes the saved audio.')}</p>
              )}
              <div className="two cancelActions">
                <button className="btn" disabled={!!busy} onClick={close}>
                  {t('Keep request')}
                </button>
                <button
                  className="btn cancelRequest"
                  disabled={!!busy}
                  aria-busy={!!busy}
                  onClick={() => run('Cancel', async () => {
                    try {
                      await send('songs/' + encodeURIComponent(song.id) + '/cancel', { review: reviewCancel })
                    } catch (e) {
                      await refresh()
                      throw e
                    }
                    close()
                    remove(song)
                    notify('Request canceled')
                    await refresh()
                  })}
                >
                  {busy && <LoaderCircle className="spin" />}
                  {t('Cancel request')}
                </button>
              </div>
            </>
          ) : !error && <p>{t('This request can no longer be canceled.')}</p>}
        </>
      )}
      {modal.type === 'details' && song && (
        <>
          <RequestAttribution people={requesters} repair={repair} full />
          {song.status === 'ready' && (
            <div className="detailsTrack">
              {row(
                song,
                <button className="circle" aria-label={t('Play song')} onClick={() => play(song)}>
                  <Play size={16} />
                </button>,
              )}
            </div>
          )}
          {song.status === 'ready' && (
            <Feedback
              astra={astra}
              song={song}
              repair={repair}
              onTryFix={() => tryFix(song)}
              onSubmitted={(receipt) => {
                void refresh()
                if (editingDetails || review || busy) return
                close()
                notify(receipt)
              }}
              onUpdated={() => {
                invalidateSongDetails(song.id)
                void refresh()
              }}
            />
          )}
          {song.status === 'ready' && (
            <p><LibraryCredits song={song} /></p>
          )}
          {librarian() && song.status === 'ready' && (
            <MetadataEditor
              song={song}
              online={musicBrainz}
              disabled={!!busy}
              onEdit={() => setEditingDetails(true)}
              onSaved={() => save('Song updated')}
            />
          )}
          {librarian() && song.status !== 'ready' && (
            <form onSubmit={submit} onChange={() => setEditingDetails(true)}>
              <div className="two">{fields}</div>
              <button className="btn compact" disabled={!!busy}>
                {t('Save details')}
              </button>
            </form>
          )}
          {librarian() && astra && details?.lyrics.length ? (
            <div className="review">
              <h3>
                <Sparkles size={17} /> {t('Review lyrics')}
              </h3>
              {details.lyricsDraft && (
                <p>{t('Local transcription draft. Check the words and timing in the player.')}</p>
              )}
              <p>
                {t('Send the lyric text to GPT-6.3 Astra using the Codex CLI signed in on this Mac. Uses your Codex allowance. You can preview punctuation and capitalization edits before saving.')}
              </p>
              {!review ? (
                <button className="btn compact" disabled={!!busy} onClick={tryReview}>
                  {busy === 'Reviewing' ? (
                    <>
                      <LoaderCircle className="spin" />
                      {t('Reviewing…')}
                    </>
                  ) : (
                    t('Review with Codex')
                  )}
                </button>
              ) : preview?.length ? (
                <>
                  <p>{plural(preview.length, '{count} proposed change', '{count} proposed changes')}</p>
                  <div className="changes">
                    {preview.map((p, i) => (
                      <div key={i}>
                        <del>{p.before}</del>
                        <span>{p.after}</span>
                      </div>
                    ))}
                  </div>
                  <div className="flex">
                    <button disabled={!!busy} className="btn primary compact" onClick={apply}>
                      <Check />
                      {t('Apply edits')}
                    </button>
                    <button className="btn compact" onClick={() => setReview(undefined)}>
                      {t('Discard')}
                    </button>
                  </div>
                </>
              ) : (
                <p>{t('No changes suggested.')}</p>
              )}
            </div>
          ) : null}
          {(credit || model || repairCredit) && (
            <details>
              <summary>{t('Recording credits')}</summary>
              {credit && <p>{credit}</p>}
              {model && !credit.includes(model) && (
                <p>{t('Local transcription · {model}', { model })}</p>
              )}
              {repairCredit && <p>{repairCredit}</p>}
            </details>
          )}
          {librarian() && song.status !== 'processing' && (
            <div className="danger">
              {confirm && (
                <p>
                  {t('Delete this entry and all its local audio and lyrics? This cannot be undone.')}
                </p>
              )}
              <button
                className="btn compact"
                disabled={!!busy}
                onClick={() => {
                  if (!confirm) {
                    setConfirm(true)
                    return
                  }
                  run('Remove', async () => {
                    await api('songs/' + song.id, { method: 'DELETE' })
                    remove(song)
                    await save('Removed from library')
                  })
                }}
              >
                <Trash2 />
                {confirm ? t('Confirm removal') : t('Remove from library')}
              </button>
            </div>
          )}
        </>
      )}
      {modal.type === 'about' && (
        <>
          {hosted || catalog.mode === 'remote' ? (
            <p>
              {hosted && t('Your library and recordings are stored on the Pjevo server.') + ' '}
              {catalog.mode === 'remote' && t('Your browser sends searches to the configured catalog.') + ' '}
              {catalog.mode === 'service' && t('Pjevo sends searches to the connected catalogs.') + ' '}
              {t('Import audio to prepare a karaoke mix.')}
            </p>
          ) : (
            <>
          <p>
            {t('Pjevo runs on this computer. Your songs, separated vocals, lyric timings and request history stay in the local library. Queue choices help suggest what to sing next for everyone using this library. This browser remembers your queue and mixer preferences.')}
          </p>
          <h3>{t('Local processing')}</h3>
          <p>
            {t('Two MDX-Net models separate lead vocals, backing vocals and instruments. Whisper large-v3 turbo can draft missing lyrics. Both run on this Mac.')}
          </p>
          {localOnly && !musicBrainz ? (
            <p>
              {t('Offline mode is on. The catalog, remote artwork, downloads and Codex reviews are disabled.')}
            </p>
          ) : (
            <>
              <h3>{t('Connected features')}</h3>
              <p>
                {t('Online features can include recordings, artwork, charts, recommendations and lyrics.')}
                {astra &&
                  ' ' + t('For wrong or missing lyrics, GPT-6.3 Astra can review text online. Audio and feedback notes stay local.')}
              </p>
            </>
          )}
            </>
          )}
          {musicBrainz && <p>{t('Pjevo looks up song titles and artists on MusicBrainz to fill in missing details.')}</p>}
          <a className="out" target="_blank" rel="noreferrer" href="/brand">
            {t('Brand guide and assets')} <ExternalLink size={14} />
          </a>
          <div className="between">
            <button className="btn primary" onClick={() => open({ type: 'import' })}>
              <Plus />
              {t('Import music')}
            </button>
            <a className="out" target="_blank" rel="noreferrer" href="https://pjevo.com/">
              pjevo.com <ExternalLink size={14} />
            </a>
          </div>
        </>
      )}
      {error && (
        <div role="alert" className="err">
          {tIfKnown(error)}
        </div>
      )}
    </div>
  )
  return (
    <dialog
      ref={dialog}
      className="modal"
      aria-labelledby="modalHeading"
      onCancel={close}
      onClick={(e) => {
        if (e.target === dialog.current) close()
      }}
      onKeyDown={(e) => e.stopPropagation()}
    >
      {content}
    </dialog>
  )
}
