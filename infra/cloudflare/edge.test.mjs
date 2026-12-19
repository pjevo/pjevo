import { test } from "node:test"
import assert from "node:assert/strict"
import { Miniflare, convertV4MiniflareOptions } from "miniflare"

const origin = "https://beta.example.org"
const credentials = "Basic " + btoa("pjevo:preview-password")

async function preview(t, provider, reviewer, service = {}, outboundService) {
  const mf = new Miniflare(convertV4MiniflareOptions({
    cf: false,
    modules: [
      {
        type: "ESModule", path: "test.js",
        contents: `
          import app, { Storage, Library, Provider } from "./edge.js"
          export { Storage, Provider }
          async function simulateRelease(req, env) {
            const launches = [], signals = [], intercepts = []
            const container = {
              running: false, images: {base: "same-image"},
              interceptOutboundHttp(name, target) { intercepts.push([name, target]) },
              start(options) { this.running = true; launches.push(options) },
              inspect() { return launches.at(-1) },
              signal(sig) { this.running = false; signals.push(sig) },
              monitor() { return Promise.resolve() },
              getTcpPort() { return {fetch: () => new Response(null, {status: 204})} },
            }
            const ctx = {container, exports: {Storage: () => "storage", Provider: () => "provider"}}
            const next = {...env}
            const versions = new URL(req.url).pathname === "/profile-settings"
              ? ["active", "add-profile", "active", "remove-profile"]
              : new URL(req.url).pathname === "/provider-settings"
              ? ["active", "active", "rotate", "remove"] : ["active", "active", "revoke"]
            for (const version of versions) {
              if (version === "revoke") delete next.PJEVO_REVIEWER_ID
              if (version === "rotate") next.PJEVO_PROVIDER_TOKEN = "x".repeat(32)
              if (version === "remove") delete next.PJEVO_PROVIDER_TOKEN
              if (version === "add-profile") next.PJEVO_PROVIDER_PROFILE_JSON = JSON.stringify({domain:"songs.example"})
              if (version === "remove-profile") delete next.PJEVO_PROVIDER_PROFILE_JSON
              const actor = Object.create(Library.prototype, {ctx: {value: ctx}, env: {value: next}})
              await actor.fetch(req.clone())
            }
            return Response.json({launches, signals, intercepts})
          }
          export default {
            fetch(req, env, ctx) {
              if (new URL(req.url).hostname === 'test-container.internal')
                return simulateRelease(req, env)
              if (new URL(req.url).hostname === 'storage.internal')
                return ctx.exports.Storage({props: {}}).fetch(req)
              if (new URL(req.url).hostname === 'provider.internal')
                return ctx.exports.Provider({props: {}}).fetch(req)
              return app.fetch(req, {...env, ASSETS: {
                fetch: () => new Response("app", {headers: {"ETag": '"abc"'}}),
              }}, ctx)
            }
          }`,
      },
      { type: "ESModule", path: "edge.js",
        contents: await (await import("node:fs/promises")).readFile(
          ".cloudflare/output/v1/workers/default/bundle/index.js", "utf8") },
    ],
    compatibilityDate: "2026-12-18",
    outboundService,
    bindings: {
      PJEVO_PUBLIC_ORIGIN: origin, PREVIEW_PASSWORD: "preview-password", PROCESSORS: "{}",
      ...(provider === undefined ? {} : {PJEVO_PROVIDER_ORIGIN: provider}),
      ...(reviewer === undefined ? {} : {PJEVO_REVIEWER_ID: reviewer}),
      ...service,
    },
    r2Buckets: ["LIBRARY"],
  }))
  t.after(() => mf.dispose())
  return mf
}

