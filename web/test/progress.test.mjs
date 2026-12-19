import assert from 'node:assert/strict'
import { test } from 'node:test'
import { ProgressTrack } from '../src/progress.ts'

test('ETA interpolates but old numbers and new ETA polls cannot keep a stalled job moving', () => {
  const meter = new ProgressTrack()
  meter.report(64, 0, 18)
  assert.equal(meter.read(0.5), 65)
  meter.report(64, 1, 5)
  meter.report(60, 2, 1)
  assert.equal(meter.read(10), 67)
  assert.equal(meter.moving(10), false)
  meter.report(64, 20, 1)
  assert.equal(meter.read(30), 67)
})

test('repair milestones spread each correction across a poll and learn from advances', () => {
  const meter = new ProgressTrack()
  meter.report(30, 0)
  assert.equal(meter.moving(0), false)
  meter.report(42, 2)
  assert.equal(meter.read(2), 30)
  assert.ok(meter.read(2.3) > 30 && meter.read(2.3) < 42)
  assert.ok(meter.read(3) > meter.read(2.3) && meter.read(3) < 42)
  assert.ok(meter.read(3.5) > 42)
  assert.equal(meter.read(5), 45)
  meter.report(43, 6)
  assert.equal(meter.read(6), 45)
  assert.ok(meter.read(6.6) >= 45 && meter.read(6.6) <= 46)
  meter.report(52, 7)
  assert.ok(meter.read(8) > 52)
})

test('a late poll cannot cause a backwards tick or an early 100%', () => {
  const meter = new ProgressTrack()
  meter.report(94, 0, 1, 100, 7)
  assert.ok(meter.read(1) > 94 && meter.read(1) < 99)
  assert.ok(meter.read(1) - meter.read(0.5) < meter.read(0.5) - 94)
  meter.report(95, 1.1, 0.1, 100, 7)
  let latest = meter.read(1.1)
  for (let t = 1.1; t < 5; t += 0.1) {
    assert.ok(meter.read(t) >= latest && meter.read(t) <= 99)
    latest = meter.read(t)
  }
  meter.report(100, 5)
  assert.equal(Math.round(meter.read(5)), 99)
  assert.equal(meter.read(7), 99)
  meter.finish(7)
  assert.equal(meter.read(7.5), 100)
  assert.equal(meter.moving(7.5), false)
})

test('a fast job sweeps through intermediate readings once and holds its confirmed result', () => {
  const meter = new ProgressTrack()
  meter.report(48, 0, 12, 100, 3, 0)
  assert.equal(meter.read(0), 0)
  assert.ok(meter.read(0.2) > 0 && meter.read(0.2) < 48)
  const last = meter.read(0.6)
  meter.finish(0.6)
  assert.equal(meter.read(0.6), last)
  assert.ok(meter.read(0.8) > last && meter.read(0.8) < 100)
  meter.finish(0.9)
  meter.report(77, 1)
  assert.equal(meter.read(1.1), 100)
})

test('a new phase can carry forward the total without carrying over the stage', () => {
  const total = new ProgressTrack()
  total.report(50, 0, 45, 100, 3, 52)
  assert.equal(total.read(0), 52)
  assert.ok(total.read(1) >= 52 && total.read(1) < 53)
  assert.ok(total.read(3.5) > 52 && total.read(3.5) <= 53)
  const download = new ProgressTrack()
  download.report(3, 0, 1, 5)
  assert.equal(download.read(3), 4)
})

test('a late ETA can start interpolation once, without restarting a stalled job', () => {
  const meter = new ProgressTrack()
  meter.report(20, 0)
  assert.equal(meter.moving(0), false)
  meter.report(20, 1, 80)
  assert.equal(meter.read(1), 20)
  assert.ok(meter.read(2) > 20)
  const stopped = meter.read(4)
  for (let t = 4; t < 15; ++t) meter.report(20, t, 80 - t)
  assert.equal(meter.read(15), stopped)
  assert.equal(meter.moving(15), false)
})

test('a phase starting at zero waits for evidence and does not invent a speed', () => {
  const meter = new ProgressTrack()
  meter.report(0, 0, 8)
  assert.equal(meter.read(4), 0)
  const stage = new ProgressTrack()
  stage.report(38, 0, undefined, 100, 7, 0)
  assert.equal(stage.read(0), 0)
  assert.ok(stage.read(1) > 0 && stage.read(1) < 38)
  assert.equal(stage.read(4), 38)
  assert.equal(stage.moving(4), false)
})

test('a worker rate takes precedence over a queue ETA and stays linear between polls', () => {
  const meter = new ProgressTrack()
  meter.report(10, 0, 900, 100, 3, undefined, 5)
  assert.equal(meter.read(1), 15)
  for (let poll = 1; poll <= 6; ++poll) {
    const now = 1.2 * poll
    const prior = meter.read(now)
    // Include a correction for a larger jump after the third poll.
    const value = 10 + poll * 6 + (poll >= 3 ? 5 : 0)
    meter.report(value, now, 900, 100, 3, undefined, 5)
    assert.equal(meter.read(now), prior)
    const expected = (meter.read(now + 1.2) - prior) / 4
    assert.ok(expected > 0)
    for (let frame = 1; frame <= 4; ++frame) {
      const actual = meter.read(now + 0.3 * frame) - prior
      assert.ok(Math.abs(actual - frame * expected) < 1e-6)
    }
  }
})

test('slow fractional rates bridge several integer polls with a bounded forecast', () => {
  const meter = new ProgressTrack()
  meter.report(54, 0, 40, 100, 3, undefined, 0.2)
  for (let t = 1; t <= 5; t++) {
    meter.report(54, t, 40 - t, 100, 3, undefined, 0.2)
    assert.ok(meter.read(t) > meter.read(t - 1))
  }
  assert.equal(meter.read(5), 55)
  assert.equal(meter.moving(10), false)
  assert.equal(meter.read(10), meter.read(3600))
})
