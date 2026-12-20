declare module 'opus-encdec/dist/libopus-decoder.js' {
  const libopus: unknown
  export default libopus
}

declare module 'opus-encdec/src/oggOpusDecoder.js' {
  export class OggOpusDecoder {
    constructor(options: { rawOpus: true; numberOfChannels: 2 }, libopus: unknown)
    decodeRaw(packet: Uint8Array, output: (interleaved: Float32Array) => void): void
    destroy(): void
  }
}
