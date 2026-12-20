// A worker has its own global scope. codec-parser uses flatMap at startup.
import 'core-js/actual/array/flat-map'
import CodecParser, { type OggPage } from 'codec-parser'
import libopus from 'opus-encdec/dist/libopus-decoder.js'
import { OggOpusDecoder } from 'opus-encdec/src/oggOpusDecoder.js'

// Each Pjevo section is an independent stereo Ogg file, including its own
// encoder delay and end padding. Keep the same 48 kHz timeline as Web Audio.
function decode(bytes: ArrayBuffer) {
  const parser = new CodecParser<OggPage>('audio/ogg', {
    enableFrameCRC32: false,
    onCodec(codec) {
      if (codec !== 'opus') throw new Error('Expected Opus')
    },
  })
  const pages = parser.parseAll(new Uint8Array(bytes))
  const last = pages[pages.length - 1]
  const header = pages.find((page) => page.codecFrames.length)?.codecFrames[0].header
  if (!header || !('preSkip' in header) || header.channels !== 2 || header.channelMappingFamily !== 0)
    throw new Error('Expected stereo Opus')
  // A short section can have just one audio page. Its final granule still
  // includes pre-skip, even when the parser reports it as the sample count.
  let skip = header.preSkip
  const frames = Number(last.absoluteGranulePosition) - skip
  if (!last.isLastPage || !Number.isSafeInteger(frames) || frames <= 0 || frames > 5 * 48000)
    throw new Error('Invalid Opus duration')
  const left = new Float32Array(frames)
  const right = new Float32Array(frames)
  const decoder = new OggOpusDecoder({ rawOpus: true, numberOfChannels: 2 }, libopus)
  let offset = 0
  try {
    for (const page of pages) {
      for (const { data } of page.codecFrames) {
        // decodeRaw uses a fixed 4000-byte packet buffer.
        if (!data.length || data.length > 4000) throw new Error('Invalid Opus packet')
        decoder.decodeRaw(data, (samples) => {
          if (!samples.length || samples.length > 2 * 5760) throw new Error('Invalid Opus samples')
          const start = Math.min(skip, samples.length / 2)
          skip -= start
          for (let i = 2 * start; i < samples.length && offset < frames; i += 2) {
            left[offset] = samples[i]
            right[offset++] = samples[i + 1]
          }
        })
      }
    }
    if (offset !== frames) throw new Error('Incomplete Opus audio')
    return [left, right]
  } finally {
    decoder.destroy()
  }
}

declare const self: {
  onmessage: (event: MessageEvent<ArrayBuffer>) => void
  postMessage(data: Float32Array[] | null, transfer?: Transferable[]): void
}

self.onmessage = ({ data }) => {
  try {
    const channels = decode(data)
    // Older workers accept the transfer list as an array only.
    self.postMessage(channels, channels.map((channel) => channel.buffer))
  } catch {
    self.postMessage(null)
  }
}
