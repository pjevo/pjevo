// Driver for opus_overlap.py. The experiment operates on temporary synthetic
// files only. No app build, live service, or external media is involved.
import assert from 'node:assert/strict'
import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const [, , root, browserName] = process.argv

// Inject exactly this code into the browser as well as running it in Node.
// Every section must independently reconstruct the byte-identical Ogg file.
function remuxer() {
  const table = new Uint32Array(256)
  for (let n = 0; n < 256; n++) {
    let v = n << 24
    for (let bit = 0; bit < 8; bit++) v = (v << 1) ^ (v < 0 ? 0x04c11db7 : 0)
    table[n] = v
  }
  return (raw, header, frames) => {
    const view = new DataView(header.buffer, header.byteOffset, header.length)
    const delay = view.getUint16(38, true)
    const serial = view.getUint32(14, true)
    const packets = Math.ceil((frames + delay) / 960)
    const lengths = new Uint16Array(packets)
    const pages = []
    let segments = 0
    let scan = 0
    for (let p = 0; p < packets; p++) {
      let bytes = 0
      do {
        if (scan >= raw.length || bytes > 1275) throw Error('Invalid packet')
        bytes += raw[scan++]
      } while (raw[scan - 1] === 255)
      if (!bytes || bytes > 1275 || scan + bytes > raw.length) throw Error('Bad length')
      lengths[p] = bytes
      scan += bytes
      const laces = 1 + Math.floor(bytes / 255)
      // Reconstruct either the compact two-page policy (16-byte tags) or
      // the original 40-packet pages for a checkout with the older encoder.
      if (header.length === 91 ? segments + laces > 255 : p && p % 40 === 0) {
        pages.push(p)
        segments = 0
      }
      segments += laces
    }
    if (header.length === 91 && !pages.length && packets > 1) pages.push(Math.floor(packets / 2))
    pages.push(packets)
    const length = header.length + raw.length + 27 * pages.length
    const output = new Uint8Array(length)
    const fields = new DataView(output.buffer)
    output.set(header)
    let target = header.length
    let at = 0
    for (const [seq, end] of pages.entries()) {
      const n = seq === 0 ? 0 : pages[seq - 1]
      const first = target
      const last = end === packets
      fields.setUint32(first, 0x4f676753) // OggS
      output[first + 5] = last ? 4 : 0
      fields.setUint32(first + 6, last ? frames + delay : end * 960, true)
      fields.setUint32(first + 14, serial, true)
      fields.setUint32(first + 18, seq + 2, true)
      target += 27
      for (let p = n; p < end; p++) {
        let remaining = lengths[p]
        while (remaining >= 255) {
          output[target++] = 255
          remaining -= 255
        }
        output[target++] = remaining
      }
      output[first + 26] = target - first - 27
      for (let p = n; p < end; p++) {
        const size = lengths[p]
        at += 1 + Math.floor(size / 255)
        output.set(raw.subarray(at, at + size), target)
        at += size
        target += size
      }
      let crc = 0
      for (let i = first; i < target; i++) crc = (crc << 8) ^ table[(crc >>> 24) ^ output[i]]
      fields.setUint32(first + 22, crc, true)
    }
    if (at !== raw.length || target !== length) throw Error('Trailing bytes')
    return output
  }
}

