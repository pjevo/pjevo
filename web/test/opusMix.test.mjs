import { test } from 'node:test'
import assert from 'node:assert/strict'
import { layout, opusChannels, sameLayout, sectionEnd } from '../src/opusMix.ts'
import {
  canPlayRecording,
  initialReviewMix,
  preparing,
  reviewSources,
} from '../src/reviewAudio.ts'
import { bufferedRanges, partRoute } from '../src/partRouting.ts'
import { audioBlock } from '../src/audioStream.ts'

const slots = (levels, count = 4) => layout(count, levels, null).slots.filter(Boolean)

function manifest(...slots) {
  const index = Object.fromEntries(slots.map((slot) => [slot, {}]))
  return { low: index, high: index }
}

test('mixer controls come from parts available at both Opus qualities', () => {
  const parts = ['original', 'karaoke', 'guide', 'lead', 'backing', 'instrumental']
  const split = manifest(...parts, 'harmony', 'doubles')
  assert.equal(opusChannels(manifest('original')), 1)
  assert.equal(opusChannels(manifest(...parts)), 3)
  assert.equal(opusChannels(split), 4)
  assert.equal(opusChannels({ ...split, low: manifest(...parts).low }), 3)
})

test('review Recording always selects a true source, never the repaired multi-part preset', () => {
  const opus = manifest('original', 'karaoke', 'guide', 'lead', 'backing', 'instrumental')
  const recording = manifest('original')
  const mixes = reviewSources({ audio: {}, opus, recording })
  assert.deepEqual(mixes.Recording, [{ manifest: recording, slot: 'original' }])
  assert.deepEqual(mixes.Karaoke, [{ manifest: opus, slot: 'karaoke' }])
  assert.equal(reviewSources({ audio: {}, opus }).Recording, undefined)
  assert.deepEqual(reviewSources({ audio: {}, opus: recording }).Recording, mixes.Recording)
  const audio = {
    original: 'recording.flac',
    instrumental: 'band.flac',
    backing: 'vocals.flac',
  }
  assert.deepEqual(reviewSources({ audio, opus }).Recording, ['recording.flac'])
  assert.deepEqual(reviewSources({ audio }).Karaoke, ['band.flac', 'vocals.flac'])
})

test('preparation gates only source recording URLs, even when a stale URL is present', () => {
  const opus = manifest('original', 'karaoke', 'lead', 'backing', 'instrumental')
  const recording = manifest('original')
  const snapshot = { audio: { original: 'legacy.flac' }, opus, recording }
  for (const status of ['queued', 'processing', 'failed']) {
    const mixes = reviewSources(snapshot, status)
    assert.equal(preparing(status), status !== 'failed')
    assert.equal(canPlayRecording(status), false)
    assert.equal(mixes.Recording, undefined)
    assert.equal(mixes.Lead[0].slot, 'lead')
    assert.equal(initialReviewMix('wrong_words', mixes), 'Recording')
    assert.equal(initialReviewMix('artifacts', mixes), 'Karaoke')
    assert.equal(initialReviewMix('wrong_part', mixes), 'Lead')
    assert.equal(initialReviewMix('backing', mixes), 'Backing')
  }
  for (const status of ['ready', undefined]) {
    assert.equal(preparing(status), false)
    assert.equal(canPlayRecording(status), true)
    assert.equal(reviewSources(snapshot, status).Recording[0].manifest, recording)
  }
  const single = reviewSources({ audio: {}, opus: recording }, 'ready')
  assert.equal(initialReviewMix('wrong_part', single), 'Recording')
})

test('preset renders replace their parts, including legacy three-channel mixes', () => {
  for (const [lead, preset] of [
    [0, 'karaoke'],
    [25, 'guide'],
    [100, 'original'],
  ]) {
    assert.deepEqual(slots([lead, 100, 100, 100]), [preset])
    assert.deepEqual(slots([lead, 100, 100, 0], 3), [preset])
  }
  assert.deepEqual(slots([0, 0, 100, 0]), ['instrumental'])
  assert.deepEqual(slots([0, 0, 0, 0]), [])
  assert.deepEqual(slots([0, 0, 0, 0], 1), ['original'])
})

