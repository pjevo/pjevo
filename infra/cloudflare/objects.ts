import { DB, check, hash, hex, id, ok, Problem } from "./state.ts"

export type Chunk = { key: string; size: number; digest: string }
export type Asset = { parts: Chunk[]; size: number; type: string; sourceHashes?: string[] }
export type Files = Record<string, Asset>
export const MB = 1024 ** 2,
  BLOCK = 8 * MB,
  MAX = 150 * MB
export const keys = (files: Files) => Object.values(files).flatMap((f) => f.parts.map((p) => p.key))
export function publish(db: DB, files: Files) {
  for (const key of keys(files)) db.sql.exec("DELETE FROM garbage WHERE key=?", key)
}
export async function upload(
  db: DB,
  req: Request,
  group: string,
  file: string,
  index: number,
  limit: number,
  validate: () => void,
) {
  const n = Number(req.headers.get("content-length")),
    digest = req.headers.get("X-Content-SHA256")
  check(
    req.body &&
      n > 0 &&
      n <= BLOCK &&
      Number.isInteger(index) &&
      index >= 0 &&
      index * BLOCK + n <= limit &&
      digest &&
      /^[a-f0-9]{64}$/.test(digest),
  )
  const key = "audio/" + id()
  db.retire([key], Date.now() + 86400000)
  const result = await db.env.LIBRARY.put(key, req.body, { sha256: digest }).catch(() => null)
  check(result && result.size === n, "Transfer verification failed", 422)
  return db.tx(() => {
    validate()
    const parts = db.get<Chunk[]>(group, file) ?? []
    check(index <= parts.length && (!index || parts[index - 1].size === BLOCK))
    parts[index] = { key, size: n, digest }
    db.put(group, file, parts)
    return ok({ received: n })
  })
}
export function collect(db: DB, group: string, name: string, type: string, size: number): Asset {
  const parts = db.get<Chunk[]>(group, name)
  check(parts?.length && parts.reduce((sum, c) => sum + c.size, 0) === size, "Incomplete file", 422)
  return { parts, size, type }
}
// One R2 object for a direct provider stream. Compute the same 8 MiB
// checksums as a processor upload without buffering or rereading the file.
export async function store(db: DB, stream: ReadableStream<Uint8Array>, size: number, type: string) {
  check(Number.isSafeInteger(size) && size > 0 && size <= MAX)
  const key = "audio/" + id()
  db.retire([key], Date.now() + 86400000)
  const fixed = new FixedLengthStream(size)
  const hashes: string[] = []
  let digest = new crypto.DigestStream("SHA-256")
  let writer = digest.getWriter(), remaining = BLOCK
  const reader = stream.getReader()
  const checked = new ReadableStream<Uint8Array>({
    async pull(controller) {
      const { value, done } = await reader.read()
      if (done) {
        await writer.close()
        if (remaining < BLOCK) hashes.push(hex(await digest.digest))
        controller.close()
        return
      }
      for (let i = 0; i < value.length;) {
        const n = Math.min(value.length - i, remaining)
        await writer.write(value.subarray(i, i + n))
        i += n
        remaining -= n
        if (!remaining) {
          await writer.close()
          hashes.push(hex(await digest.digest))
          digest = new crypto.DigestStream("SHA-256")
          writer = digest.getWriter()
          remaining = BLOCK
        }
      }
      controller.enqueue(value)
    },
    cancel(reason) { return reader.cancel(reason) },
  })
  const [obj] = await Promise.all([db.env.LIBRARY.put(key, fixed.readable), checked.pipeTo(fixed.writable)])
  check(obj && obj.size === size, "Incomplete provider audio", 502)
  check(hashes.length === Math.ceil(size / BLOCK))
  return { size, type, parts: [{ key, size, digest: hashes.length === 1 ? hashes[0] : "" }], sourceHashes: hashes }
}
// Called only after checking the session and song visibility. R2 keys are
// immutable, including on migrated covers without a per-part digest.
export async function coverDownload(db: DB, file: Asset, req: Request) {
  const etag = '"' + (await hash(JSON.stringify([file.type, file.size, file.parts]))) + '"'
  return revalidate(db, file, req, etag, "Cookie")
}
export function revalidate(db: DB, file: Asset, req: Request, etag: string, vary: string) {
  const cached = req.headers.get("If-None-Match")?.split(",").some((value) => {
    const tag = value.trim()
    return tag === "*" || tag === etag || tag === "W/" + etag
  })
  const response = cached ? new Response(null, { status: 304 }) : download(db, file, req)
  if (response.ok || response.status === 304) {
    response.headers.set("Cache-Control", "private, no-cache, must-revalidate")
    response.headers.set("Vary", vary)
    response.headers.set("ETag", etag)
  }
  return response
}
export function download(db: DB, file: Asset, req: Request) {
  const { size, type } = file
  let start = 0,
    end = size - 1
  const range = req.headers.get("Range")
  if (range) {
    const m = /^bytes=(\d*)-(\d*)$/.exec(range)
    if (m) {
      start = m[1] ? Number(m[1]) : Math.max(0, size - Number(m[2]))
      if (m[1] && m[2]) end = Math.min(end, Number(m[2]))
    }
    if (!m || (!m[1] && !m[2]) || start > end || start >= size)
      return new Response(null, { status: 416, headers: { "Content-Range": "bytes */" + size } })
  }
  const headers = new Headers({
    "Content-Type": type,
    "Content-Length": String(end - start + 1),
    "Accept-Ranges": "bytes",
    "Cache-Control": "private, no-store",
    "X-Content-Type-Options": "nosniff",
  })
  if (range) headers.set("Content-Range", "bytes " + start + "-" + end + "/" + size)
  const init = { headers, status: range ? 206 : 200 }
  if (req.method === "HEAD") return new Response(null, init)
  const bucket = db.env.LIBRARY
  let offset = 0,
    i = 0,
    source: ReadableStreamDefaultReader<Uint8Array> | undefined
  return new Response(
    new ReadableStream<Uint8Array>({
      async pull(controller) {
        for (;;) {
          if (source) {
            const chunk = await source.read()
            if (!chunk.done) {
              controller.enqueue(chunk.value)
              return
            }
            source = undefined
          }
          if (i === file.parts.length || offset > end) {
            controller.close()
            return
          }
          const part = file.parts[i++],
            base = offset
          offset += part.size
          if (start >= offset) continue
          const local = Math.max(0, start - base)
          const obj = await bucket.get(part.key, {
            range: { offset: local, length: Math.min(end - base + 1, part.size) - local },
          })
          if (!obj) throw new Problem(503, "Missing file")
          source = obj.body.getReader()
        }
      },
      cancel() {
        return source?.cancel()
      },
    }),
    init,
  )
}
