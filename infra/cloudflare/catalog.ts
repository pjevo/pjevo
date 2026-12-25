import { DB, type Doc, bounded, check, lines, Problem, text } from "./state.ts"
import { provider, relay } from "./relay.ts"
import { ProcessorSearch } from "./processorSearch.ts"
import { store, MAX } from "./objects.ts"

type Plugin = {
  id: string
  name: string
  namespace: string
  legacyIds: boolean
  domains: string[]
  surfaces: string[]
  capabilities: string[]
  audioDelivery?: "processor"
  links?: Doc
  recordings?: Doc
}
const raw = /^[A-Za-z0-9_-]{1,96}$/
export const external = /^(?:[a-z][a-z0-9-]{0,47}~)?[A-Za-z0-9_-]{1,96}$/
const scope = (p: Plugin, k: string) => (p.legacyIds ? k : p.namespace + "~" + k)
const owns = (p: Plugin, k: string) => !!k && scope(p, k.split("~").pop()!) === k
const cover = (key: string) => "/api/artwork/" + key
const surface = (s: Doc) => (s.catalogSource === "video" ? "video" : "music")
const fields = (s: Doc) => ({ title: s.title, artist: s.artist, album: s.album, duration: s.duration })
export const musicText = (value: unknown) =>
  typeof value === "string" ? value.replace(/\p{Cc}/gu, "").trim().slice(0, 250) : ""
export function artistNames(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return
  const names: string[] = []
  for (const entry of value) {
    const name = musicText(entry)
    if (name) names.push(name)
    if (names.length === 16) break
  }
  return names.length ? names : undefined
}
const strings = (v: any): v is string[] =>
  Array.isArray(v) && v.every((s) => typeof s === "string" && s.length < 256)