test('custom faders reuse audible parts and separate doubles only for unequal levels', () => {
  assert.deepEqual(slots([5, 80, 40, 80]), ['lead', 'backing', 'instrumental'])
  assert.deepEqual(slots([0, 80, 0, 15]), ['harmony', 'doubles'])
  assert.deepEqual(slots([0, 0, 0, 55]), ['doubles'])
  assert.deepEqual(slots([0, 80, 0, 0]), ['harmony'])
  const first = layout(4, [12, 34, 56, 78], null)
  assert.ok(sameLayout(first, layout(4, [15, 35, 57, 79], null)))
  assert.ok(!sameLayout(first, layout(4, [0, 35, 57, 79], null)))
  assert.ok(!sameLayout(first, layout(4, [15, 35, 57, 35], null)))
})

test('a custom lead rides over Karaoke at unity without duplicating any backing vocals', () => {
  for (const count of [3, 4]) {
    const mix = (lead) => layout(count, [lead, 100, 100, count === 3 ? 0 : 100], null)
    for (const level of [1, 24, 26, 50, 99]) {
      // The positions matter for both fader gain and voice matching.
      assert.deepEqual(mix(level).slots, ['lead', undefined, 'karaoke', undefined].slice(0, count))
      assert.ok(sameLayout(mix(level), mix(45)))
      for (const preset of [0, 25, 100]) assert.ok(!sameLayout(mix(level), mix(preset)))
    }
  }
  assert.deepEqual(slots([45, 99, 100, 99]), ['lead', 'backing', 'instrumental'])
  assert.deepEqual(slots([45, 100, 99, 100]), ['lead', 'backing', 'instrumental'])
  assert.deepEqual(slots([45, 100, 100, 99]), ['lead', 'harmony', 'instrumental', 'doubles'])
  assert.deepEqual(slots([45, 99, 100, 100]), ['lead', 'harmony', 'instrumental', 'doubles'])
  assert.deepEqual(slots([45, 100, 100], 1), ['original'])
})

test('solo and guide cues retain their vocal channel even with a zero fader', () => {
  const segments = [
    { start: 1, end: 3, singer: 1 },
    { start: 3, end: 6, singer: 2, ensemble: true },
  ]
  const route = (singer, mode) => partRoute({ count: 2, segments }, { singer, mode })
  const lead = layout(4, [0, 100, 100, 100], route(1, 'sing'))
  const ensemble = layout(4, [0, 0, 0, 0], route(2, 'solo'))
  assert.deepEqual(lead.slots.filter(Boolean), ['lead', 'backing', 'instrumental'])
  for (const singer of [1, 2]) {
    const custom = layout(4, [45, 100, 100, 100], route(singer, 'sing'))
    assert.deepEqual(custom.slots.filter(Boolean), ['lead', 'backing', 'instrumental'])
  }
  assert.deepEqual(ensemble.slots.filter(Boolean), ['backing'])
  assert.ok(!sameLayout(lead, layout(4, [0, 100, 100, 100], null)))
})

test('buffered bar counts rendered audio once and leaves intentional silence blank', () => {
  const block = (start, clips) => ({
    ...audioBlock(start, start + 4, clips),
    completeMix: true,
  })
  const mix = [25, 100, 100, 100]
  const parts = [
    block(0, [null, null, {}, null]),
    block(4, [{}, {}, {}, null]),
    block(8, [null, null, null, null]),
  ]
  assert.deepEqual(bufferedRanges(parts, mix, null), [{ start: 0, end: 8 }])
})

test('seeks return to the section grid and avoid scheduling tiny opening slivers', () => {
  assert.equal(sectionEnd(0, 20), 1.5)
  assert.equal(sectionEnd(1.5, 20), 5.5)
  assert.equal(sectionEnd(4.5, 20), 5.5)
  assert.equal(sectionEnd(5.49, 20), 9.5)
  assert.equal(sectionEnd(18.5, 20), 20)
})
