import { t } from './i18n.ts'
// Names, colors and pitch preferences travel with the group. Only deliberate
// changes to who sings which part belong to an individual recording.
export type Voice = 'any' | 'low' | 'high' | number
type Roster = {
  enabled: boolean
  names: string[]
  colors: number[]
  voices: Voice[]
}
export type PlayerSetup = Roster & {
  owners: number[] // part index -> one-based player number
  manual: boolean
}

export const NAME_LIMIT = 14
export const colorNames = ['Lime', 'Sky', 'Peach', 'Lavender', 'Rose', 'Gold'] as const
const rosterKey = 'pjevo.roster'
const songPrefix = 'pjevo.players.'

export function alternating(partCount: number, playerCount: number) {
  return Array.from({ length: partCount }, (_, i) => (i % playerCount) + 1)
}

export function resizePlayers(setup: PlayerSetup, count: number): PlayerSetup {
  const { names, owners, voices, colors, manual } = setup
  const indices = Array.from({ length: count }, (_, i) => i)
  const available = colorNames.map((_, i) => i).filter((i) => !colors.includes(i))
  const split = alternating(owners.length, count)
  return {
    ...setup,
    names: indices.map((i) => names[i] ?? ''),
    colors: indices.map((i) => colors[i] ?? available.shift()!),
    voices: indices.map((i) => voices[i] ?? 'any'),
    owners: manual ? owners.map((owner, i) => (owner <= count ? owner : split[i])) : split,
  }
}

export function changeColor(colors: number[], index: number, color: number) {
  // Choosing a color already in use exchanges swatches, keeping them distinct.
  return colors.map((c, i) => (i === index ? color : c === color ? colors[index] : c))
}

export function reverseParts(setup: PlayerSetup): PlayerSetup {
  const used = [...new Set(setup.owners)].sort((a, b) => a - b)
  const order = used.length > 1 ? used : setup.names.map((_, i) => i + 1)
  const owners = setup.owners.map((n) => order[order.length - 1 - order.indexOf(n)])
  return { ...setup, owners, manual: true }
}

export function playerLabels(names: string[]) {
  const labels = names.map((value, i) => value.trim() || t('Player {number}', { number: i + 1 }))
  return labels.map((label, i) =>
    labels.indexOf(label) === labels.lastIndexOf(label) ? label : label + ' ' + (i + 1),
  )
}

// Compare relative pitch on a log scale. Low/high are preference anchors,
// not hard thresholds. Leave each player within one part of an equal split.
export function matchVoices(voices: Voice[], pitches: (number | null)[]) {
  const refs = voices.map((v) =>
    v === 'low' ? 135 : v === 'high' ? 240 : v === 'any' ? null : v,
  )
  const count = voices.length
  const defaults = alternating(pitches.length, count)
  const known = pitches.filter((n): n is number => n !== null)
  // A single usable measurement or less than a semitone between parts
  // offers little evidence for changing the usual rotation.
  if (
    new Set(refs).size < 2 ||
    known.length < 2 ||
    12 * Math.log2(Math.max(...known) / Math.min(...known)) < 1
  )
    return defaults
  const min = Math.floor(pitches.length / count)
  const max = Math.ceil(pitches.length / count)
  const costs = pitches.map((hz, part) =>
    refs.map((ref, i) => {
      const distance = hz && ref ? 12 * Math.log2(hz / ref) : 0
      return distance ** 2 + (defaults[part] === i + 1 ? 0 : 1)
    }),
  )
  // At most six detected parts. Search balanced splits, favoring the normal
  // rotation where pitch information doesn't distinguish the players.
  const usage = voices.map(() => 0)
  const owners: number[] = []
  let best = defaults
  let bestCost = Infinity
  function visit(index: number, cost: number) {
    if (cost >= bestCost) return
    if (index === pitches.length) {
      if (usage.some((n) => n < min)) return
      best = owners.slice()
      bestCost = cost
      return
    }
    for (let i = 0; i < count; i++) {
      if (usage[i] >= max) continue
      owners[index] = i + 1
      usage[i]++
      visit(index + 1, cost + costs[index][i])
      usage[i]--
    }
  }
  visit(0, 0)
  return best
}

function rosterFrom(value: unknown): Roster | undefined {
  if (!value || typeof value !== 'object') return
  const { enabled, names, colors, voices } = value as Roster
  if (
    typeof enabled !== 'boolean' ||
    !Array.isArray(names) ||
    names.length < 2 ||
    names.length > colorNames.length ||
    !names.every((n) => typeof n === 'string' && n.length <= NAME_LIMIT)
  )
    return
  return {
    enabled,
    names,
    colors:
      Array.isArray(colors) &&
      colors.length === names.length &&
      new Set(colors).size === names.length &&
      colors.every((c) => Number.isInteger(c) && c >= 0 && c < colorNames.length)
        ? colors
        : names.map((_, i) => i),
    voices: names.map((_, i) => {
      const v = voices?.[i]
      return v === 'low' || v === 'high' || (typeof v === 'number' && v >= 50 && v <= 1400)
        ? v
        : 'any'
    }),
  }
}
function read(key: string) {
  try {
    return JSON.parse(localStorage.getItem(key) ?? 'null')
  } catch {
    return null
  }
}

export function loadRoster(id?: string): Roster {
  let group = rosterFrom(read(rosterKey))
  // Upgrade a previously enabled per-song setup, even when the next queued
  // song has never been played. Leave existing splits in place.
  if (!group) {
    const current = id ? rosterFrom(read(songPrefix + id)) : undefined
    group = current?.enabled ? current : undefined
    try {
      for (let i = 0; !group && i < localStorage.length; i++) {
        const key = localStorage.key(i)
        if (!key?.startsWith(songPrefix)) continue
        const old = rosterFrom(read(key))
        if (old?.enabled) group = old
      }
      group ??= current
      if (group) localStorage.setItem(rosterKey, JSON.stringify(group))
    } catch {
      /* Private browsing */
    }
  }
  return group ?? { enabled: false, names: ['', ''], colors: [0, 1], voices: ['any', 'any'] }
}

export function loadPlayers(id: string, partCount: number): PlayerSetup {
  const group = loadRoster(id)
  const saved = read(songPrefix + id)
  const count = group.names.length
  const split = alternating(partCount, count)
  const owners = saved?.owners
  const manual =
    Array.isArray(owners) &&
    owners.length === partCount &&
    owners.every((n) => Number.isInteger(n) && n >= 1 && n <= count) &&
    (saved.manual === true || owners.some((n, i) => n !== split[i]))
  return { ...group, manual, owners: manual ? owners : split }
}

export function resolvePlayers(setup: PlayerSetup, pitches?: (number | null)[]) {
  if (setup.manual || !pitches || pitches.length !== setup.owners.length) return setup
  return { ...setup, owners: matchVoices(setup.voices, pitches) }
}

export function savePlayers(id: string, setup: PlayerSetup) {
  const { owners, manual, ...group } = setup
  try {
    localStorage.setItem(rosterKey, JSON.stringify(group))
    if (manual) localStorage.setItem(songPrefix + id, JSON.stringify({ owners, manual }))
    else localStorage.removeItem(songPrefix + id)
  } catch {
    /* The current session can still use the in-memory assignment. */
  }
}
