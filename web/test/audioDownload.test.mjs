import assert from 'node:assert/strict'
import { test } from 'node:test'
import { audioProgress, readAudio } from '../src/audioDownload.ts'

test('download percentage weights the active stems by size and waits for the last stream', () => {
  const lead = { received: 100, total: 100, done: true }
  const band = { received: 60, total: 300, done: false }
  assert.deepEqual(audioProgress([lead, band]), { percent: 40 })
  band.received = 300
  assert.deepEqual(audioProgress([lead, band]), { percent: 99 })
  band.done = true
  assert.deepEqual(audioProgress([lead, band]), { preparing: true })
})

test('missing or encoded sizes show downloaded MB until the actual size is known', async () => {
  for (const headers of [{}, { 'Content-Length': '40000', 'Content-Encoding': 'gzip' }]) {
    const file = { received: 0, total: 0, done: false }
    const other = { received: 50_000, total: 300_000, done: false }
    const updates = []
    const response = new Response(new Uint8Array(200_000), { headers })
    await readAudio(response, file, () => updates.push(audioProgress([file, other])))
    assert.ok(updates.slice(0, -1).every((update) => update.percent === undefined))
    assert.deepEqual(updates.at(-2), { megabytes: 0.2 })
    assert.deepEqual(updates.at(-1), { percent: 50 })
  }
})

test('a single track reports partial bytes and preserves the exact audio for decoding', async () => {
  const file = { received: 0, total: 0, done: false }
  const updates = []
  const stream = new ReadableStream({
    start(controller) {
      controller.enqueue(Uint8Array.of(1, 2))
      controller.enqueue(Uint8Array.of(3, 4, 5))
      controller.close()
    },
  })
  const response = new Response(stream, { headers: { 'Content-Length': '5' } })
  const result = await readAudio(response, file, () => updates.push(audioProgress([file])))
  assert.deepEqual(new Uint8Array(result), Uint8Array.of(1, 2, 3, 4, 5))
  assert.deepEqual(updates, [{ percent: 0 }, { percent: 40 }, { percent: 99 }, { preparing: true }])
})
