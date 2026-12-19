import { test } from 'node:test'
import assert from 'node:assert/strict'
import { cueAt, lyricParts } from '../src/lyricParts.ts'

const line = (start, end) => ({ start, end, text: 'sample' })
const parts = (...segments) => ({
  count: Math.max(...segments.map((t) => t[2])),
  segments: segments.map(([start, end, singer]) => ({ start, end, singer })),
})

test('the standard karaoke treatment stays in place for one part or unknown parts', () => {
  const lines = [line(0, 3)]
  assert.equal(lyricParts(lines), undefined)
  assert.equal(lyricParts(lines, parts([0, 5, 1])), undefined)
})

test('color follows a strict majority, including multiple spans of the same voice', () => {
  const timeline = parts([1, 3, 1], [3, 4, 2], [5, 7, 1])
  const result = lyricParts(
    [line(0, 1), line(1, 7), line(2, 4), line(3, 4), line(4, 4), line(4, 5.5)],
    timeline,
  )
  assert.deepEqual(
    result.map((c) => c.singer),
    [undefined, 1, undefined, 2, undefined, undefined],
  )
})

test('a rest between timed words carries no vote', () => {
  const timeline = parts([0, 1, 1], [1, 8, 2], [8, 9, 1])
  const result = lyricParts([{ ...line(0, 9), words: [line(0, 1), line(8, 9)] }], timeline)
  assert.equal(result[0].singer, 1)
})

test('the upcoming cue counts down to the next part, never the next line of the same part', () => {
  const result = lyricParts(
    [line(0, 1), line(1, 3), line(3, 4), line(4, 5), line(5, 6)],
    parts([0, 3, 1], [4, 5, 2], [5, 6, 1]),
  )
  assert.deepEqual(
    result.map((c) => c.next?.start),
    [4, 4, 4, 5, undefined],
  )
  assert.deepEqual(
    result.map((c) => c.next?.singer),
    [2, 2, 2, 1, undefined],
  )
})

test('CC #4 handoffs use lyric times and keep uncertain phrases neutral', () => {
  const timeline = parts(
    [11.45, 39.03, 1],
    [39.03, 70.43, 2],
    [70.43, 98.02, 3],
    [98.02, 111.6, 2],
    [116.5, 146.38, 4],
    [146.38, 173.05, 2],
  )
  const bounds = [
    6.47, 12.7, 36.74, 40.06, 67.81, 70.93, 97.79, 108.27, 112.84, 114.73, 116.69, 144.69,
    148.81,
  ]
  const cues = lyricParts(
    bounds.slice(1).map((t, i) => line(bounds[i], t)),
    timeline,
  )
  assert.deepEqual(
    cues.map((c) => c.singer),
    [undefined, 1, 1, 2, 2, 3, 2, 2, undefined, undefined, 4, 2],
  )
  assert.deepEqual(cues[4].next, { singer: 3, start: 70.93 })
})

test('four parts can rotate between two players without same-player handoffs', () => {
  const timeline = parts([2, 4, 1], [6, 8, 3], [11, 13, 2], [15, 17, 4], [23, 24, 1])
  const lines = [0, 2, 4, 6, 8, 9, 11, 15, 18, 23, 25].map((t) => line(t, t + 1))
  const owners = Object.freeze([2, 1, 2, 1])
  const before = structuredClone({ timeline, lines })
  const cues = lyricParts(lines, timeline, owners)

  assert.deepEqual(
    cues.map((c) => c.singer),
    [undefined, 2, undefined, 2, undefined, undefined, 1, 1, undefined, 2, undefined],
  )
  assert.deepEqual(cues[0].next, { singer: 2, start: 2 })
  for (const cue of cues.slice(1, 6)) assert.deepEqual(cue.next, { singer: 1, start: 11 })
  for (const cue of cues.slice(6, 9)) assert.deepEqual(cue.next, { singer: 2, start: 23 })
  for (const cue of cues.slice(9)) assert.equal(cue.next, undefined)
  assert.deepEqual({ timeline, lines }, before)
  const raw = lyricParts(lines, timeline)
  assert.deepEqual(raw[1].next, { singer: 3, start: 6 })
  assert.deepEqual(raw[6].next, { singer: 4, start: 15 })
})

