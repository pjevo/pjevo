import assert from 'node:assert/strict'
import test from 'node:test'
import { coverAccent } from '../src/coverAccent.ts'

const solid = (r, g, b, a = 255) => [r, g, b, a]
const sample = (...pixels) => coverAccent(new Uint8ClampedArray(pixels.flat()))
const channels = (color) => color.match(/[0-9a-f]{2}/g).map((c) => parseInt(c, 16))
const light = (color) =>
  channels(color).reduce((y, c, i) => {
    const v = c / 255
    return (
      y +
      [0.2126, 0.7152, 0.0722][i] * (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4)
    )
  }, 0)

test('missing pixels and transparent artwork leave the brand fallback in control', () => {
  assert.equal(sample(), undefined)
  assert.equal(sample(solid(250, 44, 22, 0)), undefined)
})
test('greyscale artwork produces a visible silver, independent of brightness', () => {
  const silver = sample(solid(0, 0, 0))
  assert.equal(silver, sample(solid(255, 255, 255)))
  const rgb = channels(silver)
  assert.ok(Math.max(...rgb) - Math.min(...rgb) < 40)
})
test('dark colors, lettering, and hues on either side of red are handled together', () => {
  const [r, g, b] = channels(
    sample(
      solid(0, 0, 0),
      solid(254, 254, 254),
      solid(150, 0, 9),
      solid(140, 12, 0),
      solid(0, 230, 58),
    ),
  )
  assert.ok(r > g + 40 && r > b + 40)
  const [red, green, blue] = channels(sample(solid(12, 21, 73)))
  assert.ok(blue > red + 30 && blue > green + 30)
})
test('the accent stays readable against dark icons and bright areas of the dimmed stage', () => {
  for (let r = 0; r <= 255; r += 17)
    for (let g = 0; g <= 255; g += 17)
      for (let b = 0; b <= 255; b += 17) {
        const color = sample(solid(r, g, b))
        const y = light(color)
        assert.ok((y + 0.05) / (light('#111111') + 0.05) > 9, color)
        assert.ok((y + 0.05) / (light('#484848') + 0.05) >= 4.5, color)
        assert.ok(y < 0.62, color)
      }
})
