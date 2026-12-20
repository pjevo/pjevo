import { maxTimingMs, timingStepMs } from './party.ts'

// Both buffers start at the same party time. The two sweeps go in opposite
// directions. Unequal gaps identify each pulse even when the TV is so late
// that it sounds after the phone's next pulse.
const starts = { phone: [0, 480, 1340], stage: [165, 805, 1900] }
type Role = keyof typeof starts
const duration = 0.05

function sweep(role: Role, rate: number) {
  const wave = new Float32Array(Math.round(rate * duration))
  const [from, to] = role === 'phone' ? [700, 2300] : [2300, 700]
  for (let i = 0; i < wave.length; i++) {
    const t = i / rate
    const fade = Math.min(1, t / 0.005, (duration - t) / 0.005)
    const cycles = t * (from + (to - from) * t / (2 * duration))
    wave[i] = Math.sin(2 * Math.PI * cycles) * (0.5 - 0.5 * Math.cos(Math.PI * fade))
  }
  return wave
}

export function checkTones(role: Role, rate: number) {
  const wave = sweep(role, rate)
  const end = Math.max(...starts.stage, ...starts.phone)
  const samples = new Float32Array(Math.round(rate * end / 1000) + wave.length)
  for (const ms of starts[role]) samples.set(wave, Math.round(ms * rate / 1000))
  return samples
}

type Peak = { at: number; strength: number }

// Normalized cross-correlation tolerates mic gain changes and the phone
// being much louder than the TV. Keep the matched amplitude too, so a faint
// but otherwise clean reflection doesn't win over the direct sound.
function pulses(samples: Float32Array, rate: number, role: Role) {
  const wave = sweep(role, rate)
  const power = wave.reduce((sum, v) => sum + v * v, 0)
  const n = wave.length
  const peaks: Peak[] = []
  let energy = 0
  for (let i = 0; i < samples.length; i++) {
    energy += samples[i] ** 2
    if (i >= n) energy -= samples[i - n] ** 2
    if (i < n - 1 || energy < n * 1e-8) continue
    const start = i - n + 1
    let dot = 0
    for (let j = 0; j < n; j++) dot += samples[start + j] * wave[j]
    const similarity = Math.abs(dot) / Math.sqrt(energy * power)
    if (similarity < 0.3) continue
    const at = start * 1000 / rate
    const strength = similarity * Math.abs(dot)
    const last = peaks.at(-1)
    if (!last || at - last.at > 5) peaks.push({ at, strength })
    else if (strength > last.strength) peaks[peaks.length - 1] = { at, strength }
  }
  return peaks
}

function arrival(samples: Float32Array, rate: number, role: Role) {
  const peaks = pulses(samples, rate, role)
  const candidates: Peak[] = []
  for (const peak of peaks) {
    for (const offset of starts[role]) {
      const start = peak.at - offset
      const times: number[] = []
      const strengths: number[] = []
      for (const ms of starts[role]) {
        const found = peaks.find((p) => Math.abs(p.at - start - ms) <= 5)
        if (!found) continue
        times.push(found.at - ms)
        strengths.push(found.strength)
      }
      if (times.length < 2 || Math.max(...times) - Math.min(...times) > 5) continue
      const at = times.reduce((sum, t) => sum + t, 0) / times.length
      // Compare the two clearest pulses. Another output can mask the third.
      strengths.sort((a, b) => b - a)
      candidates.push({ at, strength: strengths[0] + strengths[1] })
    }
  }
  const best = candidates.sort((a, b) => b.strength - a.strength)[0]
  if (!best || candidates.some((p) => Math.abs(p.at - best.at) > 5 && p.strength > best.strength * 0.7))
    return null
  const missing = starts[role].find((ms) => !peaks.some((p) => Math.abs(p.at - best.at - ms) <= 5))
  return { at: best.at, missing }
}

/** Raw TV minus phone arrival, in ms. The shared input latency cancels. */
export function measureSound(samples: Float32Array, rate: number): number | null {
  if (!Number.isFinite(rate) || rate < 6000 || samples.length < rate * duration) return null
  // The useful band ends at 2.3 kHz. Average before decimation to keep
  // several seconds of matching inexpensive even for a 96 kHz input.
  const stride = Math.max(1, Math.round(rate / 7000))
  const input = new Float32Array(Math.floor(samples.length / stride))
  for (let i = 0; i < input.length; i++) {
    let sum = 0
    for (let j = 0; j < stride; j++) sum += samples[i * stride + j]
    if (!Number.isFinite(sum)) return null
    input[i] = sum / stride
  }
  const phone = arrival(input, rate / stride, 'phone')
  const stage = arrival(input, rate / stride, 'stage')
  if (!phone || !stage) return null
  // One pulse may be masked by a louder sweep from the other device.
  // Otherwise all three have to agree or the result is unsafe to apply.
  const difference = stage.at - phone.at
  const p = phone.missing
  const s = stage.missing
  if (p !== undefined && s !== undefined) return null
  if (p !== undefined && !starts.stage.some((ms) => Math.abs(difference + ms - p) < duration * 1000)) return null
  if (s !== undefined && !starts.phone.some((ms) => Math.abs(difference + s - ms) < duration * 1000)) return null
  return difference
}

/** Sound timing is positive for later playback. Tones omit both user offsets. */
export function calibratedSound(stageSoundMs: number, differenceMs: number): number | null {
  const ms = stageSoundMs + differenceMs
  if (!Number.isFinite(ms) || Math.abs(ms) > maxTimingMs) return null
  return Math.round(ms / timingStepMs) * timingStepMs || 0
}
