import test from 'node:test'
import assert from 'node:assert/strict'
import { Calibrations, identifyOutput } from '../src/calibration.ts'

function output(deviceId, groupId, label = 'Speaker') {
  return { kind: 'audiooutput', deviceId, groupId, label }
}

test('match the default output to its stable sink ID without persisting group IDs', () => {
  const enumerate = (group) => [
    { ...output('mic', group), kind: 'audioinput' },
    output('default', group, 'Default speaker'), output('another', 'other'), output('headset', group),
  ]
  const sink = identifyOutput('', enumerate('first'))
  assert.equal(identifyOutput('headset', enumerate('second')).key, sink.key)
  assert.equal(identifyOutput('headset', []).key, sink.key)
  assert.equal(identifyOutput('', enumerate('third')).key, sink.key)
  assert.notEqual(identifyOutput('another', enumerate('first')).key, sink.key)
  assert.notEqual(identifyOutput('', [output('default', '', 'A')]).key,
    identifyOutput('', [output('default', '', 'B')]).key)
  assert.equal(identifyOutput('', []).key, 'system')
})

function storage(t, legacy) {
  const prev = Object.getOwnPropertyDescriptor(globalThis, 'localStorage')
  const store = new Map([['pjevo.partyAdvance', legacy]])
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true, value: {
      getItem: key => store.get(key) ?? null,
      setItem: (key, value) => store.set(key, value),
    },
  })
  t.after(() => {
    if (prev) Object.defineProperty(globalThis, 'localStorage', prev)
    else delete globalThis.localStorage
  })
  return store
}

test('legacy value migrates once and new pairings never inherit the last used delay', t => {
  storage(t, '180')
  const a = new Calibrations()
  const speaker = a.select('system').profile
  a.migrate(speaker, 'TV1')
  assert.equal(a.read(speaker, 'TV1'), 180)
  assert.equal(a.read(speaker, 'TV2'), undefined)
  assert.equal(a.read(speaker, 'main'), undefined)
  const headset = a.select('system', 'bluetooth').profile
  assert.notEqual(headset.id, speaker.id)
  assert.equal(a.read(headset, 'TV1'), undefined)
  a.save(headset, 'TV1', -70)
  a.save(headset, 'TV2', 20)
  a.save(headset, 'main', 40)
  const b = new Calibrations()
  const restored = b.select('system')
  assert.equal(restored.mode, 'bluetooth')
  assert.equal(restored.profile.id, headset.id)
  assert.equal(b.read(restored.profile, 'TV1'), -70)
  assert.equal(b.read(restored.profile, 'TV2'), 20)
  assert.equal(b.read(restored.profile, 'main'), 40)
  assert.equal(b.read(b.select('system', 'auto').profile, 'TV1'), 180)
  assert.equal(b.read(b.select('id:other').profile, 'TV1'), undefined)
})

test('reset and bad values cannot affect any other pairing', t => {
  storage(t, '99999')
  const memory = new Calibrations()
  const { profile } = memory.select('system')
  assert.equal(memory.read(profile, 'A'), undefined)
  memory.save(profile, 'A', 50)
  memory.save(profile, 'B', -90)
  memory.save(profile, 'A', Infinity)
  assert.equal(memory.read(profile, 'A'), 50)
  memory.save(profile, 'A', 0)
  assert.equal(memory.read(profile, 'A'), 0)
  assert.equal(memory.read(profile, 'B'), -90)
})
