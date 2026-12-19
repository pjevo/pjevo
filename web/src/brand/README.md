# Maintaining the Pjevo guide

The browser opens `/brand` from the web entry point. The guide runs without the
library API, session bootstrap or playback state. Keep its imports free of app
startup effects. The library information dialog links to the guide in a new tab.

## Where decisions belong

- Put public copy, logo guidance and the table of contents in `BrandGuide.tsx`.
  Preserve section IDs so links like `/brand#typography` keep working.
- Keep product conventions and interactive examples in `TechnicalGuide.tsx`.
  Update measurements there when changing `../app.css` or `../Player.css`.
- Edit `tokens.css` once for both the app and guide. The color samples read
  the active CSS values and the downloadable file uses the source stylesheet.
- Singer swatches come from `../lyricParts.ts` and `../players.ts`. Check the
  cover accent logic in `../coverAccent.ts` when revising the stage rules.

## Artwork

`web/public/mark.svg` is the original waveform. The sidebar, guide and kit
share `web/public/brand-assets/pjevo-logo-on-dark.svg`. The 134.4 × 42 viewBox
leaves 12.3 units between the waveform and the P. The P runs from the cap
line at y=7.65 to the baseline at y=32.35, centered on the waveform at y=20.
The custom P and j have rounded ends.
The j stem and dot match the 5.1-unit bars. The e tilts up by 10 degrees.
Use the full SVG at 112 × 35 px in the sidebar. Preserve the paths when
exporting the monochrome version in `#101112`.
The transparent PNGs are 1536 × 480 for the logo and 512 × 512 for the mark.
Keep the usage notes and both backgrounds in sync when replacing artwork.

### Browser and app icons

The favicon uses a larger version of the waveform for small tabs. The app
icon uses 70% of the mark canvas so even the outer bars stay inside a
circular mask. Apple and maskable PNGs have opaque, square backgrounds.
Keep the manifest background in sync with Night in `tokens.css`.
When the mark or background changes, run `node scripts/export-icons.cjs`
from `web` with Sharp 0.35 available. Sharp is only needed for artwork exports.
The regular build serves the checked-in assets.

Rebuild the download from `web/public` after an asset change. Preserve the
icon paths referenced by the manifest.

```sh
zip -j -X -FS brand-assets/pjevo-logo-kit.zip mark.svg brand-assets/README.txt brand-assets/*.png brand-assets/*.svg favicon.svg favicon.ico apple-touch-icon.png ../src/brand/site.webmanifest
zip -X brand-assets/pjevo-logo-kit.zip icons/*.png icons/*.svg
unzip -t brand-assets/pjevo-logo-kit.zip
```

The concert banner is separate from the logo kit. Its origin is documented
in [ARTWORK.md](../../../ARTWORK.md).

The approved wordmark is the rounded design with the tilted e. The guide
shows it at sidebar size as well as enlarged. The earlier `#wordmarks`
link now opens the official logo section.

## Live component examples

`/brand/components` shows the states of one component side by side. Each
card has its own data. Select its title to put it first, or copy a link
such as `/brand/components#mixer/guide`. Focus and phone width preserve edits.
Reset one card or the entire group. Changing components starts fresh.
Starting playback in one card pauses the other players. The four stems
are synthesized locally and last 24 seconds.

Add a component and its starting routes to `components/examples.ts`. Preserve
existing keys when changing labels so shared links keep working. Use the same
product controls and routes as the app. In `components/Surface.tsx`, use the
library or player layout to render only the relevant controls with their
existing event handlers. For standalone controls see `components/Controls.tsx`.
Keep layout overrides in `components/surface.css` inside the frame.

`components/preview.ts` installs in-memory storage, sample input devices and
a local request handler before loading the app inside the preview frame.
Keep the fixed route list as the only source of preview markup. Extend
`components/fixtures.ts` when adding API calls. Unhandled requests must stay
local. Keep passkeys, real accounts and microphone access out of previews.

## Verification

Run `npm run build` from `web`. With Playwright available, run
`node e2e/brand.mjs` and `node e2e/components.mjs` against the built files. Set `BUNDLE` to an alternate
output directory when testing alongside a running installation. The tests
intercept network requests and use a mock clipboard.
