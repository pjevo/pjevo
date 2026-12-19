// The library stores native FLAC. Range boundaries are bytes, while the
// transport needs samples. Locate frame headers (RFC 9639 §9.1) so neither
// seeking nor chunk duration depends on a constant bitrate or a seek table.
type Frame = { byte: number; sample: number }
type Read = (start: number, length: number, signal: AbortSignal) => Promise<Uint8Array>

function frameSample(data: Uint8Array, i: number, block: number) {
  if ((data[i + 1] & 0xfe) !== 0xf8 || data[i + 3] & 1) return
  const size = data[i + 2] >> 4
  const rate = data[i + 2] & 15
  if (!size || rate === 15 || data[i + 3] >> 4 > 10 || (data[i + 3] & 14) === 6) return
  // UTF-8-like coded frame number (fixed blocks) or sample number (variable).
  let p = i + 4
  const first = data[p++]
  const n = Math.clz32((~first & 255) << 24)
  if (n === 1 || n > 7) return
  let value = n ? first & (127 >> n) : first
  for (let j = 1; j < n; j++) {
    if ((data[p] & 0xc0) !== 0x80) return
    value = value * 64 + (data[p++] & 63)
  }
  if (size === 6 || size === 7) p += size - 5
  if (rate >= 12) p += rate === 12 ? 1 : 2
  if (p >= data.length) return
  // The sync pattern alone can also occur in compressed audio.
  let crc = 0
  for (let j = i; j < p; j++) {
    crc ^= data[j]
    for (let k = 0; k < 8; k++) crc = ((crc << 1) ^ (crc & 128 ? 7 : 0)) & 255
  }
  if (crc === data[p]) return data[i + 1] & 1 ? value : value * block
}

function join(a: Uint8Array, b: Uint8Array) {
  const bytes = new Uint8Array(a.length + b.length)
  bytes.set(a)
  bytes.set(b, a.length)
  return bytes
}

export class Flac {
  readonly rate: number
  readonly duration: number
  private samples: number
  private block: number
  private header: Uint8Array
  private first: number
  private size: number
  private read: Read
  private bytes: Uint8Array
  private base: number

  constructor(head: Uint8Array, size: number, read: Read) {
    const info = new DataView(head.buffer, head.byteOffset, head.byteLength)
    if (info.getUint32(0) !== 0x664c6143 || (info.getUint32(4) & 0x7fffffff) !== 34)
      throw new Error('Audio unavailable')
    this.rate = info.getUint32(18) >>> 12
    this.samples = info.getUint32(22)
    this.block = info.getUint16(10)
    if (!this.rate || !this.samples || !this.block) throw new Error('Audio unavailable')
    this.duration = this.samples / this.rate
    this.size = size
    this.read = read
    // Keep only STREAMINFO. Tags, padding, seek points and the original
    // whole-stream checksum don't belong in the short file sent to Web Audio.
    this.header = head.slice(0, 42)
    this.header[4] = 128
    this.header.fill(0, 26)
    let pos = 4
    for (;;) {
      const metadata = info.getUint32(pos)
      pos += 4 + (metadata & 0xffffff)
      if (metadata >>> 31) break
    }
    this.first = this.base = pos
    this.bytes = head.slice(pos)
  }

  private frames(base: number, bytes: Uint8Array) {
    const frames: Frame[] = []
    for (let i = bytes.indexOf(255); i >= 0; i = bytes.indexOf(255, i + 1)) {
      const sample = frameSample(bytes, i, this.block)
      if (
        sample !== undefined &&
        sample < this.samples &&
        sample > (frames.at(-1)?.sample ?? -1)
      )
        frames.push({ byte: base + i, sample })
    }
    if (base + bytes.length === this.size)
      frames.push({ byte: this.size, sample: this.samples })
    return frames
  }

  // Interpolate between known sample positions, narrowing the interval even
  // across a long silent passage. Never read through the song to reach a seek.
  private async seek(target: number, to: number, signal: AbortSignal) {
    let low = { byte: this.first, sample: 0 }
    let high = { byte: this.size, sample: this.samples }
    const probe = 64 * 1024
    for (let attempt = 0; attempt < 20; attempt++) {
      // Fall back to bisection if the local compression ratio is extreme.
      const fraction = attempt < 4 ? (target - low.sample) / (high.sample - low.sample) : 0.5
      const guess = low.byte + Math.floor((high.byte - low.byte) * fraction)
      const base = Math.max(low.byte, Math.min(guess - probe / 2, high.byte - probe))
      // For a short live unmute, try to include the first playable second
      // in the first probe. Keep subsequent probes small for variable bitrate.
      const estimate = ((to - target + this.block) * (this.size - this.first)) / this.samples
      const length =
        attempt === 0 && to - target <= this.rate
          ? Math.max(probe, Math.min(192 * 1024, Math.ceil(estimate) + probe / 2))
          : probe
      const bytes = await this.read(base, Math.min(length, this.size - base), signal)
      const frames = this.frames(base, bytes)
      const before = frames.findLast((f) => f.sample <= target)
      const after = frames.find((f) => f.sample > target)
      if (before && (after || target - before.sample <= this.rate)) {
        this.base = base
        this.bytes = bytes
        return
      }
      if (before) low = before
      else if (after) high = after
      else break
    }
    throw new Error('Audio unavailable')
  }

  async section(start: number, end: number, signal: AbortSignal) {
    const from = Math.round(start * this.rate)
    const to = Math.min(this.samples, Math.round(end * this.rate))
    let frames = this.frames(this.base, this.bytes)
    const last = frames.at(-1)
    if (!frames.length || frames[0].sample > from || (last && last.sample + this.rate < from)) {
      await this.seek(from, to, signal)
      frames = this.frames(this.base, this.bytes)
    }
    // Estimate a bounded byte range, then use actual frame positions for
    // the cut. Retain the partial frame and any read-ahead for the next call.
    for (;;) {
      const left = frames.findLast((f) => f.sample <= from)
      const right = frames.find((f) => f.sample >= to)
      if (left && right && right.byte > left.byte) {
        const part = join(
          this.header,
          this.bytes.subarray(left.byte - this.base, right.byte - this.base),
        )
        new DataView(part.buffer).setUint32(22, right.sample - left.sample)
        const keep = frames.findLast((f) => f.sample <= to)!
        this.bytes = this.bytes.slice(keep.byte - this.base)
        this.base = keep.byte
        return {
          bytes: part.buffer,
          start: left.sample / this.rate,
          samples: right.sample - left.sample,
        }
      }
      const next = this.base + this.bytes.length
      if (next >= this.size || this.bytes.length > 4 * 1024 * 1024)
        throw new Error('Audio unavailable')
      // Estimate from nearby frames when possible. A vocal rest and a loud
      // chorus can have very different byte rates. Allow one extra header.
      const recent = frames.at(-1)!
      const average =
        frames.length > 1
          ? (recent.byte - frames[0].byte) / (recent.sample - frames[0].sample)
          : (this.size - this.first) / this.samples
      const estimate =
        recent.byte + Math.ceil((to - recent.sample + this.block) * average) - next
      const length = Math.min(this.size - next, 1024 * 1024, Math.max(32768, estimate))
      const more = await this.read(next, length, signal)
      signal.throwIfAborted()
      this.bytes = join(this.bytes, more)
      frames = this.frames(this.base, this.bytes)
    }
  }
}
