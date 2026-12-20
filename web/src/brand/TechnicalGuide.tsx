import { useState, type CSSProperties } from 'react'
import { AudioLines, Download, Heart, MicVocal } from 'lucide-react'
import { partColors } from '../lyricParts'
import { colorNames } from '../players'
import { CopyButton, DownloadLink, kit, Swatch } from './GuideTools'
import tokens from './tokens.css?raw'

const scale = [
  ['Page title', '34–46', '800', '1.19', '−0.055'],
  ['Section', '25', '800', '1.35', '−0.046'],
  ['Body', '15', '550', '1.48', '−0.012'],
  ['Button', '14', '730', '1', '−0.012'],
  ['Metadata', '13', '550', '1.48', '−0.012'],
  ['Lyrics', '30–80', '790', '1.23', '−0.043'],
]

function Controls() {
  const [liked, setLiked] = useState(false)
  return (
    <section id="interface">
      <h2>Layout and controls</h2>
      <p>
        Keep one primary action per group. Use a quieter button for other actions and a circle for a
        familiar icon. The examples below use the library’s own button styles.
      </p>
      <div className="bg-controls">
        <a className="btn primary" href={kit} download>
          <Download />
          Download logo kit
        </a>
        <a className="btn" href="#stage">
          <MicVocal />
          Stage preview
        </a>
        <a className="btn" href="/brand/components">Try components</a>
        <button
          className="icon"
          aria-label="Like example"
          aria-pressed={liked}
          onClick={() => setLiked(!liked)}
        >
          <Heart fill={liked ? 'currentColor' : 'none'} />
        </button>
        <button className="btn compact" disabled>
          Waiting
        </button>
      </div>
      <dl className="bg-pairs">
        <div>
          <dt>Spacing</dt>
          <dd>
            Leave 8 px between a button icon and its label, 10 px within a row and 16 px below a
            section heading. Use the library’s responsive gutter, down to 17 px on phones.
          </dd>
        </div>
        <div>
          <dt>Shape</dt>
          <dd>
            Use 11 px corners for covers and navigation items, 21 px for the feature banner and 22
            px for dialogs. Use fully rounded buttons, 44 px tall by default or 36 px in compact
            rows.
          </dd>
        </div>
        <div>
          <dt>Icons</dt>
          <dd>
            Use Lucide with round caps. Use 19 px icons in buttons with a 2.1 stroke and 20 px in
            player controls with a 1.8 stroke. Keep the glyph centered in every state.
          </dd>
        </div>
        <div>
          <dt>Responsive layout</dt>
          <dd>
            At 860 px and below, the library rail becomes a drawer. In sing mode, keep the mix and
            queue beside the lyrics on wide screens. On small screens, reserve space for each panel
            before sizing the lyrics.
          </dd>
        </div>
      </dl>
    </section>
  )
}

function Stage() {
  const [progress, setProgress] = useState(57)
  const [singer, setSinger] = useState(1)
  const color = partColors[singer]
  return (
    <section id="stage">
      <h2>Karaoke stage</h2>
      <p>
        Give the active line the most contrast. Keep upcoming words brighter than the lines already
        sung. Always pair a part color with a name or number.
      </p>
      <div
        className="bg-stage"
        style={{ '--singer': color, '--fill': progress + '%' } as CSSProperties}
      >
        <div className="bg-lines">
          <div>One more night</div>
          <span>
            <AudioLines size={15} />
            Player {singer + 1}
          </span>
          <strong>We sing together</strong>
          <div>Until the morning</div>
        </div>
        <div className="bg-row">
          <label>
            Player{' '}
            <select value={singer} onChange={(e) => setSinger(Number(e.target.value))}>
              {colorNames.map((name, i) => (
                <option key={name} value={i}>
                  {i + 1} · {name}
                </option>
              ))}
            </select>
          </label>
          <label>
            Line progress{' '}
            <input
              type="range"
              min="0"
              max="100"
              value={progress}
              onChange={(e) => setProgress(e.target.valueAsNumber)}
            />
          </label>
        </div>
      </div>
      <div className="bg-palette bg-singers">
        {partColors.map((hex, i) => (
          <Swatch key={hex} name={colorNames[i]} value={hex} />
        ))}
      </div>
      <dl className="bg-pairs">
        <div>
          <dt>Song color</dt>
          <dd>
            Use <code>--playing-accent</code> for the player, queue and current song in lists. The
            player samples a 48 × 48 crop of the cover and targets a relative luminance of 0.49–0.61
            for chromatic artwork. Missing artwork falls back to lime.
          </dd>
        </div>
        <div>
          <dt>Singer colors</dt>
          <dd>
            Use the assigned player color for their lines and cues. In part mode, use 34% opacity
            for past lines and 57% for upcoming lines. Keep player colors across songs and part
            assignments per recording.
          </dd>
        </div>
        <div>
          <dt>Word timing</dt>
          <dd>
            The preview shows a single fill. During playback, fill each word from its own timestamps
            and hold through pauses. Keep the lyrics in view while the countdown runs.
          </dd>
        </div>
        <div>
          <dt>Vocal mix</dt>
          <dd>
            Use the active accent for lead, <code>#C3AEFF</code> for backing, <code>#79DCE5</code>{' '}
            for doubles and <code>#FFB580</code> for instruments. Keep labels and values legible on
            both sides of each fader.
          </dd>
        </div>
      </dl>
    </section>
  )
}

