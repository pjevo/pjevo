import assert from 'node:assert/strict'
import { test } from 'node:test'
import { checkEndPadding } from '../src/opusSection.ts'

// Stereo Opus silence with 312 samples of pre-skip. The final Ogg page
// contains one or two 20 ms packets and an exact end granule.
const headers =
  'T2dnUwACAAAAAAAAAABQYteKAAAAAMT+NSsBE09wdXNIZWFkAQI4AYC7AAAAAABPZ2dTAAAAAAAAAAAAAFBi14oBAAAA1ldC3AEQT3B1c1RhZ3MAAAAAAAAAAA=='
const tails = {
  480: 'T2dnUwAEGAMAAAAAAABQYteKAgAAAA7O38wBA/z//g==',
  960: 'T2dnUwAE+AQAAAAAAABQYteKAgAAAJ1S6TICAwP8//78//4=',
  1607: 'T2dnUwAEfwcAAAAAAABQYteKAgAAAAT/G1kCAwP8//78//4=',
  1608: 'T2dnUwAEgAcAAAAAAABQYteKAgAAAO19Y00CAwP8//78//4=',
}
function section(frames) {
  const file = Buffer.concat([
    Buffer.from(headers, 'base64'),
    Buffer.from(tails[frames], 'base64'),
  ])
  return { frames, bytes: Uint8Array.from(file).buffer }
}

test('single-page recovery rejects an unexplained overrun or inconsistent timing', () => {
  const data = section(960)
  assert.throws(() => checkEndPadding(data, 1273), /Invalid Opus padding/)
  assert.throws(() => checkEndPadding({ ...data, frames: 959 }, 1272), /Invalid Opus duration/)
  const extra = new Uint8Array(data.bytes.byteLength + 1)
  extra.set(new Uint8Array(data.bytes))
  assert.throws(() => checkEndPadding({ ...data, bytes: extra.buffer }, 1272))
})

test('WASM decodes exact single-page tails and rejects a mismatched index', async (t) => {
  let result
  globalThis.self = {
    postMessage(data, options) {
      result = structuredClone(data, options)
    },
  }
  t.after(() => delete globalThis.self)
  await import('../src/opusWorker.ts')
  async function decode(data) {
    result = undefined
    await self.onmessage({ data })
    return result
  }

  assert.equal(await decode({ ...section(960), frames: 959 }), null)
  assert.equal(await decode({ ...section(960), frames: 1300 }), null)
  // Includes a single packet, a full pre-skip overrun, one extra sample
  // and a packet-aligned end. Only actual end padding may be removed.
  for (const frames of [480, 960, 1607, 1608]) {
    const channels = await decode(section(frames))
    assert.deepEqual(
      channels.map((c) => c.length),
      [frames, frames],
    )
  }
})
