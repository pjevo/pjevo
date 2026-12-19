import { WorkerEntrypoint } from "cloudflare:workers"

export const musicBrainzHost = "musicbrainz.internal"
const agent = "Pjevo/1.0 ( https://github.com/pjevo/pjevo )"
const lookup = /^\/ws\/2\/(recording|release)\/[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/

// Only the quoted fields and optional duration window emitted by
// tools/musicbrainz/catalog.py. Embedded quotes and backslashes are escaped.
function search(query: string) {
  const fields = /^recording:"((?:[^"\\]|\\["\\])+)"(?: AND artist:"((?:[^"\\]|\\["\\])+)"(?: AND dur:\[(\d{1,8}) TO (\d{1,8})\])?)?$/u.exec(query)
  if (!fields || /[\p{C}\p{Zl}\p{Zp}]/u.test(query)) return false
  for (const field of [fields[1], fields[2]]) {
    if (field && (!field.trim() || [...field.replace(/\\(["\\])/g, "$1")].length > 200)) return false
  }
  if (!fields[3]) return true
  const end = Number(fields[4])
  return end >= 2000 && end <= 86402000 && Number(fields[3]) === Math.max(0, end - 4000)
}

function allowed(url: URL) {
  const params = url.searchParams
  if (params.get("fmt") !== "json") return false
  if (url.pathname === "/ws/2/recording")
    return params.size === 3 && params.get("limit") === "20" && search(params.get("query") ?? "")
  const match = lookup.exec(url.pathname)
  if (!match || params.size !== 2) return false
  return params.get("inc") === (match[1] === "release"
    ? "recordings artist-credits release-groups" : "artist-credits")
}

// Only a private outbound intercept can invoke this entry point. The Python
// client serializes and rate limits requests, caches and bounds JSON replies.
export class MusicBrainz extends WorkerEntrypoint<Env> {
  async fetch(req: Request) {
    if (this.env.PJEVO_MUSICBRAINZ !== "1") return new Response(null, {status: 503})
    const url = new URL(req.url)
    if (req.method !== "GET" || req.body || req.url.length > 6000 ||
        req.url !== "http://" + musicBrainzHost + url.pathname + url.search || !allowed(url))
      return new Response(null, {status: 404})
    try {
      const upstream = await fetch("https://musicbrainz.org" + url.pathname + "?" + url.searchParams, {
        headers: {"User-Agent": agent, Accept: "application/json"},
        redirect: "manual", cache: "no-store", signal: AbortSignal.timeout(5000),
      })
      const headers = new Headers({"Cache-Control": "no-store", "Content-Type": "application/json"})
      if (upstream.status === 200) return new Response(upstream.body, {headers})
      await upstream.body?.cancel()
      const retry = upstream.headers.get("Retry-After")
      if (retry && [429, 503].includes(upstream.status)) headers.set("Retry-After", retry)
      const status = [404, 429, 503].includes(upstream.status) ? upstream.status : 502
      return new Response(null, {status, headers})
    } catch {
      return new Response(null, {status: 502})
    }
  }
}
