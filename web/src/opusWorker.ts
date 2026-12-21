import { OggOpusDecoder } from 'ogg-opus-decoder'
import { checkEndPadding, type Section } from './opusSection.ts'

// The caller serializes independent Ogg files. No worker-created Blob scripts
// or remote assets are needed, and PCM is transferred back without copying.
const decoder = new OggOpusDecoder()
self.onmessage = async ({ data }: MessageEvent<Section>) => {
  try {
    await decoder.ready
    const { channelData, samplesDecoded, sampleRate, errors } = await decoder.decodeFile(
      new Uint8Array(data.bytes),
    )
    if (
      errors.length ||
      sampleRate !== 48000 ||
      samplesDecoded < data.frames ||
      channelData.length !== 2 ||
      channelData.some((channel) => channel.length !== samplesDecoded)
    )
      throw new Error('Invalid Opus audio')
    // Recheck the Ogg timing only on overrun. Trim the end in place without
    // copying PCM, fetching another section or running the decoder twice.
    if (samplesDecoded > data.frames) {
      checkEndPadding(data, samplesDecoded)
      for (let i = 0; i < channelData.length; i++)
        channelData[i] = channelData[i].subarray(0, data.frames)
    }
    self.postMessage(channelData, { transfer: channelData.map((channel) => channel.buffer) })
  } catch {
    // Drop any parser or decoder state from a damaged section.
    await decoder.reset().catch(() => {})
    self.postMessage(null)
  }
}
