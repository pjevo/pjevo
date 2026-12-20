import assert from 'node:assert/strict'
import { test } from 'node:test'
import { calibratedSound, checkTones, measureSound } from '../src/soundCheck.ts'

// Model both speakers arriving at one microphone. The capture starts at an
// arbitrary time, and the TV's DAC can run at a different rate from the mic.
function recording(rate = 48000, noise = 0) {
  const samples = new Float32Array(Math.round(rate * 6.3))
  let state = 17
  for (let i = 0; noise && i < samples.length; i++) {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0
    samples[i] = (state / 2147483648 - 1) * noise
  }
  function add(role, ms, gain = 0.1, outputRate = rate, from = 0, to = 2) {
    const signal = checkTones(role, outputRate)
    const start = Math.round(ms * rate / 1000)
    for (let i = Math.round(from * rate); i < Math.min(to * rate, samples.length - start); i++) {
      const t = i * outputRate / rate
      const k = Math.floor(t)
      if (k >= signal.length - 1) break
      samples[start + i] += gain * (signal[k] + (signal[k + 1] - signal[k]) * (t - k))
    }
  }
  return { samples, add, measure: () => measureSound(samples, rate) }
}

function close(actual, expected) {
  assert.ok(actual !== null && Math.abs(actual - expected) < 1, `Expected ${expected} ms, got ${actual}`)
}

test('one shared start, short bounded sweeps and no timing ambiguity at large offsets', () => {
  for (const role of ['stage', 'phone']) {
    const signal = checkTones(role, 44100)
    assert.ok(signal.length <= 2.2 * 44100)
    assert.ok(signal.every((n) => Math.abs(n) <= 1))
    assert.ok(signal.filter((n) => n !== 0).length < 0.16 * 44100)
  }
  for (const [rate, delay] of [[8000, 0], [16000, 92], [22050, -234.5], [44100, -1480], [48000, 1490], [96000, 604]]) {
    const mic = recording(rate)
    mic.add('phone', 2813, 0.4)
    mic.add('stage', 2813 + delay, -0.02, 44100)
    close(mic.measure(), delay)
  }
})

test('early, middle or late collisions with a much louder phone leave two identifiable TV sweeps', () => {
  for (const delay of [-165, -325, -560, 315, 535, 1175]) {
    const mic = recording(48000, 0.04)
    mic.add('phone', 2694, 0.9)
    mic.add('stage', 2694 + delay, 0.025)
    close(mic.measure(), delay)
  }
})

test('input latency cancels even with echoes, automatic gain changes and different sample rates', () => {
  for (const lead of [1053, 2838, 3209]) {
    const mic = recording(44100, 0.016)
    mic.add('phone', lead, 0.3)
    mic.add('phone', lead + 14, 0.07)
    mic.add('stage', lead + 78, 0.06, 48000)
    mic.add('stage', lead + 103, 0.025, 48000)
    mic.add('stage', lead + 151, 0.01, 48000)
    for (let i = 0; i < mic.samples.length; i++) mic.samples[i] *= 0.6 + 0.4 * Math.sin(i / 11000)
    close(mic.measure(), 78)
  }
})

test('silence, noise, missing headphones, muted TV and malformed recordings give no correction', () => {
  assert.equal(recording().measure(), null)
  for (const role of ['phone', 'stage']) {
    const mic = recording(44100, 0.015)
    mic.add(role, 2800)
    assert.equal(mic.measure(), null)
  }
  const noisy = recording(48000, 0.2)
  noisy.add('phone', 2800)
  noisy.add('stage', 2830, 0.001)
  assert.equal(noisy.measure(), null)
  const broken = recording()
  broken.add('phone', 2800)
  broken.add('stage', 2980)
  broken.samples[231] = NaN
  assert.equal(broken.measure(), null)
  assert.equal(measureSound(broken.samples, 0), null)
})

test('inconsistent pulse spacing or two competing stage signals prevent calibration', () => {
  const shifted = recording()
  shifted.add('phone', 2800)
  shifted.add('stage', 2900, 0.04, 48000, 0, 1)
  shifted.add('stage', 2940, 0.04, 48000, 1)
  assert.equal(shifted.measure(), null)
  // Even if one of two equally loud responses has a sweep masked by the phone.
  for (const [a, b] of [[2910, 3000], [3072, 3191]]) {
    const competing = recording()
    competing.add('phone', 2800, 0.8)
    competing.add('stage', a)
    competing.add('stage', b)
    assert.equal(competing.measure(), null)
  }
})

test('a late TV delays just this phone and retains the existing shared stage calibration', () => {
  assert.equal(calibratedSound(0, 83), 80)
  assert.equal(calibratedSound(-30, 83), 50)
  assert.equal(calibratedSound(20, -77), -60)
  assert.equal(calibratedSound(30, -34), 0)
  assert.equal(calibratedSound(20, 1480), 1500)
  assert.equal(calibratedSound(-20, -1480), -1500)
  assert.equal(calibratedSound(20, 1482), null)
  assert.equal(calibratedSound(-20, -1482), null)
  assert.equal(calibratedSound(0, NaN), null)
})
