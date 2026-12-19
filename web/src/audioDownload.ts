export type AudioDownload = { received: number; total: number; done: boolean }
export type AudioProgress = { percent?: number; megabytes?: number; preparing?: boolean }

// Count only the tracks in the current mix. A replacement backing track can
// start while a discarded vocal track is still downloading.
export function audioProgress(files: AudioDownload[]): AudioProgress {
  if (files.every((file) => file.done)) return { preparing: true }
  const received = files.reduce((sum, file) => sum + file.received, 0)
  if (files.some((file) => !file.total || file.received > file.total)) {
    return { megabytes: Math.floor(received / 100_000) / 10 }
  }
  const total = files.reduce((sum, file) => sum + file.total, 0)
  return { percent: Math.min(99, Math.floor((100 * received) / total)) }
}

export async function readAudio(
  response: Response,
  file: AudioDownload,
  update: () => void,
  limit = Infinity,
) {
  if (response.body && typeof TransformStream !== 'undefined') {
    // Content-Length describes the encoded body, while fetch exposes decoded bytes.
    const length = Number(response.headers.get('Content-Length'))
    if (Number.isSafeInteger(length) && length > 0 && !response.headers.has('Content-Encoding'))
      file.total = length
    update()

    // Meter the initial range without keeping a second copy of its bytes.
    const meter = new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        file.received += chunk.byteLength
        if (file.received > limit) throw new Error('Audio unavailable')
        update()
        controller.enqueue(chunk)
      },
    })
    response = new Response(response.body.pipeThrough(meter))
  }
  const bytes = await response.arrayBuffer()
  if (bytes.byteLength > limit) throw new Error('Audio unavailable')
  file.total = file.received = bytes.byteLength
  file.done = true
  update()
  return bytes
}
