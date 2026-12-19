import { useState } from 'react'
import { createRoot } from 'react-dom/client'
import { mount, type LibraryLayout } from '../../main'
import type { PlayerLayout } from '../../Player'
import { AccountDock } from '../../AccountButton'
import VoiceCheck from '../../VoiceCheck'
import { UpcomingPlayers } from '../../QueuePlayers'
import { RepairPreparation } from '../../Preparation'
import { lookup } from './examples'
import './surface.css'

const key = document.documentElement.dataset.pjevoExample!
const { item, state } = lookup(key)
const id = item.id
type Library = Parameters<LibraryLayout>[0]
type Controls = Parameters<PlayerLayout>[0]

function Reopen({ message }: { message?: string }) {
  return (
    <div className="demo-reopen">
      {message && <span role="status">{message}</span>}
      <button
        className="btn compact"
        onClick={() => window.frameElement?.dispatchEvent(new Event('restart'))}
      >
        Reopen {state.label.toLowerCase()}
      </button>
    </div>
  )
}

function Account() {
  const [open, setOpen] = useState(true)
  return open ? (
    <div className="cp-root">
      <AccountDock close={() => setOpen(false)} />
    </div>
  ) : (
    <Reopen />
  )
}

function playback({ transport, seek, clock }: Controls) {
  return (
    <div className="demo-transport">
      {transport}
      {seek}
      {clock}
    </div>
  )
}

const performance: PlayerLayout = (controls) => {
  const { levels, leadParts, timing, lyrics, identity } = controls
  switch (id) {
    case 'mixer':
      return (
        <>
          <div className="cp-mix">{levels}</div>
          {playback(controls)}
        </>
      )
    case 'players':
      return (
        <>
          <div className="cp-mix">{leadParts}</div>
          {playback(controls)}
        </>
      )
    case 'timing':
      return (
        <>
          <div className="cp-mix">{timing}</div>
          <div className="demo-lines">{lyrics}</div>
          {playback(controls)}
        </>
      )
    case 'lyrics':
      return (
        <>
          <div className="demo-lines">{lyrics}</div>
          {playback(controls)}
        </>
      )
    case 'cover':
      return (
        <>
          <div className="cp-info">{identity}</div>
          {playback(controls)}
        </>
      )
    default:
      return playback(controls)
  }
}

function requests({ songs, repairs, row, requestRow, content, search }: Library) {
  const job = repairs[0]
  if (job) {
    const song = songs.find((song) => song.id === job.songId)!
    return (
      <div className="requestEntry preparing">
        {row(song, job)}
        {job.status === 'processing' && <RepairPreparation song={song} job={job} />}
      </div>
    )
  }
  if (key === 'progress/completed') return row(songs[0])
  const active = songs
    .filter((s) => s.status !== 'ready')
    .sort((a, b) => (a.processingPosition ?? 0) - (b.processingPosition ?? 0))
  if (!active.length)
    return key === 'progress/empty' ? (
      <>
        {search}
        {content()}
      </>
    ) : (
      row(songs[7] ?? songs[0])
    )
  return active.slice(0, 3).map(requestRow)
}

function libraryPanel(library: Library) {
  const { route, spotlight, content, local, row, search, songs, play } = library
  switch (id) {
    case 'progress':
      return requests(library)
    case 'assignments':
      return (
        <div className="songQueue demo-assignment">
          {songs.slice(1, 3).map((s) => (
            <div className="sq-row" key={s.id}>
              <button className="sq-song" onClick={() => play(s)}>
                <b>{s.title}</b>
              </button>
              <UpcomingPlayers song={s} />
            </div>
          ))}
        </div>
      )
    case 'songs':
      return route.page === 'Home'
        ? spotlight()
        : local.length
          ? local.slice(0, 3).map((s) => row(s))
          : content()
    case 'search':
      return (
        <>
          {search}
          {route.q && content()}
        </>
      )
    case 'discovery':
      return route.page === 'Home'
        ? spotlight()
        : route.page === 'Songs'
          ? local.slice(0, 3).map((s) => row(s))
          : content()
    default:
      return content()
  }
}

// Mount only the selected surface. No sidebar, full-screen stage or background library.
const layout: LibraryLayout = (library) => {
  const { dialog, route, toast, playToken, player } = library
  const audio = playToken > 0 ? player(performance) : null
  if (dialog)
    return (
      <>
        {dialog}
        {audio}
      </>
    )
  if (['dialogs', 'queue', 'find'].includes(id) || key === 'picker/dialog')
    return <Reopen message={toast} />
  if (id === 'cover' && key === 'cover/mini-player' && !route.sing) return player()
  if (
    route.panel === 'editor' ||
    id === 'feedback' ||
    id === 'devices' ||
    id === 'credits' ||
    id === 'picker'
  ) {
    return player((controls) => (
      <>
        {id === 'devices' && controls.devices}
        {route.panel && route.panel !== 'closed' ? (
          controls.panel
        ) : (
          <Reopen message={controls.receipt} />
        )}
        {id === 'feedback' && playback(controls)}
      </>
    ))
  }
  if (['mixer', 'players', 'timing', 'lyrics', 'cover'].includes(id)) return player(performance)
  return (
    <>
      <div className="demo-library">{libraryPanel(library)}</div>
      {toast && (
        <div className="demo-notice" role="status">
          {toast}
        </div>
      )}
      {audio}
    </>
  )
}

if (id === 'pitch') {
  createRoot(document.getElementById('root')!).render(
    <div className="cp-root">
      <div className="cp-mix">
        <VoiceCheck names={['Mia', 'Luka']} onPitch={() => {}} />
      </div>
    </div>,
  )
} else if (id === 'account' || id === 'review') {
  mount(() => <Account />)
} else mount(layout)
