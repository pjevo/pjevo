import { useState, useEffect } from 'react'
import { createRoot } from 'react-dom/client'
import { Check, Heart, ListPlus, LoaderCircle, Plus, Search, X } from 'lucide-react'
import '@fontsource-variable/manrope'
import '../../app.css'
import { Byline, SearchSort, searchOrder } from '../../Popularity'
import { ProgressLine } from '../../Preparation'
import { api } from '../../api'
import type { SearchOrder } from '../../navigation'
import type { SearchResult } from '../../types'

const key = document.documentElement.dataset.pjevoExample

function Fields() {
  const [query, filter] = useState(
    key === 'fields/filled' ? 'Night' : key === 'fields/no-results' ? 'zzz' : '',
  )
  const [order, change] = useState<SearchOrder>('Popularity')
  const [items, setItems] = useState<SearchResult[]>([])
  useEffect(() => {
    void api<SearchResult[]>('search').then(setItems)
  }, [])
  const rows = searchOrder(
    items.filter((t) => (t.title + ' ' + t.artist).toLowerCase().includes(query.toLowerCase())),
    order,
  )
  return (
    <>
      <div style={{ display: 'flex', gap: 12, alignItems: 'center', flexWrap: 'wrap' }}>
        <label className="search" style={{ flex: '1 1 190px' }}>
          <Search size={18} />
          <input
            aria-label="Search songs"
            placeholder="Search songs"
            value={query}
            onChange={(e) => filter(e.target.value)}
          />
          {query && (
            <button aria-label="Clear search" onClick={() => filter('')}>
              <X size={15} />
            </button>
          )}
        </label>
        <SearchSort order={order} change={change} />
      </div>
      {rows.map((t) => (
        <div key={t.externalId}>
          <strong>{t.title}</strong>
          <Byline track={t} />
        </div>
      ))}
      {!rows.length && <p>No results</p>}
    </>
  )
}

function Actions() {
  const [liked, like] = useState(false)
  const [queued, queue] = useState(false)
  const [value, setValue] = useState(key === 'actions/busy' ? 10 : 0)
  const busy = value > 0 && value < 100
  const disabled = key === 'actions/disabled'
  useEffect(() => {
    if (!busy) return
    const timer = setInterval(() => setValue((v) => Math.min(v + 2, 100)), 100)
    return () => clearInterval(timer)
  }, [busy])
  return (
    <>
      <div style={{ display: 'flex', gap: 12, alignItems: 'center', flexWrap: 'wrap' }}>
        <button className="btn primary" disabled={disabled || busy} onClick={() => setValue(1)}>
          {busy ? <LoaderCircle className="spin" /> : value ? <Check /> : <Plus />}
          {busy ? 'Preparing' : value ? 'Try again' : 'Request'}
        </button>
        <button
          className="btn"
          aria-pressed={queued}
          disabled={disabled}
          onClick={() => queue(!queued)}
        >
          {queued ? <Check /> : <ListPlus />}
          {queued ? 'Queued' : 'Add to queue'}
        </button>
        <button
          className="icon"
          aria-label="Like song"
          aria-pressed={liked}
          disabled={disabled}
          onClick={() => like(!liked)}
        >
          <Heart fill={liked ? 'currentColor' : 'none'} />
        </button>
        <button
          className="btn compact"
          disabled={disabled}
          onClick={() => {
            like(false)
            queue(false)
            setValue(0)
          }}
        >
          Clear
        </button>
      </div>
      <ProgressLine label="Request progress" progress={value} />
      <div role="status">
        {[
          value === 100 ? 'Ready to sing' : busy ? 'Preparing' : '',
          queued ? '1 song queued' : '',
          liked ? 'Liked' : '',
        ]
          .filter(Boolean)
          .join(' · ')}
      </div>
    </>
  )
}
createRoot(document.getElementById('root')!).render(
  <main
    style={{
      maxWidth: 620,
      margin: 'auto',
      display: 'grid',
      gap: 20,
      padding: 24,
      minHeight: '100dvh',
      alignContent: 'center',
    }}
  >
    {key?.startsWith('actions/') ? <Actions /> : <Fields />}
  </main>,
)
