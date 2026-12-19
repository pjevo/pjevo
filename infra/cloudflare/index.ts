import { DurableObject, WorkerEntrypoint } from "cloudflare:workers"
import { providerSettings } from "./provider.ts"

// Private synthetic hostname accessible only from our container. No R2 keys.
export class Storage extends WorkerEntrypoint<Env> {
  async fetch(req: Request) {
    const key = new URL(req.url).pathname.slice(1)
    if (!/^v1\/(current|chunks\/[0-9a-f]{64})$/.test(key)) return new Response(null, {status: 404})
    if (req.method === "GET") {
      const obj = await this.env.LIBRARY.get(key)
      if (!obj) return new Response(null, {status: 404})
      return new Response(obj.body, {headers: {ETag: obj.httpEtag}})
    }
    const size = Number(req.headers.get("Content-Length"))
    if (req.method !== "PUT" || !req.body || !(size > 0 && size <= 96 * 1024 ** 2))
      return new Response(null, {status: 400})
    const onlyIf = new Headers()
    const previous = req.headers.get("If-Match")
    if (key === "v1/current" && previous) onlyIf.set("If-Match", previous)
    else onlyIf.set("If-None-Match", "*")
    const obj = await this.env.LIBRARY.put(key, req.body, {onlyIf})
    if (!obj) return new Response(null, {status: key === "v1/current" ? 412 : 204})
    return new Response(null, {status: 201, headers: {ETag: obj.httpEtag}})
  }
}

const processor = /^\/processor\/v1\/(split|parts|speech|repair)$/

function provider(env: Env) {
  const {browser, api} = providerSettings(env.PJEVO_PROVIDER_ORIGIN, env.PJEVO_PROVIDER_API, env.PJEVO_PUBLIC_ORIGIN)
  const token = env.PJEVO_PROVIDER_TOKEN
  const service = api && token && /^[a-zA-Z0-9_-]{32,128}$/.test(token) ? {api, token} : undefined
  return {browser, service}
}

const providerHost = "provider.internal"
const providerRoute = /^\/v1\/(audio|lyrics|artwork|alternates|search|resolve|suggestions)$/

// Bound the small request even if the caller uses chunked transfer. An exact
// byte body gives the upstream service a Content-Length on every request.
async function providerInput(req: Request) {
  if (!req.body || req.headers.has("Content-Encoding") ||
      req.headers.get("Content-Type")?.split(";")[0].trim().toLowerCase() !== "application/json")
    return
  const bytes = new Uint8Array(16 * 1024)
  const reader = req.body.getReader()
  let length = 0
  for (;;) {
    const {value, done} = await reader.read()
    if (done) break
    if (length + value.byteLength > bytes.length) {
      await reader.cancel()
      return
    }
    bytes.set(value, length)
    length += value.byteLength
  }
  const body = bytes.subarray(0, length)
  try {
    const data = JSON.parse(new TextDecoder("utf-8", {fatal: true}).decode(body))
    if (data && typeof data === "object" && !Array.isArray(data)) return body
  } catch {
    return
  }
}

// Only the container intercept invokes this entry point. The public Worker
// never dispatches requests here. No user or processor credentials cross it.
export class Provider extends WorkerEntrypoint<Env> {
  async fetch(req: Request) {
    const url = new URL(req.url)
    if (req.method !== "POST" || !providerRoute.test(url.pathname) ||
        req.url !== `http://${providerHost}${url.pathname}`)
      return new Response(null, {status: 404})
    const {service} = provider(this.env)
    if (!service) return new Response(null, {status: 503})
    const body = await providerInput(req)
    if (!body) return new Response(null, {status: 400})
    try {
      const upstream = await fetch(service.api + url.pathname, {
        method: "POST", body, cache: "no-store", redirect: "manual",
        headers: {"Content-Type": "application/json", Authorization: "Bearer " + service.token},
      })
      if (upstream.status >= 300 && upstream.status < 400) {
        await upstream.body?.cancel()
        return new Response(null, {status: 502})
      }
      const headers = new Headers({"Cache-Control": "no-store"})
      for (const name of ["Content-Type", "Retry-After"]) {
        const value = upstream.headers.get(name)
        if (value) headers.set(name, value)
      }
      // The audio stream starts with progress events and may exceed the
      // isolate memory limit. Keep the stream intact and propagate backpressure.
      return new Response(upstream.body, {status: upstream.status, headers})
    } catch {
      return new Response(null, {status: 502})
    }
  }
}

async function staticAsset(req: Request, env: Env, remote?: string) {
  const asset = await env.ASSETS.fetch(req)
  const response = new Response(asset.body, asset)
  const extra = remote ? " " + remote : ""
  response.headers.set("X-Content-Type-Options", "nosniff")
  response.headers.set("X-Frame-Options", "DENY")
  response.headers.set("Referrer-Policy", "no-referrer")
  response.headers.set("Content-Security-Policy", [
    "default-src 'self'", "style-src 'self' 'unsafe-inline'", "font-src 'self' data:",
    "img-src 'self' data:" + extra, "connect-src 'self'" + extra, "media-src 'self' blob:",
    "object-src 'none'", "frame-ancestors 'none'",
  ].join("; "))
  return response
}

export class Library extends DurableObject<Env> {
  private boot?: Promise<void>

