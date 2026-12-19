import type { Parts } from './lyricParts'

const lowest = 52
const highest = 1200
const maxFrames = 96

type Reading = { hz: number; power: number }

// McLeod's normalized square difference function. Compare the repeating
// waveform, not just its loudest harmonic. Work at roughly 10 kHz so this
// can also run on live microphone frames without allocating an FFT plan.
function measure(frame: Float32Array, sampleRate: number): Reading | undefined {
  if (!Number.isFinite(sampleRate) || sampleRate < 4000) return
  const stride = Math.max(1, Math.floor(sampleRate / 9000))
  const rate = sampleRate / stride
  const size = Math.floor(Math.min(frame.length / stride, rate * 0.095))
  if (size < rate * 0.035) return

  // Average before decimation, remove DC and soften unvoiced high frequencies.
  const wave = new Float32Array(size)
  let pos = frame.length - size * stride
  let sum = 0
  for (let i = 0; i < size; i++) {
    let value = 0
    for (let j = 0; j < stride; j++) value += frame[pos++]
    wave[i] = value / stride
    sum += wave[i]
  }
  const mean = sum / size
  let previous = wave[0]
  let energy = 0
  let peak = 0
  for (let i = 0; i < size; i++) {
    const current = wave[i]
    const value = (previous + 2 * current + (wave[i + 1] ?? current)) / 4 - mean
    previous = current
    wave[i] = value
    energy += value * value
    peak = Math.max(peak, value * value)
  }
  const power = energy / size
  if (!(power > 0.002 ** 2) || peak > 70 * power) return

  // Require at least two periods. Normalizing by the energy of the two
  // overlapping slices tolerates changes in loudness within a syllable.
  const limit = Math.min(Math.floor(size / 2), Math.ceil(rate / lowest) + 1)
  const similarity = new Float32Array(limit + 1)
  let overlap = 2 * energy
  for (let lag = 1; lag <= limit; lag++) {
    let dot = 0
    for (let j = lag; j < size; j++) dot += wave[j] * wave[j - lag]
    overlap -= wave[lag - 1] ** 2 + wave[size - lag] ** 2
    similarity[lag] = (2 * dot) / overlap
  }

  // Skip the peak around zero. Interpolate each remaining positive peak
  // before comparing its strength, especially important for short periods.
  const peaks: { lag: number; score: number }[] = []
  let strongest = 0
  let crossed = false
  for (let i = 1; i < limit; i++) {
    const y = similarity[i]
    if (y < 0) crossed = true
    if (!crossed || y < 0.6) continue
    const a = similarity[i - 1]
    const b = similarity[i + 1]
    if (a >= y || b > y) continue
    const offset = (a - b) / (2 * (a + b - 2 * y))
    const score = y + ((b - a) * offset) / 4
    strongest = Math.max(strongest, score)
    peaks.push({ lag: i + offset, score })
  }
  if (strongest < 0.68) return
  // The first strong peak avoids mistaking two or three periods for one.
  const period = peaks.find((p) => p.score >= 0.94 * strongest)
  if (!period) return
  const hz = rate / period.lag
  if (hz >= lowest && hz <= highest) return { hz, power }
}

/** Fundamental of a short mono PCM frame, or undefined when it isn't clearly pitched. */
export function pitchHz(frame: Float32Array, sampleRate: number): number | undefined {
  return measure(frame, sampleRate)?.hz
}

function medianPitch(readings: Reading[], attempts: number): number | null {
  if (!readings.length) return null
  // Ignore low-level separation residue and judge pitch spread in musical
  // intervals. Reject a split register where the median could lie in a gap.
  readings.sort((a, b) => b.power - a.power)
  const floor = readings[Math.floor(readings.length * 0.15)].power / 100
  const notes = readings
    .filter((r) => r.power >= floor)
    .map((r) => Math.log2(r.hz))
    .sort((a, b) => a - b)
  const n = notes.length
  if (n < Math.max(4, attempts * 0.1)) return null
  const center = (notes[Math.floor((n - 1) / 2)] + notes[Math.floor(n / 2)]) / 2
  if (notes.filter((note) => Math.abs(note - center) <= 5 / 12).length < n * 0.6) return null
  return 2 ** center
}

/** Start offsets for 60 ms mono frames, grouped by singer - 1. */
export function pitchFrames(
  sampleCount: number,
  sampleRate: number,
  parts: Parts,
): number[][] {
  const size = Math.round(sampleRate * 0.06)
  return Array.from({ length: parts.count }, (_, index) => {
    if (!Number.isFinite(sampleRate) || sampleRate < 4000) return []
    // Treat complete non-overlapping frames across all of this singer's turns
    // as one timeline. Sample across it without scanning or copying the song.
    const spans: { start: number; count: number }[] = []
    let total = 0
    for (const segment of parts.segments) {
      if (segment.singer !== index + 1) continue
      const start = Math.max(0, Math.ceil(segment.start * sampleRate))
      const end = Math.min(sampleCount, Math.floor(segment.end * sampleRate))
      const count = Math.floor((end - start) / size)
      if (!(count > 0)) continue
      spans.push({ start: start + Math.floor((end - start - count * size) / 2), count })
      total += count
    }
    const attempts = Math.min(total, maxFrames)
    const offsets: number[] = []
    let span = 0
    let base = 0
    for (let i = 0; i < attempts; i++) {
      // Vary the position within each stratum to avoid sampling the same
      // point in a rhythmic phrase on every beat.
      const offset = 0.2 + ((i * 0.618) % 1) * 0.6
      const slot = Math.floor(((i + offset) * total) / attempts)
      while (slot >= base + spans[span].count) {
        base += spans[span].count
        span++
      }
      offsets.push(spans[span].start + (slot - base) * size)
    }
    return offsets
  })
}

/** Offsets refer to samples, including when frames were packed for a worker. */
export function framePitches(
  samples: Float32Array,
  sampleRate: number,
  offsets: number[][],
): (number | null)[] {
  const size = Math.round(sampleRate * 0.06)
  return offsets.map((starts) => {
    const readings: Reading[] = []
    for (const start of starts) {
      if (!Number.isInteger(start) || start < 0 || start + size > samples.length) continue
      const reading = measure(samples.subarray(start, start + size), sampleRate)
      if (reading) readings.push(reading)
    }
    return medianPitch(readings, starts.length)
  })
}

/** Median pitch in Hz at index singer - 1. Only inspect frames inside that part. */
export function partPitches(
  samples: Float32Array,
  sampleRate: number,
  parts: Parts,
): (number | null)[] {
  return framePitches(samples, sampleRate, pitchFrames(samples.length, sampleRate, parts))
}