const remux = remuxer()
const files = new Map()
const requests = []
const open = (path) => readFileSync(join(root, path))
const boundary = i => i ? 72000 + (i - 1) * 192000 : 0
let checked = 0, cached = 0
for (const song of readdirSync(root).sort()) {
  const [v1, candidate] = ['v1', 'candidate'].map(k => JSON.parse(open(song + '/' + k + '.json')))
  for (const tier of ['low', 'high']) {
    const path = '/' + song + '/' + tier
    const old = open(path.slice(1) + '.v1')
    const data = open(path.slice(1) + '.candidate')
    if (song === 'song' && browserName) {
      files.set(path + '.v1', old)
      files.set(path + '.candidate', data)
    }
    let oldEnd = 0, newEnd = 0, sequentialBytes = 0
    for (const [slot, entry] of Object.entries(candidate[tier])) {
      const original = v1[tier][slot]
      assert.equal(entry.offset, newEnd)
      assert.equal(original.offset, oldEnd)
      const header = Buffer.from(entry.header, 'base64')
      let previous = Buffer.alloc(0)
      for (const [i, size] of entry.sizes.entries()) {
        const start = newEnd
        const length = size + entry.tail[i]
        const raw = data.subarray(start, start + length)
        const frames = Math.min(v1.frames, boundary(i + 1) + 960) - Math.max(0, boundary(i) - 3840)
        const reference = old.subarray(oldEnd, oldEnd + original.sizes[i])
        const reconstructed = remux(raw, header, frames)
        if (Buffer.compare(reconstructed, reference) !== 0) {
          const first = reconstructed.findIndex((b, p) => b !== reference[p])
          const context = arr => Buffer.from(arr.subarray(Math.max(0, first - 24), first + 12)).toString('hex')
          throw Error([song, slot, tier, i, first, context(reconstructed), context(reference)].join(' '))
        }
        checked++
        // If a *matching* predecessor has already arrived, request only the
        // suffix. This optimization must be abandoned on any switch or seek.
        const suffix = data.subarray(start + previous.length, start + length)
        assert.ok(Buffer.concat([previous, suffix]).equals(raw))
        sequentialBytes += suffix.length
        cached += previous.length
        previous = raw.subarray(size)
        if (song === 'song') requests.push({
          path, slot, i, start, length, oldStart: oldEnd, oldLength: reference.length, frames, header: entry.header,
        })
        oldEnd += reference.length
        newEnd += size
      }
    }
    assert.equal(newEnd, data.length)
    assert.equal(sequentialBytes, data.length)
    assert.equal(oldEnd, old.length)
  }
}

