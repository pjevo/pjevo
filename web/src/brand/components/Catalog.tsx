import { useState, useEffect, useRef } from 'react'
import { createRoot } from 'react-dom/client'
import {
  ArrowUpLeft,
  Check,
  ChevronDown,
  Maximize2,
  Minimize2,
  Monitor,
  RotateCcw,
  Search,
  Smartphone,
  X,
} from 'lucide-react'
import '@fontsource-variable/manrope'
import '../../app.css'
import '../brand.css'
import './components.css'
import { CopyButton } from '../GuideTools'
import { examples, lookup } from './examples'

const groups = [...new Set(examples.map((e) => e.group))]
const selection = () => lookup(location.hash.slice(1))

type Variant = ReturnType<typeof selection>['state']
function pause(frame: HTMLIFrameElement) {
  frame.contentWindow?.dispatchEvent(new Event('pjevo:review-start'))
}

function Preview({
  variant: state,
  entry,
  selected,
  focus,
  toggle,
}: {
  variant: Variant
  entry: string
  selected: boolean
  focus: boolean
  toggle: () => void
}) {
  const [version, reset] = useState(0)
  const frame = useRef<HTMLIFrameElement>(null)
  const link = '#' + state.key
  const hidden = focus && !selected
  useEffect(() => {
    const node = frame.current!
    const restart = () => reset((v) => v + 1)
    function solo() {
      document.querySelectorAll<HTMLIFrameElement>('.pc-canvas iframe').forEach((other) => {
        if (other !== node) pause(other)
      })
    }
    node.addEventListener('restart', restart)
    node.addEventListener('audition', solo)
    return () => {
      node.removeEventListener('restart', restart)
      node.removeEventListener('audition', solo)
    }
  }, [version])
  useEffect(() => {
    if (hidden && frame.current) pause(frame.current)
  }, [hidden])
  // Use the entry URL of this build so the frame receives the same version of the app.
  // Both interpolated example values are from the fixed registry, never the URL hash.
  const connect = import.meta.env.DEV
    ? (location.protocol === 'https:' ? 'wss://' : 'ws://') + location.host
    : "'none'"
  const doc =
    '<!doctype html><html lang="en" data-pjevo-example="' +
    state.key +
    '"><head>' +
    '<meta charset="UTF-8"><base href="' +
    state.path +
    '">' +
    '<meta http-equiv="Content-Security-Policy" content="connect-src ' +
    connect +
    "; form-action 'none'; img-src 'self' data: blob:; media-src blob:\">" +
    '</head><body style="background:#101112;margin:0"><div id="root"></div><script type="module" src="' +
    entry +
    '"></script></body></html>'
  return (
    <article className="pc-card" hidden={hidden} aria-label={state.label} data-selected={selected}>
      <header>
        <h3>
          <a href={link} aria-current={selected ? 'true' : undefined}>
            {state.label}
          </a>
        </h3>
        <div className="pc-tools">
          <CopyButton label={'link to ' + state.label} value={location.href.split('#')[0] + link} />
          <button
            title="Reset this example"
            aria-label={'Reset ' + state.label}
            onClick={() => reset((v) => v + 1)}
          >
            <RotateCcw size={15} />
          </button>
          <button
            title={focus ? 'Compare states' : 'Show only this state'}
            aria-label={focus ? 'Compare states' : 'Focus ' + state.label}
            onClick={toggle}
          >
            {focus ? <Minimize2 size={16} /> : <Maximize2 size={16} />}
          </button>
        </div>
      </header>
      <div className="pc-canvas">
        <iframe
          ref={frame}
          data-state={state.key}
          title={'Interactive ' + state.label}
          key={version}
          allow="camera 'none'; microphone 'none'; display-capture 'none'"
          srcDoc={doc}
        />
      </div>
    </article>
  )
}

