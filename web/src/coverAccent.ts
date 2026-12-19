// Sample the square crop shown on the player. A cluster of similar hues
// survives compression and shadows without averaging opposing colors to grey.
const bins = 24
const step = 360 / bins
const clamp = (x: number) => Math.max(0, Math.min(1, x))

function linear(c: number) {
  return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4
}

function luminance([r, g, b]: number[]) {
  return 0.2126 * linear(r) + 0.7152 * linear(g) + 0.0722 * linear(b)
}

// Keep the hue, then find a lightness that works for both dark icons and
// small text on the stage. An upper bound keeps word fills distinct from white.
function tint(hue: number, saturation: number) {
  const channel = (offset: number, light: number) => {
    const k = (offset + hue / 30) % 12
    return (
      light - saturation * Math.min(light, 1 - light) * Math.max(-1, Math.min(k - 3, 9 - k, 1))
    )
  }
  const rgb = (light: number) => [0, 8, 4].map((offset) => channel(offset, light))
  const target = Math.min(0.61, Math.max(0.49, luminance(rgb(0.65))))
  let low = 0.38,
    high = 0.91
  for (let i = 0; i < 10; i++) {
    const mid = (low + high) / 2
    if (luminance(rgb(mid)) < target) low = mid
    else high = mid
  }
  return (
    '#' +
    rgb(high)
      .map((c) =>
        Math.round(c * 255)
          .toString(16)
          .padStart(2, '0'),
      )
      .join('')
  )
}

export function coverAccent(pixels: Uint8ClampedArray): string | undefined {
  const palette = Array.from({ length: bins }, () => ({ weight: 0, hue: 0, vivid: 0 }))
  let opaque = 0
  for (let i = 0; i + 3 < pixels.length; i += 4) {
    if (pixels[i + 3] < 128) continue
    opaque++
    const r = pixels[i],
      g = pixels[i + 1],
      b = pixels[i + 2]
    const max = Math.max(r, g, b),
      min = Math.min(r, g, b)
    const delta = max - min
    // Ignore white lettering, black letterboxing, and neutral JPEG noise.
    if (delta < 12 || max < 26) continue
    const sector =
      max === r ? (g - b) / delta : max === g ? 2 + (b - r) / delta : 4 + (r - g) / delta
    const hue = (360 + 60 * sector) % 360
    const strength = clamp((delta - 10) / 125)
    const weight = strength * (0.25 + (0.75 * delta) / max)
    const center = Math.round(hue / step)
    // Split votes across adjacent bins, including the red seam at 360°.
    for (let j = center - 1; j <= center + 1; j++) {
      const diff = hue - step * j
      const amount = weight * (1 - Math.abs(diff) / (2 * step)) ** 2
      const bin = palette[(j + bins) % bins]
      bin.weight += amount
      bin.hue += amount * diff
      bin.vivid += amount * strength
    }
  }
  if (!opaque) return undefined
  const best = palette.reduce((a, b) => (b.weight > a.weight ? b : a))
  // Actual monochrome art gets a cool silver. Absent art uses the brand accent.
  if (best.weight < opaque * 0.003) return tint(210, 0.22)
  const hue = (360 + step * palette.indexOf(best) + best.hue / best.weight) % 360
  // A tiny colored logo on a nearly monochrome cover warrants a softer tint.
  const presence = clamp(best.weight / (opaque * 0.012))
  const chroma = Math.sqrt((best.vivid / best.weight) * presence)
  return tint(hue, 0.32 + 0.63 * chroma)
}

const cache = new Map<string, string>()
export function sampleCover(image: HTMLImageElement) {
  if (cache.has(image.src)) return cache.get(image.src)
  try {
    const side = Math.min(image.naturalWidth, image.naturalHeight)
    if (!side) return
    const canvas = document.createElement('canvas')
    canvas.width = canvas.height = 48
    const ctx = canvas.getContext('2d')
    if (!ctx) return
    ctx.drawImage(
      image,
      (image.naturalWidth - side) / 2,
      (image.naturalHeight - side) / 2,
      side,
      side,
      0,
      0,
      48,
      48,
    )
    const color = coverAccent(ctx.getImageData(0, 0, 48, 48).data)
    if (color) {
      if (cache.size >= 128) cache.delete(cache.keys().next().value!)
      cache.set(image.src, color)
    }
    return color
  } catch {
    // A restricted canvas should never prevent playback.
    return undefined
  }
}