test("Cloudflare preview gate and private conditional R2 writes", async t => {
  const mf = await preview(t)
  const request = (path, headers = {}) => mf.dispatchFetch(origin + path, {headers})
  assert.equal((await request("/api/account")).status, 401)
  assert.equal((await request("/processor/v1/split", {Authorization: credentials})).status, 401)
  assert.equal((await request("/api/account", {Authorization: credentials, Origin: "https://wrong.test"})).status, 403)
  const key = "http://storage.internal/v1/current"
  const store = (body, headers = {}) => mf.dispatchFetch(key, {method: "PUT", headers, body})
  assert.equal((await mf.dispatchFetch(key)).status, 404)
  const first = await store("first")
  assert.equal(first.status, 201)
  const tag = first.headers.get("etag")
  assert.ok(tag)
  assert.equal((await store("duplicate")).status, 412)
  assert.equal((await store("second", {"If-Match": tag})).status, 201)
  assert.equal((await store("stale", {"If-Match": tag})).status, 412)
  assert.equal(await (await mf.dispatchFetch(key)).text(), "second")
  assert.equal((await mf.dispatchFetch("http://storage.internal/v1/arbitrary")).status, 404)
})

for (const provider of [undefined, "https://catalog.example.org:8443"]) {
  test("Static headers and direct links with " + (provider ?? "no provider"), async t => {
    const mf = await preview(t, provider)
    const headers = {Authorization: credentials}
    const res = await mf.dispatchFetch(origin + "/songs", {headers})
    assert.equal(res.status, 200)
    assert.equal(await res.text(), "app")
    assert.equal(res.headers.get("etag"), '"abc"')
    assert.equal(res.headers.get("x-content-type-options"), "nosniff")
    assert.equal(res.headers.get("x-frame-options"), "DENY")
    assert.equal(res.headers.get("referrer-policy"), "no-referrer")
    const extra = provider ? " " + provider : ""
    assert.equal(res.headers.get("content-security-policy"),
      `default-src 'self'; style-src 'self' 'unsafe-inline'; font-src 'self' data:; img-src 'self' data:${extra}; connect-src 'self'${extra}; media-src 'self' blob:; object-src 'none'; frame-ancestors 'none'`)
    const external = {...headers, "Sec-Fetch-Site": "cross-site"}
    assert.equal((await mf.dispatchFetch(origin + "/asset.js", {headers: external})).status, 403)
    const link = {...external, "Sec-Fetch-Dest": "document", "Sec-Fetch-Mode": "navigate"}
    assert.equal((await mf.dispatchFetch(origin + "/songs", {headers: link})).status, 200)
    for (const path of ["/api/account", "/media/file"]) {
      assert.equal((await mf.dispatchFetch(origin + path, {headers: link})).status, 403)
    }
  })
}

test("Invalid and same-origin catalog settings fail closed", async t => {
  for (const provider of [origin, "http://catalog.test", "https://catalog.test/", "https://*.test",
                          "https://catalog.test:0", "https://catalog.test; connect-src *"]) {
    const mf = await preview(t, provider)
    const res = await mf.dispatchFetch(origin + "/", {headers: {Authorization: credentials}})
    assert.equal(res.status, 503)
  }
})

test("Only a server binding sets the reviewer and a settings-only release revokes it", async t => {
  const reviewer = "a".repeat(32)
  const catalog = "https://catalog.example.org"
  const mf = await preview(t, catalog, reviewer)
  const req = await mf.dispatchFetch("https://test-container.internal/api/health", {
    headers: {"X-Pjevo-Reviewer-ID": "b".repeat(32)},
  })
  if (!req.ok) assert.fail(await req.text())
  const {launches, signals} = await req.json()
  assert.deepEqual(signals, [15])
  assert.equal(launches.length, 2)
  assert.equal(launches[0].env.PJEVO_REVIEWER_ID, reviewer)
  assert.ok(!Object.hasOwn(launches[1].env, "PJEVO_REVIEWER_ID"))
  for (const launch of launches) {
    assert.equal(launch.enableInternet, false)
    assert.equal(launch.env.PJEVO_PROVIDER_ORIGIN, catalog)
    assert.ok(!JSON.stringify(launch.labels).includes(reviewer))
  }
  const asset = await mf.dispatchFetch(origin + "/", {headers: {Authorization: credentials}})
  assert.ok(!JSON.stringify([...asset.headers]).includes(reviewer))
  assert.ok(!(await asset.text()).includes(reviewer))
})

