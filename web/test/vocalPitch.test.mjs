import assert from 'node:assert/strict'
import { test } from 'node:test'
import { framePitches, partPitches, pitchFrames, pitchHz } from '../src/vocalPitch.ts'

const tone = (hz, rate = 44100, seconds = 0.06, amplitude = 0.15) =>
  Float32Array.from(
    { length: Math.round(rate * seconds) },
    (_, i) => amplitude * Math.sin((i * hz * 2 * Math.PI) / rate + 0.42),
  )
const close = (actual, expected, cents = 15) => {
  assert.ok(actual > 0, `Expected a pitch near ${expected} Hz, got ${actual}`)
  assert.ok(
    Math.abs(1200 * Math.log2(actual / expected)) < cents,
    `Expected ${expected} Hz, got ${actual} Hz`,
  )
}
function noise() {
  let state = 83127
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0
    return state / 2147483648 - 1
  }
}

test('interpolates low and high notes across microphone and decoded track rates', () => {
  for (const rate of [8000, 16000, 22050, 44100, 48000, 96000]) {
    for (const hz of [55, 82.41, 146.83, 261.63, 440, 659.25, 880, 1046.5]) {
      for (const duration of [0.04, 0.09]) close(pitchHz(tone(hz, rate, duration), rate), hz)
    }
  }
})

test('finds the fundamental when the higher harmonics are much louder', () => {
  const rate = 48000
  const rand = noise()
  const hz = 123.47
  for (const level of [0.05, 0]) {
    const frame = Float32Array.from({ length: 4096 }, (_, i) => {
      const phase = (2 * Math.PI * hz * i) / rate
      return (
        0.24 + level * Math.sin(phase) +
        0.4 * Math.cos(phase * 2) + 0.18 * Math.sin(phase * 3) + 0.06 * rand()
      )
    })
    const before = frame.slice()
    close(pitchHz(frame, rate), hz)
    assert.deepEqual(frame, before)
  }
})

test('silence, DC, unvoiced noise, transients and invalid frames have no pitch', () => {
  const rand = noise()
  const frame = new Float32Array(4096)
  assert.equal(pitchHz(frame, 44100), undefined)
  frame[2000] = 0.8
  assert.equal(pitchHz(frame, 44100), undefined)
  frame.fill(0.35)
  assert.equal(pitchHz(frame, 44100), undefined)
  for (let i = 0; i < 10; i++) {
    assert.equal(pitchHz(Float32Array.from(frame, rand), 44100), undefined)
  }
  assert.equal(pitchHz(tone(220, 44100, 0.06, 0.0001), 44100), undefined)
  assert.equal(pitchHz(tone(220, 44100, 0.009), 44100), undefined)
  assert.equal(pitchHz(tone(220), 0), undefined)
  assert.equal(pitchHz(tone(220), NaN), undefined)
  const corrupt = tone(220)
  corrupt[200] = NaN
  assert.equal(pitchHz(corrupt, 44100), undefined)
})

test('a changing sung note with level variation stays in the same register', () => {
  const rate = 48000
  const audio = Float32Array.from({ length: 4096 }, (_, i) => {
    const t = i / rate
    const phase = 2 * Math.PI * 246.94 * t + 0.45 * Math.sin(2 * Math.PI * t * 5)
    return (0.4 + 0.2 * Math.sin(2 * Math.PI * t * 9)) * (Math.sin(phase) + 0.3 * Math.cos(phase * 2))
  })
  close(pitchHz(audio, rate), 246.94, 30)
})

test('aggregation uses the whole part, skips gaps and leaves uncertain parts null', () => {
  const rate = 16000
  const audio = new Float32Array(25 * rate)
  audio.set(tone(880, rate, 1))
  audio.set(tone(330, rate, 3), 1 * rate)
  audio.set(tone(500, rate, 9), 4 * rate) // unassigned
  audio.set(tone(220, rate, 5), 14 * rate)
  audio.set(tone(110, rate, 3), 19 * rate)
  audio.set(tone(550, rate, 0.1), 24 * rate)
  const parts = {
    count: 5,
    segments: [
      { singer: 1, start: 0, end: 1 },
      { singer: 2, start: 1, end: 4 },
      { singer: 3, start: 13, end: 14 },
      { singer: 1, start: 14, end: 19 },
      { singer: 2, start: 19, end: 22 },
      { singer: 5, start: 24, end: 24.1 },
    ],
  }
  const input = structuredClone(parts)
  const result = partPitches(audio, rate, parts)
  close(result[0], 220)
  assert.deepEqual(result.slice(1), [null, null, null, null])
  assert.deepEqual(parts, input)
})

test('tracks separate voices even if the second part comes first', () => {
  const rate = 44100
  const samples = new Float32Array(4 * rate)
  samples.set(tone(346.18, rate, 1.8))
  samples.set(tone(126.31, rate, 1.8), 2 * rate)
  const parts = { count: 2, segments: [
    { start: 0, end: 1.8, singer: 2 },
    { start: 2, end: 4, singer: 1 },
  ] }
  const result = partPitches(samples, rate, parts)
  close(result[0], 126.31)
  close(result[1], 346.18)
  assert.deepEqual(partPitches(samples, rate, { count: 2, segments: [] }), [null, null])
})

test('packing only the selected frames preserves per-part readings', () => {
  const rate = 16000
  const size = Math.round(rate * 0.06)
  const samples = new Float32Array(40 * rate)
  samples.set(tone(164.8, rate, 20))
  samples.set(tone(277.2, rate, 20), 20 * rate)
  const parts = { count: 3, segments: [
    { singer: 1, start: 0, end: 20 },
    { singer: 2, start: 20, end: 40 },
  ] }
  const selected = pitchFrames(samples.length, rate, parts)
  assert.deepEqual(selected.map((group) => group.length), [96, 96, 0])
  const packed = new Float32Array(selected.flat().length * size)
  let next = 0
  const offsets = selected.map((group) => group.map((start) => {
    const offset = next
    packed.set(samples.subarray(start, start + size), offset)
    next += size
    return offset
  }))
  assert.deepEqual(framePitches(packed, rate, offsets), partPitches(samples, rate, parts))
})
