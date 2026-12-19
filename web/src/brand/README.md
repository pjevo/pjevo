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

`web/public/mark.svg` is the original waveform. The full logos use the same
geometry as the sidebar, with a 35 px mark, 10 px gap and 27 px Manrope at
its maximum weight with −1.55 px tracking. The SVGs contain outlined letters.
The transparent PNGs are 1536 × 480 for the logo and 512 × 512 for the mark.
Keep the usage notes and both backgrounds in sync when replacing artwork.
Rebuild the download from `web/public` after an asset change.

```sh
zip -j -X -FS brand-assets/pjevo-logo-kit.zip mark.svg brand-assets/README.txt brand-assets/*.png brand-assets/*.svg
unzip -t brand-assets/pjevo-logo-kit.zip
```

The concert banner is separate from the logo kit. Its origin is documented
in [ARTWORK.md](../../../ARTWORK.md).

## Verification

Run `npm run build` from `web`. With Playwright available, run
`node e2e/brand.mjs` against the built files. Set `BUNDLE` to an alternate
output directory when testing alongside a running installation. The tests
intercept network requests and use a mock clipboard.