test('a neutral line between appearances of the same raw part never cues that part', () => {
  const lines = [0, 1, 2, 3, 4, 5, 6].map((t) => line(t, t + 1))
  const cues = lyricParts(lines, parts([0, 1, 1], [2, 3, 1], [4, 5, 2], [6, 7, 2]))
  for (const cue of cues.slice(0, 4)) assert.deepEqual(cue.next, { singer: 2, start: 4 })
  for (const cue of cues.slice(4)) assert.equal(cue.next, undefined)
  assert.equal(cues[1].singer, undefined)
  assert.equal(cues[5].singer, undefined)
})

test('two parts with one owner cannot pool votes for a tie or a partial line', () => {
  const timeline = parts([0, 1, 1], [1, 2, 2], [4, 5, 1], [5, 6, 2], [8, 10, 3])
  const lines = [line(0, 2), line(4, 7), line(8, 10)]
  const cues = lyricParts(lines, timeline, [1, 1, 2])
  assert.deepEqual(
    cues.map((c) => c.singer),
    [undefined, undefined, 2],
  )
  assert.deepEqual(cues[0].next, { singer: 2, start: 8 })
  assert.deepEqual(cues[1].next, { singer: 2, start: 8 })
})

test('a sustained ensemble entrance within a long line switches on the audio cue', () => {
  const timeline = parts([0, 10, 1], [10, 16, 2], [16, 20, 1])
  timeline.segments[1].ensemble = true
  const lines = [line(1, 4), line(4, 12), line(12, 16), line(16, 19)]
  const cues = lyricParts(lines, timeline)
  const entrance = { singer: 2, start: 10 }
  assert.deepEqual(cues[0].next, entrance)
  assert.deepEqual(cueAt(cues[1], 9.99), { singer: 1, next: entrance })
  assert.deepEqual(cueAt(cues[1], 10), { singer: 2, next: { singer: 1, start: 16 } })
  assert.deepEqual(lyricParts(lines, timeline, [1, 1])[1], { singer: 1 })
  assert.equal(lyricParts([line(8, 10.6)], timeline)[0].handoff, undefined)
  assert.equal(
    lyricParts([{ ...line(4, 12), words: [line(4, 5), line(11, 12)] }], timeline)[0].handoff,
    undefined,
  )
})

test('a timed phrase can pass between leads without changing lines', () => {
  const timeline = parts([89.88, 106.44, 2], [106.44, 147.9, 1], [150, 160, 2])
  const times = [103.61, 104.21, 106.75, 106.85, 107.09, 107.71, 108.57, 108.97, 110.03]
  const words = times.slice(1).map((end, i) => line(times[i], end))
  const lines = [
    line(96.47, 103.61),
    { ...line(103.61, 110.03), words },
    line(112.36, 115.7),
    line(150, 153),
  ]
  const cues = lyricParts(lines, timeline)
  const next = { singer: 1, start: 106.44 }
  assert.deepEqual(cues[0].next, next)
  assert.deepEqual(cueAt(cues[1], 104), { singer: 2, next })
  assert.deepEqual(cueAt(cues[1], 106.44), { singer: 1, next: { singer: 2, start: 150 } })
  assert.deepEqual(lyricParts(lines, timeline, [1, 1])[1], { singer: 1 })
})

test('untimed lines, gaps, held notes and short lead fragments keep the majority rule', () => {
  const timeline = parts([0, 3, 1], [3, 6, 2])
  const cue = (words, turns = timeline) => lyricParts([{ ...line(0, 6), words }], turns)[0]
  const clear = [line(0, 1), line(1, 3), line(3, 5), line(5, 6)]
  assert.deepEqual(cue(), {})
  assert.deepEqual(cue(clear, parts([0, 2.95, 1], [3, 6, 2])), {})
  assert.deepEqual(cue([line(0, 3), line(3, 4), line(4, 5), line(5, 6)]), {})
  assert.deepEqual(cue([line(0, 1), line(1, 4), line(4, 5), line(5, 6)]), {})
  assert.deepEqual(cue([line(0, 1), line(1, 3), line(3, 3.4), line(5, 6)]), { singer: 1 })
})