export function TechnicalGuide() {
  return (
    <>
      <section id="tokens">
        <h2>Design tokens</h2>
        <p>
          Start with these CSS custom properties from the app. Use <code>--brand-accent</code> for
          Pjevo itself and <code>--accent</code> for controls that can take a song’s color. The
          easing curves and durations set the pace of every entrance and exit.
        </p>
        <div className="bg-code">
          <div className="bg-row">
            <DownloadLink
              href={'data:text/css;charset=utf-8,' + encodeURIComponent(tokens)}
              name="pjevo-tokens.css"
            >
              pjevo-tokens.css
            </DownloadLink>
            <CopyButton label="CSS tokens" value={tokens}>
              Copy CSS
            </CopyButton>
          </div>
          <pre>
            <code>{tokens.trim()}</code>
          </pre>
        </div>
      </section>
      <section id="scale">
        <h2>Type scale</h2>
        <p>
          Use Manrope Variable with system-ui and sans-serif as fallbacks. These are the desktop
          defaults. Scale the lyrics to the space left by the open panels. The Pjevo wordmark has
          custom lettering. Use the <a href="#logo">logo SVG</a> wherever it appears.
        </p>
        <div className="bg-table" role="region" aria-label="Typography measurements" tabIndex={0}>
          <table>
            <thead>
              <tr>
                {['Role', 'Size (px)', 'Weight', 'Line height', 'Tracking (em)'].map((t) => (
                  <th key={t} scope="col">
                    {t}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {scale.map(([name, ...values]) => (
                <tr key={name}>
                  <th scope="row">{name}</th>
                  {values.map((v, i) => (
                    <td key={i}>{v}</td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>
      <Controls />
      <Stage />
      <section id="motion">
        <h2>Motion and access</h2>
        <dl className="bg-pairs">
          <div>
            <dt>Transitions</dt>
            <dd>
              Use 150 ms for library hover feedback and 160 ms in the player. Fade the cover and
              song accent together over 620 ms with <code>cubic-bezier(0.33, 0, 0.18, 1)</code>.
            </dd>
          </div>
          <div>
            <dt>Entrances and exits</dt>
            <dd>
              Bring pages, sheets, dialogs and player tools in over <code>--motion-enter</code>{' '}
              with <code>--ease-out</code>, rising 10 to 20 px into place. Dismiss them in{' '}
              <code>--motion-exit</code> with <code>--ease-in</code>. A dismissed surface gives up
              focus and input before its exit plays.
            </dd>
          </div>
          <div>
            <dt>Feedback</dt>
            <dd>
              Answer a press with one short movement of its icon, such as a like, a queued song or
              a finished step. Keep <code>--ease-spring</code> for these small details. Loop only
              for live state: a working step and an open microphone. A loop moves or fades a
              whole element and never redraws it. Keep lyric lines, countdowns and the mark on the
              playing song still.
            </dd>
          </div>
          <div>
            <dt>Countdown</dt>
            <dd>
              After a vocal break longer than five seconds, pulse the badge in place during the
              final three seconds. Tie the countdown to playback so it pauses and seeks with the
              song.
            </dd>
          </div>
          <div>
            <dt>Reduced motion</dt>
            <dd>
              Honor <code>prefers-reduced-motion</code>. Skip entrances, exits, the cover entrance,
              fades and pulses. Preserve the active line, filled words and time remaining.
            </dd>
          </div>
          <div>
            <dt>Keyboard</dt>
            <dd>
              Use native controls with accessible names and expose selected states. Show a 2 px
              accent focus ring with a 3 px offset. Keep every action reachable without hovering.
            </dd>
          </div>
          <div>
            <dt>Contrast</dt>
            <dd>
              Use dark text on lime. Aim for at least 4.5∶1 for regular text and 3∶1 for large text
              and essential controls. Check the actual background after blending cover art.
            </dd>
          </div>
        </dl>
      </section>
    </>
  )
}
