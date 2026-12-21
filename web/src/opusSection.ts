import CodecParser, { type OggPage } from 'codec-parser'

export type Section = { bytes: ArrayBuffer; frames: number }

// Each section is its own Ogg stream. The end granule includes the encoder
// delay, whereas the requested frame count (including any overlap) does not.
export function parseSection({ bytes, frames }: Section) {
  const parser = new CodecParser<OggPage>('audio/ogg', {
    enableFrameCRC32: false,
    onCodec(codec) {
      if (codec !== 'opus') throw new Error('Expected Opus')
    },
  })
  const pages = parser.parseAll(new Uint8Array(bytes))
  const last = pages[pages.length - 1]
  const header = pages[2]?.codecFrames[0]?.header
  if (
    !header ||
    !('preSkip' in header) ||
    header.channels !== 2 ||
    header.channelMappingFamily !== 0
  )
    throw new Error('Expected stereo Opus')
  const skip = header.preSkip
  if (
    !Number.isSafeInteger(frames) ||
    frames <= 0 ||
    frames > 5 * 48000 ||
    skip >= 960 ||
    !last.isLastPage ||
    Number(last.absoluteGranulePosition) !== frames + skip
  )
    throw new Error('Invalid Opus duration')
  return { pages, skip }
}

// On a single audio page codec-parser 2.5 counts the final granule as
// playable samples, even though libopus already removed pre-skip. Accept
// only this exact overrun, bounded by the padding in the last 20 ms packet.
export function checkEndPadding(section: Section, decoded: number) {
  const { pages, skip } = parseSection(section)
  const packets = pages[2].codecFrames
  const end = section.frames + skip
  if (
    pages.length !== 3 ||
    pages.some(
      (page, i) =>
        page.pageSequenceNumber !== i ||
        page.streamSerialNumber !== pages[0].streamSerialNumber ||
        page.isContinuedPacket ||
        page.isFirstPage !== (i === 0) ||
        page.isLastPage !== (i === 2),
    ) ||
    pages.reduce((sum, page) => sum + page.rawData.length, 0) !== section.bytes.byteLength ||
    packets.some(
      ({ header }) => !('preSkip' in header) || header.frameSize * header.frameCount !== 20,
    ) ||
    packets.length !== Math.ceil(end / 960) ||
    decoded !== Math.min(end, packets.length * 960 - skip)
  )
    throw new Error('Invalid Opus padding')
}
