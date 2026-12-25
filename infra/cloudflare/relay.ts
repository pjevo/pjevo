import { providerSettings, services, serviceTokens } from "./provider.ts"
function catalog(env: Env, binding: string) {
  return (env as unknown as Record<string, Fetcher | undefined>)[binding]
}

export function provider(env: Env) {
  const { browser, api } = providerSettings(
    env.PJEVO_PROVIDER_ORIGIN,
    env.PJEVO_PROVIDER_API,
    env.PJEVO_PUBLIC_ORIGIN,
  )
  const plugins = services(env.PJEVO_PROVIDER_SERVICES)
  if (plugins.length && (browser || api)) throw new Error("Conflicting provider settings")
  const tokens = serviceTokens(plugins, env.PJEVO_PROVIDER_TOKENS_JSON)
  const token = env.PJEVO_PROVIDER_TOKEN
  const service = api && token && /^[a-zA-Z0-9_-]{32,128}$/.test(token) ? { api, token } : undefined
  return { browser, service, plugins, tokens }
}

const providerHost = "provider.internal"
const providerRoute = /^\/v1\/(audio|lyrics|artwork|alternates|search|resolve|suggestions)$/

// Bound the small request even if the caller uses chunked transfer. An exact
// byte body gives the upstream service a Content-Length on every request.
async function providerInput(req: Request) {
  if (
    !req.body ||
    req.headers.has("Content-Encoding") ||
    req.headers.get("Content-Type")?.split(";")[0].trim().toLowerCase() !== "application/json"
  )
    return
  const bytes = new Uint8Array(16 * 1024)
  const reader = req.body.getReader()
  let length = 0
  for (;;) {
    const { value, done } = await reader.read()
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
    const data = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(body))
    if (data && typeof data === "object" && !Array.isArray(data)) return body
  } catch {
    return
  }
}

// This internal relay is used only by the library. The public Worker
// never dispatches requests here. No user or processor credentials cross it.
export async function relay(env: Env, req: Request) {
  const url = new URL(req.url)
  if (req.url !== `http://${providerHost}${url.pathname}`) return new Response(null, { status: 404 })
  const scoped = /^\/([a-z][a-z0-9-]{0,47})(\/v1\/[a-z]+)$/.exec(url.pathname)
  const path = scoped?.[2] ?? url.pathname
  const manifest = scoped && req.method === "GET" && path === "/v1/manifest"
  if (!manifest && (req.method !== "POST" || !providerRoute.test(path)))
    return new Response(null, { status: 404 })
  let settings
  try {
    settings = provider(env)
  } catch {
    return new Response(null, { status: 503 })
  }
  const { service, plugins, tokens } = settings
  const plugin = plugins.find((p) => p.enabled && p.id === scoped?.[1])
  if (scoped && !plugin) return new Response(null, { status: 404 })
  const bound = plugin && catalog(env, plugin.binding)
  const token = plugin ? tokens[plugin.id] : service?.token
  if (!token || (plugin && !bound)) return new Response(null, { status: 503 })
  const body = manifest ? undefined : await providerInput(req)
  if (!manifest && !body) return new Response(null, { status: 400 })
  try {
    const auth = new Headers({ Authorization: "Bearer " + token })
    if (body) auth.set("Content-Type", "application/json")
    const init: RequestInit = {
      method: req.method,
      body,
      redirect: "manual",
      headers: auth,
      signal: req.signal,
    }
    // A scoped request never falls back to DNS or another plugin.
    const upstream = bound
      ? await bound.fetch(new Request("http://" + providerHost + path, init))
      : await fetch(service!.api + path, { ...init, cache: "no-store" })
    if (upstream.status >= 300 && upstream.status < 400) {
      await upstream.body?.cancel()
      return new Response(null, { status: 502 })
    }
    const headers = new Headers({ "Cache-Control": "no-store" })
    for (const name of ["Content-Type", "Retry-After", "X-Pjevo-Catalog-Outcome"]) {
      const value = upstream.headers.get(name)
      if (value) headers.set(name, value)
    }
    // The audio stream starts with progress events and may exceed the
    // isolate memory limit. Keep the stream intact and propagate backpressure.
    return new Response(upstream.body, { status: upstream.status, headers })
  } catch {
    return new Response(null, { status: 502 })
  }
}