function Catalog({ entry }: { entry: string }) {
  const [{ item, state }, select] = useState(selection)
  const [query, filter] = useState('')
  const [phone, setPhone] = useState(false)
  const [version, reset] = useState(0)
  const [focused, focus] = useState(false)
  const index = useRef<HTMLDetailsElement>(null)
  useEffect(() => {
    function change() {
      const next = selection()
      if (next.item !== item) focus(false)
      window.scrollTo(0, 0)
      select(next)
      if (index.current) index.current.open = false
    }
    window.addEventListener('hashchange', change)
    return () => window.removeEventListener('hashchange', change)
  }, [item])
  useEffect(() => {
    document.title = item.title + ' · Pjevo components'
  }, [item])
  const matches = examples.filter((e) =>
    [e.id, e.title, e.source, e.group, e.hint, ...e.states.map((s) => s.label)]
      .join(' ')
      .toLowerCase()
      .includes(query.trim().toLowerCase()),
  )
  const list = (
    <>
      <label className="pc-filter">
        <Search size={16} />
        <input
          type="text"
          aria-label="Find a component"
          placeholder="Find a component"
          value={query}
          onChange={(e) => filter(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Escape') filter('')
            if (e.key === 'Enter' && matches.length === 1) {
              location.hash = matches[0].states[0].key
              if (index.current) index.current.open = false
            }
          }}
        />
        {query && (
          <button aria-label="Clear filter" onClick={() => filter('')}>
            <X size={15} />
          </button>
        )}
      </label>
      {groups.map((group) => {
        const rows = matches.filter((e) => e.group === group)
        return (
          rows.length > 0 && (
            <div className="pc-group" key={group}>
              <h3>{group}</h3>
              {rows.map((e) => (
                <a
                  href={'#' + e.states[0].key}
                  key={e.id}
                  aria-current={e === item ? 'page' : undefined}
                  onClick={() => {
                    if (index.current) index.current.open = false
                  }}
                >
                  {e.title}
                  <span>{e === item ? <Check size={15} /> : e.states.length}</span>
                </a>
              ))}
            </div>
          )
        )
      })}
      {!matches.length && <p>No components found.</p>}
    </>
  )
  return (
    <div className="brand-guide pc-shell">
      <header className="bg-header bg-row">
        <div className="bg-row">
          <a href="/" aria-label="Pjevo home">
            <img width="100" height="31" alt="Pjevo" src="/brand-assets/pjevo-logo-on-dark.svg" />
          </a>
          <h1>Components</h1>
        </div>
        <a className="bg-link" href="/brand">
          <ArrowUpLeft size={17} /> Brand guide
        </a>
      </header>
      <main className="pc-layout">
        <nav aria-label="Component index" className="pc-index">
          {list}
        </nav>
        <details ref={index} className="pc-picker">
          <summary>
            Browse components <ChevronDown size={16} />
          </summary>
          <nav aria-label="Component index">{list}</nav>
        </details>
        <section className="pc-work" aria-label="Component preview">
          <div className="bg-row">
            <h2>{item.title}</h2>
            <div className="pc-tools">
              <button
                aria-pressed={phone}
                aria-label="Phone viewport"
                title={phone ? 'Use available width' : 'Use phone width'}
                onClick={() => setPhone(!phone)}
              >
                {phone ? <Monitor size={17} /> : <Smartphone size={17} />}
              </button>
              {focused && (
                <button onClick={() => focus(false)}>
                  <Minimize2 size={15} />
                  Compare states
                </button>
              )}
              <button onClick={() => reset((v) => v + 1)}>
                <RotateCcw size={15} /> Reset all
              </button>
            </div>
          </div>
          <p>{item.hint}</p>
          <div
            className={'pc-grid' + (phone ? ' pc-phone' : '') + (focused ? ' pc-single' : '')}
            key={item.id + version}
            data-component={item.id}
          >
            {item.states.map((s) => (
              <Preview
                key={s.key}
                variant={s}
                entry={entry}
                selected={s === state}
                focus={focused}
                toggle={() => {
                  if (!focused && state !== s) {
                    select(lookup(s.key))
                    location.hash = s.key
                  }
                  focus(!focused)
                }}
              />
            ))}
          </div>
          <footer className="bg-row">
            <span>
              <i />
              Each preview has its own sample data. Changes stay in this group.
            </span>
            <code>web/src/{item.source}.tsx</code>
          </footer>
        </section>
      </main>
    </div>
  )
}

export function mount(entry: string) {
  createRoot(document.getElementById('root')!).render(<Catalog entry={entry} />)
}
