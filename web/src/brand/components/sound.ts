// A small original 24-second loop, split on a shared sample clock.
// Serve ordinary WAV buffers so the product's decoder and mixer do the work.
export const duration = 24
const rate = 16000
const tau = 2 * Math.PI
const stems = ['lead', 'backing', 'instrumental', 'doubles'] as const
export const soundURL = (part: (typeof stems)[number]) => 'data:audio/wav,' + part

export function sound(url: string) {
  const part = stems.find((name) => url === soundURL(name))
  if (!part) return new Response(null, { status: 404 })
  const size = duration * rate * 2
  const wav = new ArrayBuffer(44 + size)
  const view = new DataView(wav)
  function text(offset: number, value: string) {
    new Uint8Array(wav, offset, value.length).set(new TextEncoder().encode(value))
  }
  text(0, 'RIFF')
  view.setUint32(4, size + 36, true)
  text(8, 'WAVEfmt ')
  view.setUint32(16, 16, true)
  view.setUint16(20, 1, true)
  view.setUint16(22, 1, true)
  view.setUint32(24, rate, true)
  view.setUint32(28, rate * 2, true)
  view.setUint16(32, 2, true)
  view.setUint16(34, 16, true)
  text(36, 'data')
  view.setUint32(40, size, true)
  const samples = new Int16Array(wav, 44)
  function note(start: number, length: number, midi: number, gain: number) {
    const pitch = 440 * 2 ** ((midi - 69) / 12)
    const offset = Math.round(start * rate)
    for (let i = 0; i < length * rate && i + offset < samples.length; i++) {
      const t = i / rate
      const env = Math.min(t * 25, 1, (length - t) * 8) * Math.exp(-1.3 * t)
      const phase = tau * pitch * t
      samples[offset + i] += Math.round(
        32767 * gain * env * (Math.sin(phase) + 0.17 * Math.sin(2 * phase)),
      )
    }
  }
  const chords = [
    [48, 52, 55],
    [45, 48, 52],
    [41, 45, 48],
    [43, 47, 50],
  ]
  for (let bar = 0; bar < 12; bar++) {
    const chord = chords[bar % 4]
    const at = bar * 2
    if (part === 'instrumental') {
      note(at, 1.9, chord[0] - 12, 0.15)
      for (let j = 0; j < 4; j++) note(at + j * 0.5, 0.48, chord[[0, 2, 1, 2][j]], 0.08)
    } else if (bar >= 3) {
      if (part === 'backing') {
        note(at, 1.9, chord[1], 0.083)
        note(at, 1.9, chord[2], 0.062)
      } else {
        const shift = part === 'doubles'
        for (const [j, key] of [2, 1, 0, 1].entries())
          note(
            at + 0.5 * j + (shift ? 0.035 : 0),
            0.46,
            chord[key] + (bar % 4 < 2 ? 12 : 7) + (shift ? 0.09 : 0),
            shift ? 0.056 : 0.18,
          )
      }
    }
  }
  return new Response(wav, { headers: { 'Content-Type': 'audio/wav' } })
}