const api = "https://service.example.org"
const relay = "http://provider.internal"
const token = "test_" + "Z-".repeat(21)
const privateSettings = {PJEVO_PROVIDER_API: api, PJEVO_PROVIDER_TOKEN: token}
const json = {method: "POST", headers: {"Content-Type": "application/json"}, body: "{}"}

test("Adding or removing a catalog profile renews the container without putting it in labels", async t => {
  const mf = await preview(t, undefined, undefined, privateSettings)
  const reply = await mf.dispatchFetch("https://test-container.internal/profile-settings")
  const {launches, signals} = await reply.json()
  assert.deepEqual(signals, [15, 15])
  assert.deepEqual(launches.map(l => l.env.PJEVO_PROVIDER_PROFILE_JSON),
    [undefined, JSON.stringify({domain: "songs.example"}), undefined])
  for (const l of launches) assert.ok(!JSON.stringify(l.labels).includes("songs.example"))
})

test("Provider is private and changing or revoking its token renews the container", async t => {
  const mf = await preview(t, undefined, "a".repeat(32), privateSettings)
  const info = await mf.dispatchFetch("https://test-container.internal/provider-settings")
  const {launches, signals, intercepts} = await info.json()
  assert.deepEqual(signals, [15, 15])
  assert.equal(launches.length, 3)
  assert.deepEqual(intercepts.filter(([host]) => host === "provider.internal"), [
    ["provider.internal", "provider"], ["provider.internal", "provider"],
  ])
  for (const [i, launch] of launches.entries()) {
    assert.equal(launch.enableInternet, false)
    assert.equal(launch.env.PJEVO_PROVIDER_API, i === 2 ? undefined : relay)
    assert.equal(launch.env.PJEVO_REVIEWER_ID, "a".repeat(32))
    assert.equal(launch.env.PJEVO_PROVIDER_TOKEN, undefined)
    assert.ok(!JSON.stringify(launch).includes(token))
    assert.ok(!JSON.stringify(launch).includes(api))
  }
  const asset = await mf.dispatchFetch(origin + "/songs", {headers: {Authorization: credentials}})
  assert.equal(asset.status, 200)
  const page = JSON.stringify([...asset.headers]) + await asset.text()
  for (const value of [api, relay, token]) assert.ok(!page.includes(value))
  assert.equal((await mf.dispatchFetch(origin + "/v1/audio", json)).status, 401)
  const publicRequest = await mf.dispatchFetch(origin + "/v1/audio",
    {...json, headers: {...json.headers, Authorization: credentials}})
  assert.equal(await publicRequest.text(), "app")
})

test("An incomplete provider stays disabled and incompatible settings fail closed", async t => {
  for (const key of [undefined, "short", "a".repeat(129), " ".repeat(48)]) {
    const mf = await preview(t, undefined, undefined, {
      PJEVO_PROVIDER_API: api, ...(key === undefined ? {} : {PJEVO_PROVIDER_TOKEN: key}),
    })
    const info = await mf.dispatchFetch("https://test-container.internal/api/health")
    const {launches, intercepts} = await info.json()
    assert.equal(launches[0].env.PJEVO_PROVIDER_API, undefined)
    assert.deepEqual(intercepts, [["storage.internal", "storage"]])
    assert.equal((await mf.dispatchFetch(relay + "/v1/audio", json)).status, 503)
  }
  for (const bad of [{PJEVO_PROVIDER_ORIGIN: "https://catalog.example.org"},
                     {PJEVO_PROVIDER_API: origin}, {PJEVO_PROVIDER_API: "http://invalid.test"}]) {
    const mf = await preview(t, undefined, undefined, {...privateSettings, ...bad})
    const res = await mf.dispatchFetch(origin + "/", {headers: {Authorization: credentials}})
    assert.equal(res.status, 503)
  }
})