async function browserRun() {
  const source = process.env.PLAYWRIGHT
    ? pathToFileURL(process.env.PLAYWRIGHT) : new URL('../web/node_modules/playwright/index.mjs', import.meta.url)
  const playwright = await import(source.href)
  const browser = await playwright[browserName].launch({ headless: true })
  let ranges = 0
  try {
    const page = await browser.newPage()
    // Intercept the request completely. Only local fetch-to-decode overhead
    // is measured. Playwright transport times are excluded from CPU timings.
    await page.route('**/*', route => {
      const req = route.request()
      const url = new URL(req.url())
      if (url.origin !== 'https://overlap.invalid') return route.abort()
      if (url.pathname === '/') return route.fulfill({
        contentType: 'text/html', body: '<!doctype html><title>Local test</title>',
        headers: { 'Cross-Origin-Opener-Policy': 'same-origin', 'Cross-Origin-Embedder-Policy': 'require-corp' },
      })
      const data = files.get(url.pathname)
      const match = /^bytes=(\d+)-(\d+)$/.exec(req.headers().range)
      if (!data || !match) return route.abort()
      const start = Number(match[1]), end = Number(match[2])
      assert.ok(start >= 0 && end >= start && end < data.length)
      ranges++
      return route.fulfill({
        status: 206, body: data.subarray(start, end + 1),
        headers: { 'Content-Range': 'bytes ' + start + '-' + end + '/' + data.length, 'Cache-Control': 'no-store' },
      })
    })
    await page.goto('https://overlap.invalid/')
    await page.addScriptTag({ content: 'window.remux = (' + remuxer.toString() + ')()' })
    // Mix slots and tiers and jump non-sequentially to avoid accidental state.
    const windows = requests.filter(r => r.i < 2 || r.i % Math.ceil(requests.length / 96) === 0)
    let seed = 937
    for (let i = windows.length - 1; i > 0; i--) {
      seed = Math.imul(seed, 1664525) + 1013904223 >>> 0
      const j = seed % (i + 1)
      ;[windows[i], windows[j]] = [windows[j], windows[i]]
    }
    const contiguous = requests.filter(r => r.slot === 'karaoke' && r.i < 3)
    const measurements = await page.evaluate(async ({ jobs, contiguous }) => {
      const ctx = new OfflineAudioContext(2, 1, 48000)
      const groups = {}
      let verified = 0
      const now = () => performance.now()
      const log = (key, value) => (groups[key] ??= []).push(value)
      async function get(url, start, size) {
        const res = await fetch(url, { headers: { Range: 'bytes=' + start + '-' + (start + size - 1) } })
        const data = new Uint8Array(await res.arrayBuffer())
        if (res.status !== 206 || data.length !== size) throw Error('Invalid range')
        return data
      }
      // Alternate decoder order. Warm up on one pair before logging timings.
      for (const [j, job] of [jobs[0], ...jobs].entries()) {
        const { path, i, frames, header } = job
        const style = i === 0 ? 'opening' : 'later'
        const [v1, packetBytes] = await Promise.all([
          get(path + '.v1', job.oldStart, job.oldLength), get(path + '.candidate', job.start, job.length),
        ])
        const heads = Uint8Array.from(atob(header), c => c.charCodeAt(0))
        const audio = []
        for (const candidate of j % 2 ? [true, false] : [false, true]) {
          const start = now()
          const ogg = candidate ? window.remux(packetBytes, heads, frames) : v1
          const muxed = now()
          const buffer = await ctx.decodeAudioData(ogg.buffer)
          const stop = now()
          if (buffer.length !== frames || buffer.sampleRate !== 48000 || buffer.numberOfChannels !== 2)
            throw Error('Decode shape mismatch for ' + JSON.stringify(job))
          if (j) {
            if (candidate) log(style + 'Remux', muxed - start)
            log(style + (candidate ? 'RemuxAndDecode' : 'Decode'), stop - start)
          }
          audio.push(buffer)
        }
        for (let ch = 0; ch < 2; ch++) {
          const [a, b] = audio.map(buf => {
            const pcm = buf.getChannelData(ch)
            return new Uint32Array(pcm.buffer, pcm.byteOffset, pcm.length)
          })
          for (let f = 0; f < frames; f++) if (a[f] !== b[f]) throw Error('PCM differs at ' + f)
        }
        if (j) verified += frames * 2
      }
      // Check real single-suffix fetches too. The prior bytes apply only if
      // the same asset, slot and exact predecessor were already fetched.
      const reused = {}
      let prior
      for (const job of contiguous) {
        const { path, slot, i, start, length, frames } = job
        let overlap = new Uint8Array()
        if (prior?.path === path && prior.slot === slot && prior.i + 1 === i)
          overlap = prior.raw.subarray(start - prior.start)
        const size = length - overlap.length
        const raw = new Uint8Array(length)
        raw.set(overlap)
        if (size) raw.set(await get(path + '.candidate', start + overlap.length, size), overlap.length)
        const v1 = await get(path + '.v1', job.oldStart, job.oldLength)
        const ogg = window.remux(raw, Uint8Array.from(atob(job.header), c => c.charCodeAt(0)), frames)
        if (ogg.length !== v1.length || ogg.some((value, k) => value !== v1[k])) throw Error('Suffix mismatch')
        reused[path] = (reused[path] || 0) + overlap.length
        prior = { path, slot, i, start, raw }
      }
      const timing = Object.fromEntries(Object.entries(groups).map(([k, values]) => {
        values.sort((a, b) => a - b)
        const q = p => +values[Math.ceil(p * values.length) - 1].toFixed(3)
        return [k, { n: values.length, median: q(.5), p95: q(.95) }]
      }))
      return { equalPcmSamples: verified, firstThreeOverlapReused: reused, ms: timing }
    }, { jobs: windows, contiguous })
    assert.equal(ranges, 2 * (windows.length + contiguous.length + 1))
    return { name: browserName, version: browser.version(), rangeRequestsIncludingWarmup: ranges, ...measurements }
  } finally {
    await browser.close()
  }
}

const browser = browserName ? await browserRun() : undefined
console.log(JSON.stringify({ byteIdenticalOggSections: checked, cachedOverlapBytesIncludingEdges: cached, browser }))
