import { useEffect, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { ArrowDown, ArrowUp, ArrowUpRight, ChevronDown, Download, Moon, Sun } from 'lucide-react'
import '@fontsource-variable/manrope'
import '../app.css'
import './brand.css'
import { CopyButton, DownloadLink, kit, Swatch } from './GuideTools'
import { TechnicalGuide } from './TechnicalGuide'

const groups = [
  {
    title: 'Brand essentials',
    links: [
      ['logo', 'Logo and mark'],
      ['icons', 'App icons'],
      ['colors', 'Colors'],
      ['typography', 'Typography'],
      ['voice', 'Name and voice'],
      ['imagery', 'Imagery'],
    ],
  },
  {
    title: 'Technical guide',
    links: [
      ['tokens', 'Design tokens'],
      ['scale', 'Type scale'],
      ['interface', 'Layout and controls'],
      ['stage', 'Karaoke stage'],
      ['motion', 'Motion and access'],
    ],
  },
]
const sections = groups.flatMap((group) => group.links)
const palette = [
  ['Lime', '--brand-accent', 'Logo and actions'],
  ['Night', '--bg', 'Background'],
  ['Charcoal', '--panel', 'Panels'],
  ['Mist', '--muted', 'Supporting text'],
  ['Snow', '--text', 'Headlines and copy'],
]
const descriptions = [
  ['One line', 'Karaoke for one voice or a roomful of friends.'],
  [
    'Short description',
    'Pjevo is a karaoke app with synced lyrics, adjustable vocals and color-coded parts for duets.',
  ],
  [
    'Long description',
    'Pick a song in Pjevo and follow the lyrics word by word. Keep the original voice as a guide or turn it down to sing on your own. For a duet, assign each singer a color and let the lyrics show whose turn comes next.',
  ],
]

function Contents() {
  const [active, setActive] = useState('logo')
  useEffect(() => {
    const targets = sections.map(([id]) => document.getElementById(id)!)
    function update() {
      const bottom = window.scrollY + innerHeight >= document.documentElement.scrollHeight - 2
      const section = bottom
        ? targets.at(-1)
        : targets.findLast((el) => el.getBoundingClientRect().top <= 110)
      setActive(section?.id ?? 'logo')
    }
    // A direct link can arrive before this entry has rendered its anchors.
    const hash = document.getElementById(location.hash.slice(1))
    if (hash) hash.scrollIntoView()
    update()
    window.addEventListener('scroll', update, { passive: true })
    window.addEventListener('resize', update)
    return () => {
      window.removeEventListener('scroll', update)
      window.removeEventListener('resize', update)
    }
  }, [])

  return (
    <nav className="bg-index" aria-label="On this page">
      {groups.map(({ title, links }, index) => (
        <div key={title}>
          <div className="bg-group">
            <span>0{index + 1}</span> {title}
          </div>
          {links.map(([id, name]) => (
            <a key={id} href={'#' + id} aria-current={active === id ? 'location' : undefined}>
              {name}
            </a>
          ))}
        </div>
      ))}
      <label>
        On this page
        <select
          value={active}
          onChange={(event) => {
            const id = event.target.value
            if (location.hash === '#' + id) document.getElementById(id)?.scrollIntoView()
            else location.hash = id
          }}
        >
          {groups.map(({ title, links }) => (
            <optgroup label={title} key={title}>
              {links.map(([id, name]) => (
                <option value={id} key={id}>
                  {name}
                </option>
              ))}
            </optgroup>
          ))}
        </select>
        <ChevronDown size={16} />
      </label>
    </nav>
  )
}

function Artwork() {
  const [light, setLight] = useState(false)
  const surface = light ? 'light' : 'dark'
  return (
    <section id="logo">
      <div id="wordmarks" className="bg-row">
        <h2>Logo and mark</h2>
        <div className="bg-switch" role="group" aria-label="Preview background">
          <button aria-pressed={!light} onClick={() => setLight(false)}>
            <Moon /> Dark
          </button>
          <button aria-pressed={light} onClick={() => setLight(true)}>
            <Sun /> Light
          </button>
        </div>
      </div>
      <p>
        The rounded P, curved j and tilted e form the Pjevo wordmark. Use the full logo when
        introducing Pjevo. The waveform can stand alone as an app icon or avatar.
      </p>
      <div className={'bg-artwork bg-' + surface}>
        {['logo', 'mark'].map((asset) => {
          const name = 'pjevo-' + asset + '-on-' + surface
          const url = '/brand-assets/' + name
          const svg = asset === 'mark' && !light ? '/mark.svg' : url + '.svg'
          return (
            <figure key={asset}>
              <div className="bg-art">
                <img alt={'Pjevo ' + asset + ' on ' + surface} src={svg} />
              </div>
              <figcaption className="bg-row">
                <strong>{asset === 'logo' ? 'Full logo' : 'Mark'}</strong>
                <span>
                  <DownloadLink href={svg} name={name + '.svg'}>
                    SVG
                  </DownloadLink>
                  <DownloadLink href={url + '.png'} name={name + '.png'}>
                    PNG
                  </DownloadLink>
                </span>
              </figcaption>
            </figure>
          )
        })}
      </div>
      <dl className="bg-pairs">
        <div className="bg-sidebar-size">
          <dt>Sidebar size</dt>
          <dd className="bg-row">
            <span>
              <img width="112" height="35" alt="Pjevo" src="/brand-assets/pjevo-logo-on-dark.svg" />
            </span>
            112 × 35 px
          </dd>
        </div>
        <div>
          <dt>File format</dt>
          <dd>
            Use SVG for websites and print. Pick a transparent PNG for slides or documents. The logo
            kit includes both formats for light and dark backgrounds.
          </dd>
        </div>
        <div>
          <dt>Clear space</dt>
          <dd>Leave at least half the height of the mark clear on all sides.</dd>
        </div>
        <div>
          <dt>Minimum size</dt>
          <dd>Keep the logo at least 24 px tall and the mark at least 16 px tall.</dd>
        </div>
        <div>
          <dt>Backgrounds</dt>
          <dd>
            On dark surfaces, the waveform and the dot over the j are lime. Use the single-color
            version on light surfaces. Keep the lettering and spacing intact.
          </dd>
        </div>
      </dl>
    </section>
  )
}

function AppIcons() {
  return (
    <section id="icons">
      <div className="bg-row">
        <h2>App icons</h2>
        <a className="bg-link" href={kit} download>
          <Download /> Download logo kit
        </a>
      </div>
      <p>
        The Night background keeps the lime waveform visible in light and dark tabs. Home screen
        icons have extra padding for rounded and circular crops.
      </p>
      <div className="bg-artwork bg-icons">
        <figure>
          <div className="bg-icon-preview">
            {[16, 32, 48].map((size) => (
              <img key={size} width={size} height={size} src="/favicon.svg" alt="" />
            ))}
          </div>
          <figcaption className="bg-row">
            <strong>Favicon</strong>
            <span>
              <DownloadLink href="/favicon.svg" name="favicon.svg">
                SVG
              </DownloadLink>
              <DownloadLink href="/favicon.ico" name="favicon.ico">
                ICO
              </DownloadLink>
            </span>
          </figcaption>
        </figure>
        <figure>
          <div className="bg-icon-preview">
            <img width="80" height="80" src="/icons/pjevo-192.png" alt="" />
          </div>
          <figcaption className="bg-row">
            <strong>Web app</strong>
            <span>
              {[192, 512].map((size) => (
                <DownloadLink
                  key={size}
                  href={`/icons/pjevo-${size}.png`}
                  name={`pjevo-${size}.png`}
                >
                  {size} px
                </DownloadLink>
              ))}
            </span>
          </figcaption>
        </figure>
        <figure>
          <div className="bg-icon-preview bg-mobile-icons">
            <img width="64" height="64" src="/apple-touch-icon.png" alt="" />
            <img width="64" height="64" src="/icons/pjevo-maskable-512.png" alt="" />
          </div>
          <figcaption className="bg-row">
            <strong>Home screen</strong>
            <span>
              <DownloadLink href="/apple-touch-icon.png" name="apple-touch-icon.png">
                Apple
              </DownloadLink>
              <DownloadLink href="/icons/pjevo-maskable-512.png" name="pjevo-maskable-512.png">
                Android
              </DownloadLink>
            </span>
          </figcaption>
        </figure>
      </div>
      <div className="bg-row bg-icon-source">
        <strong>Square artwork</strong>
        <DownloadLink href="/icons/pjevo.svg" name="pjevo.svg">
          SVG
        </DownloadLink>
        <DownloadLink href="/icons/pjevo-1024.png" name="pjevo-1024.png">
          1024 px PNG
        </DownloadLink>
      </div>
    </section>
  )
}

function Essentials() {
  const styles = getComputedStyle(document.documentElement)
  const [weight, setWeight] = useState(790)
  return (
    <>
      <Artwork />
      <AppIcons />
      <section id="colors">
        <h2>Colors</h2>
        <p>
          Start with dark surfaces and soft white text. Use lime for the mark and the most important
          action. Select a color to copy its hex value.
        </p>
        <div className="bg-palette">
          {palette.map(([name, token, usage]) => (
            <Swatch
              key={token}
              name={name}
              value={styles.getPropertyValue(token).trim()}
              usage={usage}
            />
          ))}
        </div>
      </section>
      <section id="typography">
        <div className="bg-row">
          <h2>Typography</h2>
          <a
            className="bg-link"
            href="https://fonts.google.com/specimen/Manrope"
            target="_blank"
            rel="noreferrer"
          >
            Get Manrope <ArrowUpRight />
          </a>
        </div>
        <p>
          Manrope carries everything from a quiet artist credit to a chorus you can read across the
          room. Try your own line below.
        </p>
        <div className="bg-specimen">
          <div className="bg-row">
            <strong>Manrope</strong>
            <span>Variable · 200–800</span>
          </div>
          <input
            type="text"
            aria-label="Type specimen"
            defaultValue="Sing it together"
            placeholder="Type a line"
            style={{ fontWeight: weight }}
          />
          <div className="bg-glyphs">Aa Bb Čč Ćć Dž Đđ Šš Žž · 0123456789</div>
          <label>
            Weight{' '}
            <input
              type="range"
              min="200"
              max="800"
              value={weight}
              onChange={(e) => setWeight(e.target.valueAsNumber)}
            />
            <output>{weight}</output>
          </label>
        </div>
      </section>
      <section id="voice">
        <h2>Name and voice</h2>
        <p>
          Write <strong>Pjevo</strong> with a capital P. Use <strong>pjevo.com</strong> for the
          address. Talk to the person holding the mic. Keep instructions short and use sentence
          case.
        </p>
        <div className="bg-copybook">
          {descriptions.map(([label, copy]) => (
            <div key={label}>
              <h3>{label}</h3>
              <p>{copy}</p>
              <CopyButton label={label.toLowerCase()} value={copy} />
            </div>
          ))}
        </div>
        <p>
          Use familiar actions like “Sing now” and “Add to queue”. When a song needs work, describe
          what happens next, for example “We’ll fix the timing in the background.”
        </p>
      </section>
      <section id="imagery">
        <h2>Imagery</h2>
        <p>
          Choose expressive performances with warm stage light, deep shadows and room for a
          headline. Keep text clear of the singer’s face and microphone.
        </p>
        <figure>
          <img
            className="bg-photo"
            src="/spotlight.png"
            alt="Singer on the right, lit by red stage lights with a dark open space on the left"
            width="2172"
            height="724"
          />
          <figcaption className="bg-row">
            <span>Spotlight · AI-generated artwork</span>
            <DownloadLink href="/spotlight.png" name="pjevo-spotlight.png">
              PNG
            </DownloadLink>
          </figcaption>
        </figure>
      </section>
    </>
  )
}

function BrandGuide() {
  return (
    <div className="brand-guide" id="top">
      <header className="bg-header bg-row">
        <a href="/" aria-label="Pjevo home">
          <img width="112" height="35" alt="Pjevo" src="/brand-assets/pjevo-logo-on-dark.svg" />
        </a>
        <div className="bg-row">
          <a className="bg-link" href="/brand/components">Components <ArrowUpRight /></a>
          <a className="bg-link" href="/">Open Pjevo <ArrowUpRight /></a>
        </div>
      </header>
      <main>
        <div className="spot bg-hero">
          <div>
            <h1>Brand guide</h1>
            <p>Use our logo, write about Pjevo or design for the karaoke stage.</p>
            <div className="bg-actions">
              <a className="btn primary" href={kit} download>
                <Download />
                Download logo kit
              </a>
              <a className="btn glass" href="#technical">
                Technical guide <ArrowDown />
              </a>
            </div>
          </div>
        </div>
        <div className="bg-body">
          <Contents />
          <div className="bg-content">
            <div role="region" aria-labelledby="essentials">
              <div id="essentials" className="bg-part">
                <span>01</span> Brand essentials
              </div>
              <Essentials />
            </div>
            <div role="region" aria-labelledby="technical">
              <div id="technical" className="bg-part">
                <span>02</span> Technical guide
              </div>
              <TechnicalGuide />
            </div>
          </div>
        </div>
      </main>
      <footer className="bg-row">
        <a className="bg-link" href={kit} download>
          <Download /> Download logo kit
        </a>
        <a className="bg-link" href="#top">
          Back to top <ArrowUp />
        </a>
      </footer>
    </div>
  )
}

document.title = 'Brand guide · Pjevo'
document.querySelector('meta[property="og:title"]')?.setAttribute('content', document.title)
document
  .querySelector('meta[property="og:url"]')
  ?.setAttribute('content', 'https://pjevo.com/brand')
document
  .querySelector('meta[name="description"]')
  ?.setAttribute(
    'content',
    'Download Pjevo logos and artwork. Explore our colors, typography, writing style and interface guidelines.',
  )
createRoot(document.getElementById('root')!).render(<BrandGuide />)