  private async start() {
    const service = this.ctx.container!
    const {browser, service: privateProvider} = provider(this.env)
    const reviewer = this.env.PJEVO_REVIEWER_ID
    const profile = this.env.PJEVO_PROVIDER_PROFILE_JSON
    const env = {
      PJEVO_PUBLIC_ORIGIN: this.env.PJEVO_PUBLIC_ORIGIN,
      PROCESSORS: this.env.PROCESSORS,
      ...(browser && {PJEVO_PROVIDER_ORIGIN: browser}),
      ...(privateProvider && {PJEVO_PROVIDER_API: "http://" + providerHost}),
      ...(profile && {PJEVO_PROVIDER_PROFILE_JSON: profile}),
      ...(reviewer && {PJEVO_REVIEWER_ID: reviewer}),
    }
    // A settings-only release can revoke a reviewer or a worker key. Keep
    // credentials and account IDs out of container labels.
    const settings = JSON.stringify([env, privateProvider])
    const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(settings))
    const config = Array.from(new Uint8Array(hash), byte => byte.toString(16).padStart(2, "0")).join("")
    if (service.running) {
      const current = await service.inspect()
      if (current?.image !== service.images.base || current.labels.pjevoConfig !== config) {
        const stopped = service.monitor()
        service.signal(15)
        await stopped
      }
    }
    if (!service.running) {
      await service.interceptOutboundHttp("storage.internal", this.ctx.exports.Storage({props: {}}))
      if (privateProvider)
        await service.interceptOutboundHttp(providerHost, this.ctx.exports.Provider({props: {}}))
      service.start({
        image: service.images.base,
        instance: { vcpu: 1, memoryMib: 3072, diskMb: 20000 },
        enableInternet: false,
        labels: {pjevoConfig: config},
        env,
      })
    }
    // Probe only the internal readiness endpoint. Never replay a user's POST.
    for (let n = 0; n < 90; n++) {
      try {
        const ready = await service.getTcpPort(8080).fetch("http://container/ready")
        if (ready.status === 204) return
      } catch {
        if (!service.running) break
      }
      await new Promise(resolve => setTimeout(resolve, 500))
    }
    throw new Error("Orchestrator unavailable")
  }

  async fetch(req: Request) {
    const service = this.ctx.container!
    if (!this.boot) {
      this.boot = this.start().catch(err => { this.boot = undefined; throw err })
    }
    await this.boot
    if (!service.running) {
      this.boot = undefined
      return new Response(null, {status: 503, headers: {"Retry-After": "2"}})
    }
    const port = processor.test(new URL(req.url).pathname) ? 4790 : 8080
    const internal = new URL(req.url)
    internal.protocol = "http:"
    internal.host = "container"
    return service.getTcpPort(port).fetch(new Request(internal, req))
  }
}

async function equal(a: string, b: string) {
  const digest = (s: string) => crypto.subtle.digest("SHA-256", new TextEncoder().encode(s))
  return crypto.subtle.timingSafeEqual(await digest(a), await digest(b))
}

export default {
  async fetch(req, env, ctx) {
    const url = new URL(req.url)
    if (url.protocol !== "https:" || url.origin !== env.PJEVO_PUBLIC_ORIGIN)
      return new Response(null, {status: 403})
    let remote
    try {
      remote = provider(env).browser
    } catch {
      return new Response(null, {status: 503})
    }
    const auth = req.headers.get("Authorization") ?? ""
    const headers = new Headers(req.headers)
    headers.delete("X-Pjevo-Client-IP")
    const peer = req.headers.get("CF-Connecting-IP")
    if (peer) headers.set("X-Pjevo-Client-IP", peer)
    if (processor.test(url.pathname)) {
      const match = /^Bearer ([a-z0-9_-]{1,48})\.([a-f0-9]{64})$/.exec(auth)
      const keys = JSON.parse(env.PROCESSORS)
      if (!match || !Object.hasOwn(keys, match[1]) || !(await equal(keys[match[1]], match[2]))
          || req.headers.get("Upgrade")?.toLowerCase() !== "websocket"
          || req.headers.has("Origin") || url.search)
        return new Response(null, {status: 401})
      headers.delete("Cookie")
    } else {
      if (!env.PREVIEW_PASSWORD || !(await equal(auth, "Basic " + btoa("pjevo:" + env.PREVIEW_PASSWORD))))
        return new Response(null, {status: 401, headers: {"WWW-Authenticate": 'Basic realm="Pjevo"'}})
      headers.delete("Authorization")
      const origin = req.headers.get("Origin")
      const asset = !url.pathname.startsWith("/api/") && !url.pathname.startsWith("/media/")
      const document = asset && req.method === "GET" && req.headers.get("Sec-Fetch-Mode") === "navigate"
        && req.headers.get("Sec-Fetch-Dest") === "document"
      if ((origin !== null && origin !== url.origin) ||
          (!document && req.headers.get("Sec-Fetch-Site") === "cross-site"))
        return new Response(null, {status: 403})
      if (asset) return staticAsset(new Request(req, {headers}), env, remote)
    }
    const core = ctx.exports.Library.getByName("main")
    return core.fetch(new Request(req, {headers, redirect: "manual"}))
  },
} satisfies ExportedHandler<Env>