test("Only approved JSON calls reach the configured provider and redirects never carry secrets", async t => {
  const seen = []
  const mf = await preview(t, undefined, undefined, privateSettings, async req => {
    seen.push({url: req.url, method: req.method, headers: req.headers, body: await req.text()})
    if (req.url.endsWith("/artwork")) return Response.redirect("https://another.test/out", 307)
    if (req.url.endsWith("/lyrics")) return new Response("limited", {
      status: 429, headers: {"Retry-After": "123", "Set-Cookie": "bad=1"},
    })
    return Response.json({ok: true})
  })
  for (const path of ["/v1/tokens", "/v1/audio?url=unsafe", "/v1/audio/", "/v1/%61udio"])
    assert.equal((await mf.dispatchFetch(relay + path, json)).status, 404)
  const path = relay + "/v1/audio"
  assert.equal((await mf.dispatchFetch(path)).status, 404)
  for (const body of ["", "invalid", "[]", JSON.stringify({q: "a".repeat(16384)})])
    assert.equal((await mf.dispatchFetch(path, {...json, body})).status, 400)
  assert.equal((await mf.dispatchFetch(path, {...json, headers: {}})).status, 400)
  assert.equal(seen.length, 0)
  const body = JSON.stringify({q: "pjesma č", surface: "music"})
  for (const name of ["search", "resolve", "suggestions", "alternates", "lyrics", "artwork"]) {
    const payload = name === "search" ? body + " ".repeat(16384 - Buffer.byteLength(body)) : body
    const res = await mf.dispatchFetch(relay + "/v1/" + name, {...json, body: payload,
      headers: {...json.headers, Cookie: "visitor", Authorization: "Bearer client", Origin: origin,
        "X-Pjevo-Account": "id", "X-Pjevo-Play": "private", "X-Forwarded-For": "spoofed"},
    })
    const request = seen.at(-1)
    assert.equal(request.url, api + "/v1/" + name)
    assert.equal(request.method, "POST")
    assert.equal(request.body, payload)
    assert.equal(request.headers.get("Content-Length"), String(Buffer.byteLength(payload)))
    assert.equal(request.headers.get("Authorization"), "Bearer " + token)
    for (const key of ["Cookie", "Origin", "X-Pjevo-Account", "X-Pjevo-Play", "X-Forwarded-For"])
      assert.equal(request.headers.get(key), null)
    if (name === "artwork") {
      assert.equal(res.status, 502)
      assert.equal(res.headers.get("Location"), null)
      continue
    }
    assert.equal(res.headers.get("Cache-Control"), "no-store")
    if (name === "lyrics") {
      assert.equal(res.status, 429)
      assert.equal(res.headers.get("Retry-After"), "123")
      assert.equal(res.headers.get("Set-Cookie"), null)
      assert.equal(await res.text(), "limited")
    } else assert.deepEqual(await res.json(), {ok: true})
  }
  assert.equal(seen.length, 6)
})

test("Relay streams audio larger than the Worker heap without buffering it", async t => {
  const bytes = 150 * 1024 * 1024
  const prefix = Buffer.from('{"progress":25}\n{"size":' + bytes + '}\n')
  const mf = await preview(t, undefined, undefined, privateSettings, req => {
    assert.equal(req.url, api + "/v1/audio")
    let remaining = bytes
    return new Response(new ReadableStream({
      start(controller) { controller.enqueue(prefix) },
      pull(controller) {
        const n = Math.min(256 * 1024, remaining)
        controller.enqueue(new Uint8Array(n).fill(0xff))
        remaining -= n
        if (!remaining) controller.close()
      },
    }), {headers: {"Content-Type": "application/octet-stream"}})
  })
  const res = await mf.dispatchFetch(relay + "/v1/audio", json)
  assert.equal(res.status, 200)
  assert.equal(res.headers.get("Content-Type"), "application/octet-stream")
  let total = 0
  for await (const chunk of res.body) {
    if (total < prefix.length) {
      const end = Math.min(total + chunk.length, prefix.length)
      assert.deepEqual(Buffer.from(chunk.subarray(0, end - total)), prefix.subarray(total, end))
    }
    total += chunk.length
    if (total > prefix.length) assert.equal(chunk.at(-1), 0xff)
  }
  assert.equal(total, bytes + prefix.length)
})
