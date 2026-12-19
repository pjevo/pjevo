// Artwork export only. The app serves the checked-in files without a renderer.
const fs = require('node:fs')
const path = require('node:path')
const sharp = require('sharp')

const root = path.join(__dirname, '../public')
const mark = fs.readFileSync(path.join(root, 'mark.svg'), 'utf8').match(/<path\b[^>]+\/>/)[0]
const manifest = path.join(__dirname, '../src/brand/site.webmanifest')
const { background_color: night } = JSON.parse(fs.readFileSync(manifest))

function tile(size, scale, radius) {
  const inset = (40 - 40 * scale) / 2
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 40 40">
  <title>Pjevo</title>
  <rect width="40" height="40" rx="${radius}" fill="${night}"/>
  <g transform="translate(${inset} ${inset}) scale(${scale})">${mark}</g>
</svg>\n`
}

// Keep the five bars exactly three pixels apart at 16 px. On home screens
// the complete waveform must fit inside the central 80% diameter circle.
const favicon = tile(48, 0.9375, 9)
const app = tile(1024, 0.7, 0)
const rounded = tile(1024, 0.7, 9)

function png(svg, size) {
  const image = sharp(Buffer.from(svg)).resize(size, size)
  if (svg === app) image.removeAlpha()
  return image.png({ compressionLevel: 9 }).toBuffer()
}

async function ico() {
  const sizes = [16, 32, 48]
  const images = await Promise.all(sizes.map((size) => png(favicon, size)))
  // ICONDIR followed by one 16-byte directory entry per embedded PNG.
  const header = Buffer.alloc(6 + sizes.length * 16)
  header.writeUInt16LE(1, 2)
  header.writeUInt16LE(sizes.length, 4)
  let offset = header.length
  images.forEach((image, i) => {
    const entry = 6 + i * 16
    header[entry] = header[entry + 1] = sizes[i]
    header.writeUInt16LE(1, entry + 4)
    header.writeUInt16LE(32, entry + 6)
    header.writeUInt32LE(image.length, entry + 8)
    header.writeUInt32LE(offset, entry + 12)
    offset += image.length
  })
  return Buffer.concat([header, ...images])
}

async function exportIcons() {
  fs.mkdirSync(path.join(root, 'icons'), { recursive: true })
  const files = {
    'favicon.svg': favicon,
    'favicon.ico': await ico(),
    'apple-touch-icon.png': await png(app, 180),
    'icons/pjevo.svg': app,
    'icons/pjevo-1024.png': await png(app, 1024),
    'icons/pjevo-192.png': await png(rounded, 192),
    'icons/pjevo-512.png': await png(rounded, 512),
    'icons/pjevo-maskable-512.png': await png(app, 512),
  }
  for (const [file, contents] of Object.entries(files)) {
    fs.writeFileSync(path.join(root, file), contents)
  }
}

exportIcons().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
