import { OggOpusDecoder } from 'ogg-opus-decoder'

// The caller serializes independent Ogg files. No worker-created Blob scripts
// or remote assets are needed, and PCM is transferred back without copying.
const decoder = new OggOpusDecoder()
self.onmessage = async ({ data }: MessageEvent<ArrayBuffer>) => {
  try {
    await decoder.ready
    const { channelData, samplesDecoded, sampleRate, errors } = await decoder.decodeFile(
      new Uint8Array(data),
    )
    if (
      errors.length ||
      sampleRate !== 48000 ||
      channelData.length !== 2 ||
      channelData.some((channel) => channel.length !== samplesDecoded)
    )
      throw new Error('Invalid Opus audio')
    self.postMessage(channelData, { transfer: channelData.map((channel) => channel.buffer) })
  } catch {
    // Drop any parser or decoder state from a damaged section.
    await decoder.reset().catch(() => {})
    self.postMessage(null)
  }
}
