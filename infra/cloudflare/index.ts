import { DurableObject, WorkerEntrypoint } from "cloudflare:workers"
import { API } from "./api.ts"
import { DB, Problem, hash } from "./state.ts"
import { provider, relay } from "./relay.ts"
import { Retry } from "./catalog.ts"

// An internal service entrypoint for contract tests and trusted service bindings.
export class Provider extends WorkerEntrypoint<Env> {
  fetch(req: Request) {
    return relay(this.env, req)
  }
}
export class Library extends DurableObject<Env> {
  private api = new API(new DB(this.ctx.storage, this.env), this.ctx)
  async fetch(req: Request) {
    try {
      const response = await this.api.handle(req)
      if (response.status === 101) return response
      const result = new Response(response.body, response)
      result.headers.set("Cache-Control", "private, no-store")
      result.headers.set("X-Content-Type-Options", "nosniff")
      return result
    } catch (error) {
      const problem =
        error instanceof Problem
          ? error
          : error instanceof Retry
            ? new Problem(429, error.message)
            : new Problem(500, "Request could not be completed")
      if (problem.status === 500)
        console.error("Library request failed", error instanceof Error ? error.name : "unknown")
      return Response.json(
        { error: problem.message },
        { status: problem.status, headers: { "Cache-Control": "no-store" } },
      )
    }
  }
  async alarm() {
    // Let audio work proceed while the external metadata service responds.
    const jobs = this.api.scheduler.alarm()
    await Promise.all([jobs, this.api.music.alarm()])
  }
  webSocketMessage(socket: WebSocket) {
    socket.close(1008, "Receive only")
  }
  webSocketClose(socket: WebSocket, code: number) {
    socket.close(code === 1000 ? 1000 : 1001)
  }
  webSocketError(socket: WebSocket) {
    socket.close(1011)
  }
}

async function staticAsset(req: Request, env: Env, remote?: string) {
  const asset = await env.ASSETS.fetch(req)
  const response = new Response(asset.body, asset)
  const extra = remote ? " " + remote : ""
  response.headers.set("X-Content-Type-Options", "nosniff")
  response.headers.set("X-Frame-Options", "DENY")
  response.headers.set("Referrer-Policy", "no-referrer")
  response.headers.set(
    "Content-Security-Policy",
    [
      "default-src 'self'",
      "style-src 'self' 'unsafe-inline'",
      "font-src 'self' data:",
      "img-src 'self' data:" + extra,
      "connect-src 'self'" + extra,
      "media-src 'self' blob:",
      "object-src 'none'",
      "frame-ancestors 'none'",
    ].join("; "),
  )
  return response
}

async function equal(a: string, b: string) {
  const digest = (s: string) => crypto.subtle.digest("SHA-256", new TextEncoder().encode(s))
  return crypto.subtle.timingSafeEqual(await digest(a), await digest(b))
}

export default {
  async fetch(req, env, ctx) {
    const url = new URL(req.url)
    if (url.protocol !== "https:" || url.origin !== env.PJEVO_PUBLIC_ORIGIN)
      return new Response(null, { status: 403 })
    let remote
    try {
      remote = provider(env).browser
    } catch {
      return new Response(null, { status: 503 })
    }
    const headers = new Headers(req.headers)
    headers.delete("Authorization")
    headers.delete("X-Pjevo-Client-IP")
    const peer = req.headers.get("CF-Connecting-IP")
    if (peer) headers.set("X-Pjevo-Client-IP", peer)
    if (url.pathname.startsWith("/processor/")) {
      if (!url.pathname.startsWith("/processor/v2/")) return new Response(null, { status: 401 })
      const auth = req.headers.get("Authorization") ?? ""
      const match = /^Bearer ([a-z0-9_-]{1,48})\.([a-f0-9]{64})$/.exec(auth)
      const keys = JSON.parse(env.PROCESSORS)
      if (
        !match ||
        !Object.hasOwn(keys, match[1]) ||
        !(await equal(keys[match[1]], match[2])) ||
        !/^[a-f0-9]{64}$/.test(keys[match[1]]) ||
        req.headers.has("Origin") ||
        url.search
      )
        return new Response(null, { status: 401 })
      if (url.pathname.startsWith("/processor/v2/migrate/")) {
        const key = headers.get("X-Pjevo-Migration") || ""
        const gate = /^(\d{13}):([a-f0-9]{64})$/.exec(env.PJEVO_MIGRATION_WINDOW || "")
        if (!gate || Number(gate[1]) <= Date.now() || !/^[a-f0-9]{64}$/.test(key) ||
            !(await equal(gate[2], await hash(key))))
          return new Response(null, { status: 401 })
      }
      headers.delete("X-Pjevo-Migration")
      headers.delete("Cookie")
      headers.set("X-Worker-ID", match[1])
    } else {
      const origin = req.headers.get("Origin")
      const asset = !url.pathname.startsWith("/api/") && !url.pathname.startsWith("/media/")
      const document =
        asset &&
        req.method === "GET" &&
        req.headers.get("Sec-Fetch-Mode") === "navigate" &&
        req.headers.get("Sec-Fetch-Dest") === "document"
      if (
        (!["GET", "HEAD"].includes(req.method) && origin !== url.origin) ||
        (origin !== null && origin !== url.origin) ||
        (!document && req.headers.get("Sec-Fetch-Site") === "cross-site")
      )
        return new Response(null, { status: 403 })
      if (asset) return staticAsset(new Request(req, { headers }), env, remote)
    }
    const core = ctx.exports.Library.getByName("main")
    return core.fetch(new Request(req, { headers, redirect: "manual" }))
  },
} satisfies ExportedHandler<Env>
