import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  bufferedRanges,
  needsChannel,
  partRoute,
  routesPart,
  partLevel,
  routeVocal,
} from '../src/partRouting.ts'
import { audioBlock } from '../src/audioStream.ts'

const timeline = {
  count: 2,
  segments: [
    { start: 1, end: 4, singer: 1 },
    { start: 4, end: 8, singer: 2, ensemble: true },
    { start: 9, end: 13, singer: 1 },
    { start: 15, end: 20, singer: 2, ensemble: true },
  ],
}

test('part selection routes to the source vocals and never the instrumental', () => {
  const channels = (singer) =>
    [0, 1, 2, 3].filter((i) => routesPart(partRoute(timeline, { singer, mode: 'solo' }), i))
  assert.deepEqual(channels(1), [0])
  assert.deepEqual(channels(2), [1, 3])
  assert.equal(partRoute(timeline, null), null)
  assert.equal(partRoute(timeline, { singer: 3, mode: 'solo' }), null)
})

test('seek into a recurring ensemble and keep custom backing levels outside its turns', () => {
  const scheduled = []
  const gain = {
    cancelScheduledValues: (t) => scheduled.push(['reset', t]),
    setTargetAtTime: (level, t) => scheduled.push([level, t]),
  }
  const route = partRoute(timeline, { singer: 2, mode: 'sing' })
  routeVocal(gain, route, 30, 6, 40)
  assert.deepEqual(scheduled, [
    ['reset', 30],
    [0, 30],
    [0.4, 32],
    [0, 39],
    [0.4, 44],
  ])
  const lead = partRoute(timeline, { singer: 1, mode: 'sing' })
  assert.equal(partLevel(lead, false, 15), 100)
  assert.equal(partLevel(lead, true, 15), 0)
  const solo = partRoute(timeline, { singer: 2, mode: 'solo' })
  assert.equal(partLevel(solo, true, 40), 100)
  assert.equal(partLevel(solo, false, 40), 0)
})

test('stream only audible channels, including automatic solo and guide handoffs', () => {
  assert.equal(needsChannel(null, 0, 0, 0, 4), false)
  assert.equal(needsChannel(null, 2, 1, 0, 4), true)
  const solo = partRoute(timeline, { singer: 2, mode: 'solo' })
  assert.equal(needsChannel(solo, 1, 0, 0, 4), false)
  assert.equal(needsChannel(solo, 3, 0, 3, 5), true)
  assert.equal(needsChannel(solo, 1, 0, 8, 15), false)
  assert.equal(needsChannel(solo, 1, 0, 14, 16), true)
  const guide = partRoute(timeline, { singer: 1, mode: 'sing' })
  assert.equal(needsChannel(guide, 0, 0, 1, 4), false)
  assert.equal(needsChannel(guide, 0, 0, 3, 5), true)
  const ensemble = partRoute(timeline, { singer: 2, mode: 'sing' })
  assert.equal(needsChannel(ensemble, 1, 0, 1, 6), false)
  assert.equal(needsChannel(ensemble, 3, 10, 4, 8), false)
  assert.equal(needsChannel(ensemble, 3, 10, 4, 9), true)
})

test('buffered ranges join adjacent decoded sections and preserve gaps during an unmute', () => {
  const clip = { start: 20, buffer: {} }
  const first = audioBlock(20, 24, [undefined, clip, clip])
  const blocks = [first, audioBlock(24, 28, [clip, clip, clip])]
  assert.deepEqual(bufferedRanges(blocks, [0, 100, 100], null), [{ start: 20, end: 28 }])
  assert.deepEqual(bufferedRanges(blocks, [0, 0, 0], null), [])
  const guide = [25, 100, 100]
  assert.deepEqual(bufferedRanges(blocks, guide, null), [{ start: 24, end: 28 }])
  first.channels[0].push({ ...clip, from: 21, until: 22 })
  assert.deepEqual(bufferedRanges(blocks, guide, null), [
    { start: 21, end: 22 },
    { start: 24, end: 28 },
  ])
  first.channels[0].push({ ...clip, from: 22, until: 24 })
  assert.deepEqual(bufferedRanges(blocks, guide, null), [{ start: 21, end: 28 }])
})

test('buffered ranges follow singer routing and always include a decoded original', () => {
  const clip = { start: 0, buffer: {} }
  const silent = [0, 0, 0, 0]
  const solo = partRoute(timeline, { singer: 2, mode: 'solo' })
  const blocks = [
    audioBlock(0, 4, [undefined, undefined, undefined, undefined]),
    audioBlock(4, 8, [undefined, clip, undefined, clip]),
  ]
  assert.deepEqual(bufferedRanges(blocks, silent, solo), [{ start: 4, end: 8 }])
  assert.deepEqual(bufferedRanges([audioBlock(0, 4, [clip])], silent, null), [
    { start: 0, end: 4 },
  ])
  assert.deepEqual(bufferedRanges([], silent, null), [])
})
