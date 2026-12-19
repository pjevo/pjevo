import type { Details, Line } from './types'

export type Parts = NonNullable<Details['singers']>
export const partColors = ['#c6fa70', '#82dfea', '#fbb67c', '#cdb9ff', '#fd9db5', '#ffc950']
// Inside the shared player view a color can be chosen for each person.
export function partColor(singer: number) {
  return 'var(--player-' + singer + ', ' + partColors[singer - 1] + ')'
}

type Turn = { singer: number; start: number }
export type LyricPart = {
  singer?: number
  next?: Turn
  handoff?: Turn
}

// Keep one text line and one set of word timings through a mid-line entrance.
export function cueAt(cue: LyricPart | undefined, elapsed: number): LyricPart | undefined {
  if (!cue?.handoff) return cue
  return elapsed < cue.handoff.start
    ? { singer: cue.singer, next: cue.handoff }
    : { singer: cue.handoff.singer, next: cue.next }
}

// Two lead voices need a phrase on each side. Count each word only once,
// tolerating a short breath between the audio cut and the next word.
function leadHandoff(words: Line['words'], at: number) {
  if (!words || words.length < 4) return false
  const i = words.findIndex(({ start, end }) => (start + end) / 2 >= at)
  return i >= 2 && words.length - i >= 2 && Math.abs(words[i].start - at) <= 0.35
}

// Credit the voice covering the majority of this line. Count timed words when
// available so a long instrumental pause cannot outweigh the sung portion.
// Segments are ordered and disjoint. Never guess across an unassigned gap.
export function lyricParts(
  lines: Line[],
  parts?: Parts,
  owners?: readonly number[],
): LyricPart[] | undefined {
  if (!parts || parts.count < 2 || !parts.segments.length) return
  const turns = parts.segments
  const owner = (singer: number) => (owners ? owners[singer - 1] : singer)
  let first = 0
  const cues = lines.map((line): LyricPart => {
    const intervals = line.words?.length ? line.words : [line]
    const scores = new Array<number>(parts.count + 1).fill(0)
    let total = 0
    while (first < turns.length && turns[first].end <= line.start) first++
    for (const { start, end } of intervals) {
      if (!(end > start)) continue
      total += end - start
      for (let j = first; j < turns.length && turns[j].start < end; j++) {
        const turn = turns[j]
        scores[turn.singer] += Math.max(
          0,
          Math.min(end, turn.end) - Math.max(start, turn.start),
        )
      }
    }
    // An ensemble can join a sustained note. For lead-to-lead changes require
    // stronger evidence from the words before overriding the line majority.
    const a = turns[first],
      b = turns[first + 1]
    const minSeconds = b?.ensemble ? 1.5 : 2
    if (
      a &&
      b &&
      a.singer !== b.singer &&
      !a.ensemble &&
      a.end === b.start &&
      b.end >= line.end &&
      scores[a.singer] >= minSeconds &&
      scores[b.singer] >= minSeconds &&
      scores[a.singer] + scores[b.singer] > total * 0.9 &&
      (b.ensemble || (a.start <= line.start && leadHandoff(line.words, b.start)))
    ) {
      const singer = owner(a.singer)
      return singer === owner(b.singer)
        ? { singer }
        : { singer, handoff: { singer: owner(b.singer), start: b.start } }
    }
    const winner = scores.findIndex((score) => score > total / 2 + 1e-6)
    // Resolve each detected part before mapping it to a player. Two uncertain
    // parts assigned to one player must not combine into a majority.
    return winner > 0 ? { singer: owner(winner) } : {}
  })

  // Only a change of singer starts a new turn. Neutral lines can show an
  // upcoming handoff without taking a singer or interrupting the current turn.
  let previous: number | undefined
  let pending = 0
  for (let i = 0; i < cues.length; i++) {
    const { singer, handoff } = cues[i]
    if (!singer) continue
    if (singer !== previous) {
      const next = { singer, start: lines[i].start }
      while (pending < i) cues[pending++].next = next
    }
    if (handoff) {
      while (pending < i) cues[pending++].next = handoff
    }
    previous = handoff?.singer ?? singer
  }
  return cues
}