async function json(res: Response, max = 768 * 1024) {
  const data = await bounded(res, max)
  return JSON.parse(new TextDecoder().decode(data))
}
export class Retry extends Error {
  constructor(
    public provider: string,
    public until: number,
  ) {
    super("Catalog temporarily unavailable")
  }
}
// Share only completed provider data and in-flight work within this Library.
// Never retain requests, streams, provider credentials or personal projections.
class Results<T> {
  private entries = new Map<string, { value: T; size: number; until: number }>()
  private pending = new Map<string, Promise<T>>()
  private bytes = 0
  constructor(
    private capacity: number,
    private sizeOf: (value: T) => number,
  ) {}
  async read(key: string, load: () => Promise<T>): Promise<T> {
    const saved = this.entries.get(key)
    if (saved) {
      this.entries.delete(key)
      if (saved.until > Date.now()) {
        this.entries.set(key, saved)
        return saved.value
      }
      this.bytes -= saved.size
    }
    const existing = this.pending.get(key)
    if (existing) return existing
    if (this.pending.size >= 64) return load()
    const loading = load()
    this.pending.set(key, loading)
    try {
      const value = await loading
      const size = this.sizeOf(value) + key.length * 2
      if (size <= this.capacity) {
        this.entries.set(key, { value, size, until: Date.now() + 60_000 })
        this.bytes += size
        while (this.entries.size > 64 || this.bytes > this.capacity) {
          const oldest = this.entries.keys().next().value!
          this.bytes -= this.entries.get(oldest)!.size
          this.entries.delete(oldest)
        }
      }
      return value
    } finally {
      this.pending.delete(key)
    }
  }
}
export class Catalog {
  private config
  private cache?: { until: number; list: Plugin[] }
  private discovering?: Promise<Plugin[]>
  private searches = new Results<string>(2 * 1024 ** 2, (value) => value.length * 2)
  private images = new Results<{ type: string; bytes: Uint8Array<ArrayBuffer> }>(
    6 * 1024 ** 2, (value) => value.bytes.byteLength,
  )
  readonly processor: ProcessorSearch
  constructor(public db: DB, ctx: DurableObjectState) {
    this.config = provider(db.env)
    this.processor = new ProcessorSearch(ctx)
  }
  async plugins(): Promise<Plugin[]> {
    if (this.cache && this.cache.until > Date.now()) return this.cache.list
    this.discovering ??= this.discover().finally(() => { this.discovering = undefined })
    return this.discovering
  }
  private async discover() {
    const active = this.config.plugins.filter((p) => p.enabled).sort((a, b) => a.priority - b.priority)
    const legacy = this.config.plugins.find((p) => p.legacyIds)
    const all = await Promise.all(
      active.map(async (cfg) => {
        try {
          const res = await relay(
            this.db.env,
            new Request("http://provider.internal/" + cfg.id + "/v1/manifest", {
              signal: AbortSignal.timeout(4000),
            }),
          )
          check(res.ok)
          const m = await json(res, 32768)
          check(
            m?.protocolVersion === 1 &&
              m.id === cfg.id &&
              m.transport === "private-post" &&
              text(m.name) &&
              strings(m.capabilities) &&
              strings(m.surfaces ?? []) &&
              strings(m.domains ?? []),
          )
          const namespace = cfg.namespace ?? cfg.id
          const p: Plugin = {
            id: cfg.id,
            name: text(m.name, 80),
            namespace,
            legacyIds: namespace === (legacy?.namespace ?? legacy?.id),
            capabilities: m.capabilities,
            audioDelivery: m.audioDelivery === "processor" ? "processor" : undefined,
            surfaces: m.surfaces ?? [],
            domains: (m.domains ?? []).filter((d: string) => /^[a-z0-9.-]+$/.test(d)),
          }
          const links: Doc = {},
            recordings: Doc = {}
          for (const [key, val] of Object.entries(m.links ?? {})) {
            if (!["music", "video"].includes(key) || typeof val !== "string" || val.split("{id}").length !== 2)
              continue
            const u = URL.parse(val)
            if (
              u?.protocol === "https:" &&
              p.domains.includes(u.hostname) &&
              !u.username &&
              !u.password &&
              !u.port
            )
              links[key] = val
          }
          for (const [key, v] of Object.entries<Doc>(m.recordings ?? {}).slice(0, 256)) {
            if (
              /^[a-z][a-z0-9-]{0,47}$/.test(key) &&
              typeof v?.externalId === "string" &&
              raw.test(v.externalId)
            )
              recordings[key] = {
                externalId: scope(p, v.externalId),
                catalogSource: v.catalogSource === "video" ? "video" : undefined,
              }
          }
          if (Object.keys(links).length) p.links = links
          if (Object.keys(recordings).length) p.recordings = recordings
          return p
        } catch {
          return undefined
        }
      }),
    )
    const list = all.filter((p): p is Plugin => !!p)
    if (this.config.service)
      list.push({
        id: "",
        namespace: "",
        legacyIds: true,
        name: "Catalog",
        domains: [],
        surfaces: [],
        capabilities: ["audio", "search", "charts", "suggestions", "lyrics", "artwork", "alternates"],
      })
    this.cache = { list, until: Date.now() + 60000 }
    return list
  }
  async health() {
    if (this.config.browser) return { mode: "remote", origin: this.config.browser }
    if (this.config.service) return { mode: "service" }
    const plugins = await this.plugins()
    return plugins.length ? { mode: "service", plugins } : { mode: "disabled" }
  }
  async eligible(op: string, s: Doc) {
    return (await this.plugins()).filter(
      (p) =>
        p.capabilities.includes(op) &&
        (!p.surfaces.length || p.surfaces.includes(surface(s))) &&
        (!s.externalId || owns(p, s.externalId)),
    )
  }
  async acquisition(s: Doc) {
    const [p] = await this.eligible("audio", s)
    if (p?.audioDelivery !== "processor") return
    const externalId = s.externalId.split("~").pop()
    check(raw.test(externalId))
    return { provider: p.id, externalId, surface: surface(s) }
  }
  cooldown(provider: string, op: string, seconds: unknown) {
    const key = "plugin:" + (provider || "default") + ":" + op
    const date = typeof seconds === "string" ? Date.parse(seconds) : NaN
    const value = Number(seconds)
    const retry =
      seconds != null && Number.isFinite(value)
        ? value
        : Number.isFinite(date)
          ? (date - Date.now()) / 1000
          : 60
    const delay = Math.max(2, Math.min(86400, retry))
    const until = this.db.put("cooldown", key, Date.now() + delay * 1000)
    return new Retry(key, until)
  }
  private checkCooldown(p: Plugin, op: string) {
    const key = "plugin:" + (p.id || "default") + ":" + op,
      until = this.db.get<number>("cooldown", key)
    if (until && until > Date.now()) throw new Retry(key, until)
  }
  async call(p: Plugin, op: string, args: Doc) {
    this.checkCooldown(p, op)
    return this.send(p, op, args)
  }
  private async send(p: Plugin, op: string, args: Doc) {
    const url = "http://provider.internal/" + (p.id ? p.id + "/" : "") + "v1/" + op
    const started = Date.now()
    const res = await relay(
      this.db.env,
      new Request(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        signal: AbortSignal.timeout(op === "audio" ? 210000 : 15000),
        body: JSON.stringify({ ...args, protocolVersion: 1 }),
      }),
    )
    if (op === "search" || op === "suggestions" || op === "lyrics") {
      // Service bindings are private. Never log queries, identifiers, upstream
      // messages, or a provider-controlled string without checking it first.
      const code = res.headers.get("X-Pjevo-Catalog-Outcome") ?? ""
      const outcome = /^(partial|(timeout|network|server)-(retry|video|failed))$/.test(code)
        ? code : res.ok ? "ok" : "error"
      console.info({ event: "catalog", op, outcome, status: res.status, elapsedMs: Date.now() - started })
    }
    if ([429, 503].includes(res.status)) throw this.cooldown(p.id, op, res.headers.get("Retry-After"))
    check(res.ok, "Catalog failed", 502)
    return res
  }
  private row(p: Plugin, row: Doc, video = false) {
    check(typeof row?.externalId === "string" && raw.test(row.externalId) && text(row.title))
    const externalId = scope(p, row.externalId)
    return {
      externalId,
      title: text(row.title),
      artist: musicText(row.artist),
      artists: artistNames(row.artists),
      album: musicText(row.album) || undefined,
      cover: p.capabilities.includes("artwork") ? cover(externalId) : null,
      duration: Number.isFinite(row.duration) && row.duration > 0 ? row.duration : null,
      catalogSource: video || row.catalogSource === "video" ? "video" : undefined,
      viewCount: Number.isSafeInteger(row.viewCount) && row.viewCount >= 0 ? row.viewCount : undefined,
      countKind: row.countKind === "plays" ? "plays" : "views",
    }
  }
  async search(q: string, video = false, seed?: Doc) {
    const link = !seed && /^[a-z]+:\/\//i.test(q) ? URL.parse(q) : null
    check(seed || (q && q.length <= (link ? 2048 : 150)))
    if (link) check(link.protocol === "https:" && !link.port && !link.username && !link.password)
    const op = seed ? "suggestions" : link ? "resolve" : "search"
    const plugins = link
      ? (await this.plugins()).filter((p) => p.domains.includes(link.hostname) && p.capabilities.includes(op))
      : await this.eligible(q === "__pjevo_global_top__" ? "charts" : op, {
          catalogSource: video ? "video" : "music",
        })
    if (!plugins.length && !link && this.config.plugins.some(p => p.enabled) && !(await this.plugins()).length)
      throw new Problem(502, "Catalog unavailable")
    const batches = await Promise.allSettled(
      plugins.map(async (p) => {
        const args = seed
          ? {
              title: seed.title,
              artist: seed.artist,
              externalId: owns(p, seed.externalId) ? seed.externalId.split("~").pop() : undefined,
            }
          : link
            ? { url: q }
            : { q, surface: video ? "video" : "music" }
        this.checkCooldown(p, op)
        const load = async () => {
          if (op === "search" && p.audioDelivery === "processor") {
            const started = Date.now()
            const lookup = this.processor.lookup(p.id, q, video)
            if (lookup) {
              const reply = await lookup
              const log = (status: number) => console.info({
                event: "catalog", op, via: "processor", status, elapsedMs: Date.now() - started,
              })
              if (Number.isSafeInteger(reply?.retryAfter)) {
                log(429)
                throw this.cooldown(p.id, op, reply!.retryAfter)
              }
              if (Array.isArray(reply?.items) && reply.items.length <= 18) {
                try {
                  const rows = (reply.items as Doc[]).map(r => this.row(p, r, video))
                  log(200)
                  return rows
                } catch { /* Invalid metadata falls back to the service. */ }
              }
              log(reply ? 502 : 504)
            }
          }
          const data = await json(await this.send(p, op, args))
          check(Array.isArray(data) && (!link || data.length === 1))
          return data.slice(0, 150).map((r) => this.row(p, r, video))
        }
        // A pasted link may contain private query parameters. Cache only
        // search and suggestion rows, before any user-specific filtering.
        if (link) return load()
        const key = JSON.stringify([p.id, p.namespace, p.legacyIds, p.capabilities.includes("artwork"), op, args, video])
        const result = await this.searches.read(key, async () => JSON.stringify(await load()))
        return JSON.parse(result) as Awaited<ReturnType<typeof load>>
      }),
    )
    const seen = new Set<string>()
    const result = batches
      .flatMap((b) => (b.status === "fulfilled" ? b.value : []))
      .filter((r) => !seen.has(r.externalId) && seen.add(r.externalId))
    if (batches.length && batches.every((b) => b.status === "rejected")) throw batches[0].reason
    return link ? result.slice(0, 1) : result
  }
  async artwork(key: string) {
    check(external.test(key))
    for (const p of await this.plugins()) {
      if (!owns(p, key) || !p.capabilities.includes("artwork")) continue
      try {
        this.checkCooldown(p, "artwork")
        const image = await this.images.read(JSON.stringify([p.id, key]), async () => {
          const res = await this.send(p, "artwork", { externalId: key.split("~").pop() })
          const type = res.headers.get("content-type")?.split(";")[0] ?? ""
          check(/^image\/(jpg|jpeg|png|webp|avif)$/.test(type))
          const bytes = await bounded(res, 4 * 1024 ** 2)
          check(bytes.length)
          return { type, bytes }
        })
        return new Response(image.bytes, { headers: { "Content-Type": image.type } })
      } catch {}
    }
    return new Response(null, { status: 404 })
  }
  async lyrics(s: Doc) {
    if (!s.externalId && !this.db.env.PJEVO_IMPORT_LYRICS) return {}
    let plain: Doc = {},
      limit
    const providers = (await this.plugins()).filter(
      (p) =>
        p.capabilities.includes("lyrics") &&
        (owns(p, s.externalId) || p.capabilities.includes("metadataLyrics")),
    )
    for (const p of providers) {
      const externalId = owns(p, s.externalId) ? s.externalId.split("~").pop() : undefined
      try {
        const data = await json(await this.call(p, "lyrics", { ...fields(s), externalId, cooldowns: {} }))
        if (data?.lyrics?.length)
          return { lyrics: lines(data.lyrics, s.duration || 1200), credit: text(data.credit, 300) }
        if (data?.rateLimit || data?.error === "rate_limited")
          throw this.cooldown(p.id, "lyrics", data.rateLimit?.retryAfter ?? data.retryAfter)
        if (text(data?.context)) plain = { context: text(data.context, 32000), credit: text(data.credit) }
      } catch (e) {
        if (e instanceof Retry) limit = e
      }
    }
    if (limit) throw limit
    if (!providers.length && this.config.plugins.some((p) => p.enabled) && !(await this.plugins()).length)
      throw new Retry("catalog", Date.now() + 60000)
    return plain
  }
  async audio(s: Doc, report: (n: number) => void, alternate = false): Promise<Doc> {
    let retry,
      unavailable = false
    const plugins = await this.eligible("audio", s)
    const externalId = s.externalId.split("~").pop()
    if (!plugins.length) throw new Retry("catalog", Date.now() + 60000)
    for (const p of plugins) {
      let reader: ReadableStreamDefaultReader<Uint8Array> | undefined
      try {
        const res = await this.call(p, "audio", { externalId, surface: surface(s), alternate })
        check(res.body)
        reader = res.body.getReader()
        let frame = "",
          count = 0
        for (;;) {
          const { value, done } = await reader.read()
          check(!done)
          let offset = 0
          while (offset < value.length) {
            const nl = value.indexOf(10, offset)
            const chunk = value.subarray(offset, nl < 0 ? undefined : nl)
            check(frame.length + chunk.length <= 16384)
            frame += String.fromCharCode(...chunk)
            if (nl < 0) break
            offset = nl + 1
            check(++count <= 2048)
            const meta = JSON.parse(new TextDecoder().decode(Uint8Array.from(frame, (c) => c.charCodeAt(0))))
            frame = ""
            if (meta.error === "rate_limited") throw this.cooldown(p.id, "audio", meta.retryAfter)
            if (meta.error === "unavailable") {
              unavailable = true
              throw new Error()
            }
            if (Number.isFinite(meta.progress) && meta.progress >= 0 && meta.progress <= 100) {
              report(meta.progress)
              continue
            }
            check(
              meta.externalId === externalId &&
                meta.meta?.vcodec === "none" &&
                Number.isSafeInteger(meta.size) &&
                meta.size > 0 &&
                meta.size <= MAX,
            )
            const src = reader
            const stream = new ReadableStream<Uint8Array>({
              start(c) {
                if (offset < value.length) c.enqueue(value.subarray(offset))
              },
              async pull(c) {
                const b = await src.read()
                if (b.done) c.close()
                else c.enqueue(b.value)
              },
              cancel() {
                return src.cancel()
              },
            })
            const file = await store(this.db, stream, meta.size, "application/octet-stream")
            return { file, meta: meta.meta, recording: s }
          }
        }
      } catch (e) {
        await reader?.cancel().catch(() => {})
        if (e instanceof Retry) retry = e
      }
    }
    if (retry) throw retry
    if (unavailable && !alternate) {
      for (const p of await this.eligible("alternates", s)) {
        const res = await json(
          await this.call(p, "alternates", {
            ...fields(s),
            externalId,
            catalogSource: surface(s),
            cooldowns: {},
          }),
        )
        for (const candidate of (res?.candidates ?? []).slice(0, 3)) {
          const row = this.row(p, candidate)
          if (row.externalId === s.externalId || this.db.get("recordings", row.externalId)) continue
          try {
            return await this.audio({ ...s, ...row }, report, true)
          } catch (e) {
            if (e instanceof Retry) throw e
          }
        }
      }
    }
    throw new Problem(502, "Audio unavailable")
  }
}
