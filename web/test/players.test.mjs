import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  alternating,
  changeColor,
  matchVoices,
  playerLabels,
  resizePlayers,
  reverseParts,
  loadPlayers,
  savePlayers,
} from '../src/players.ts'

const duet = {
  enabled: true,
  names: ['Ana', 'Leo'],
  colors: [3, 0],
  voices: [238, 'low'],
  owners: [1, 2, 1, 2],
  manual: false,
}

test('adding or removing a player preserves the existing profiles and rotates parts', () => {
  assert.deepEqual(alternating(4, 2), duet.owners)
  const three = resizePlayers(duet, 3)
  assert.deepEqual(three.owners, [1, 2, 3, 1])
  assert.deepEqual(playerLabels(three.names), ['Ana', 'Leo', 'Player 3'])
  assert.deepEqual(three.colors, [3, 0, 1])
  assert.deepEqual(three.voices, [238, 'low', 'any'])
  assert.deepEqual(resizePlayers(three, 2), duet)
})

test('custom assignments survive a resize except when their owner leaves', () => {
  const custom = { ...duet, manual: true, owners: [2, 1, 2, 1] }
  const three = resizePlayers(custom, 3)
  assert.deepEqual(three.owners, custom.owners)
  const two = resizePlayers({ ...three, owners: [2, 1, 3, 1] }, 2)
  assert.deepEqual(two.owners, [2, 1, 1, 1])
})

test('names and colors stay distinguishable', () => {
  assert.deepEqual(playerLabels([' Ana ', 'Ana', ' ']), ['Ana 1', 'Ana 2', 'Player 3'])
  assert.deepEqual(changeColor(duet.colors, 0, 0), [0, 3])
  assert.deepEqual(changeColor(duet.colors, 1, 4), [3, 4])
})

test('swap changes only the assignments and is reversible', () => {
  const manual = { ...duet, manual: true, owners: [1, 1, 2, 1] }
  const flipped = reverseParts(manual)
  assert.deepEqual(flipped, { ...manual, owners: [2, 2, 1, 2] })
  assert.deepEqual(reverseParts(flipped), manual)
})

test('match lower and higher parts, with numeric, manual, or missing preferences', () => {
  assert.deepEqual(matchVoices(['high', 'low'], [120, 270]), [2, 1])
  assert.deepEqual(matchVoices([136, 240], [255, 120, 190, 115]), [2, 1, 2, 1])
  assert.deepEqual(matchVoices(['any', 'high'], [250, 110]), [2, 1])
  assert.deepEqual(matchVoices(['any', 'any'], [245, 125]), [1, 2])
  assert.deepEqual(matchVoices(['low', 'high'], [155.4, 155.3]), [1, 2])
  assert.deepEqual(matchVoices([250, 105], [null, null, null]), [1, 2, 1])
  assert.deepEqual(matchVoices([220, 120, 320], [null, 330, 125]), [1, 3, 2])
})

function storageFor(t) {
  const values = new Map()
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'localStorage')
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: {
      get length() {
        return values.size
      },
      key: (i) => [...values.keys()][i],
      getItem: values.get.bind(values),
      setItem: values.set.bind(values),
      removeItem: values.delete.bind(values),
    },
  })
  t.after(() => {
    if (descriptor) Object.defineProperty(globalThis, 'localStorage', descriptor)
    else delete globalThis.localStorage
  })
  return values
}

test('the roster follows the queue while manual overrides belong to one recording', (t) => {
  storageFor(t)
  const swapped = reverseParts(duet)
  savePlayers('a', swapped)
  assert.deepEqual(loadPlayers('a', 4), swapped)
  const b = loadPlayers('b', 2)
  assert.deepEqual(b, { ...duet, owners: [1, 2] })
  savePlayers('b', { ...b, names: ['Mia', 'Leo'] })
  assert.deepEqual(loadPlayers('a', 4), { ...swapped, names: ['Mia', 'Leo'] })
  assert.equal(loadPlayers('a', 3).manual, false)
  savePlayers('a', duet)
  assert.equal(loadPlayers('a', 4).manual, false)
  savePlayers('a', { ...swapped, owners: [1, 2, 3, 4] })
  assert.equal(loadPlayers('a', 4).manual, false)
})

test('a short song keeps the full roster for later songs', (t) => {
  storageFor(t)
  const team = resizePlayers(duet, 4)
  savePlayers('a', team)
  const short = loadPlayers('b', 2)
  assert.deepEqual(short.names, team.names)
  savePlayers('b', reverseParts(short))
  assert.deepEqual(loadPlayers('c', 4), team)
})

test('existing enabled per-song settings seed the shared roster and retain the split', (t) => {
  const values = storageFor(t)
  values.set(
    'pjevo.players.a',
    JSON.stringify({ enabled: true, names: duet.names, owners: [2, 2, 1, 1] }),
  )
  const next = loadPlayers('b', 2)
  assert.deepEqual(next.names, duet.names)
  assert.equal(next.enabled, true)
  assert.deepEqual(next.colors, [0, 1])
  assert.deepEqual(next.voices, ['any', 'any'])
  assert.deepEqual(loadPlayers('a', 4).owners, [2, 2, 1, 1])
})
