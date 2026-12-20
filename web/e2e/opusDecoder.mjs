import assert from 'node:assert/strict'
import path from 'node:path'

// Use the same restrictions as the hosted player. Only the dedicated
// decoder worker may compile WebAssembly.
export async function checkDecoder(page, root, force) {
  await page.addInitScript((forced) => {
    if (forced === true) Object.defineProperty(AbortSignal, 'any', { value: undefined })
    window.decoderStats = { workers: 0, native: [], fallback: [], reviews: 0 }
    const stats = window.decoderStats
    const fetch = window.fetch
    window.fetch = (input, init) => {
      if (init?.headers?.get?.('X-Pjevo-Review')) {
        if (init.cache !== 'no-store') throw new Error('Review audio must stay private')
        stats.reviews++
      }
      return fetch(input, init)
    }
    const decode = BaseAudioContext.prototype.decodeAudioData
    BaseAudioContext.prototype.decodeAudioData = async function (bytes, ...args) {
      if (new DataView(bytes).getUint32(0) !== 0x4f676753)
        return decode.call(this, bytes, ...args)
      if (forced === true) throw new DOMException('No native Opus decoder', 'EncodingError')
      const start = performance.now()
      const audio = await decode.call(this, bytes, ...args)
      if (forced === 'first' && audio.length > 960) {
        // The small probe passed but this decoder returns an incorrect
        // sample count. Its input has already been detached.
        return { length: audio.length - 1, numberOfChannels: 2, sampleRate: 48000 }
      }
      stats.native.push(performance.now() - start)
      return audio
    }
    window.Worker = class extends Worker {
      constructor(url, options) {
        super(url, options)
        if (!String(url).includes('opusWorker-')) return
        stats.workers++
        const post = this.postMessage.bind(this)
        this.postMessage = (...args) => {
          const start = performance.now()
          this.addEventListener(
            'message',
            () => stats.fallback.push(performance.now() - start),
            { once: true },
          )
          post(...args)
        }
      }
    }
  }, force)
  await page.route('**/assets/opusWorker-*.js', (route) =>
    route.fulfill({
      path: path.join(root, new URL(route.request().url()).pathname),
      headers: {
        'Content-Security-Policy': "default-src 'none'; script-src 'self' 'wasm-unsafe-eval'",
      },
    }),
  )
  return async (review = false) => {
    const stats = await page.evaluate(() => window.decoderStats)
    assert.equal(stats.workers, force ? 1 : 0)
    if (review) assert.ok(stats.reviews > 0)
    if (force === 'first') assert.equal(stats.native.length, 1)
    const [probe, ...times] = force ? stats.fallback : stats.native
    assert.ok(times.length > 0)
    const avg = times.reduce((a, b) => a + b) / times.length
    console.log(
      force ? 'WASM' : 'native',
      'probe ms',
      probe.toFixed(1),
      'mean section ms',
      avg.toFixed(1),
    )
  }
}

export const pageCSP = {
  'Content-Security-Policy':
    "default-src 'self'; style-src 'self' 'unsafe-inline'; font-src 'self' data:; img-src 'self' data:; media-src 'self' blob:; object-src 'none'; frame-ancestors 'none'",
}
