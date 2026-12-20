import { test } from "node:test"
import assert from "node:assert/strict"
import { preview, origin } from "./runtime.mjs"

test("HTTP upgrades only public TV entry pages on the configured host", async (t) => {
  const mf = await preview(t)
  const http = origin.replace("https:", "http:")
  const request = (url, method = "GET") => mf.dispatchFetch(url, { method, redirect: "manual" })
  for (const path of ["/", "/tv", "/tv/?retry=1"]) {
    for (const method of ["GET", "HEAD"]) {
      const res = await request(http + path, method)
      assert.equal(res.status, 308)
      assert.equal(res.headers.get("location"), origin + path)
    }
  }
  for (const path of ["/api/health", "/media/file", "/processor/v2/events", "/assets/app.js"])
    assert.equal((await request(http + path)).status, 403)
  assert.equal((await request(http + "/", "POST")).status, 403)
  assert.equal((await request("http://different.example.org/tv")).status, 403)
})

test("Public pages and protected routes never prompt for a browser password", async (t) => {
  const mf = await preview(t)
  for (const [path, status] of [
    ["/", 200],
    ["/assets/app.js", 200],
    ["/api/account", 401],
    ["/media/file", 401],
    ["/processor/v2/claim", 401],
  ]) {
    const res = await mf.dispatchFetch(origin + path)
    assert.equal(res.status, status, path)
    assert.equal(res.headers.has("WWW-Authenticate"), false, path)
  }
  const health = await mf.dispatchFetch(origin + "/api/health")
  assert.equal(health.status, 200, await health.clone().text())
  assert.equal((await health.json()).accounts, true)

  // Browsers may keep sending cached credentials after the challenge is removed.
  const headers = { Authorization: "Basic " + btoa("pjevo:stale") }
  assert.equal((await mf.dispatchFetch(origin + "/", { headers })).status, 200)
  assert.equal((await mf.dispatchFetch(origin + "/api/account", { headers })).status, 401)
  assert.equal((await mf.dispatchFetch(origin + "/processor/v2/claim", { headers })).status, 401)
})

for (const provider of [undefined, "https://catalog.example.org:8443"]) {
  test("Static headers and direct links with " + (provider ?? "no provider"), async (t) => {
    const mf = await preview(t, provider)
    const res = await mf.dispatchFetch(origin + "/songs")
    assert.equal(res.status, 200)
    assert.equal(await res.text(), "app")
    assert.equal(res.headers.get("etag"), '"abc"')
    assert.equal(res.headers.get("x-content-type-options"), "nosniff")
    assert.equal(res.headers.get("x-frame-options"), "DENY")
    assert.equal(res.headers.get("referrer-policy"), "no-referrer")
    const extra = provider ? " " + provider : ""
    assert.equal(
      res.headers.get("content-security-policy"),
      `default-src 'self'; style-src 'self' 'unsafe-inline'; font-src 'self' data:; img-src 'self' data:${extra}; connect-src 'self'${extra}; media-src 'self' blob:; object-src 'none'; frame-ancestors 'none'`,
    )
    const external = { "Sec-Fetch-Site": "cross-site" }
    for (const [file, decoder] of [["opusWorker-aB_123.js", true], ["main-abc.js", false], ["opusWorker-abc.html", false]]) {
      const asset = await mf.dispatchFetch(origin + "/assets/" + file)
      const csp = asset.headers.get("content-security-policy")
      assert.equal(csp.includes("'wasm-unsafe-eval'"), decoder)
      assert.equal(asset.headers.get("cache-control")?.includes("immutable") ?? false, decoder)
      assert.equal(csp.includes("'unsafe-eval'"), false)
    }
    assert.equal((await mf.dispatchFetch(origin + "/asset.js", { headers: external })).status, 403)
    const link = { ...external, "Sec-Fetch-Dest": "document", "Sec-Fetch-Mode": "navigate" }
    assert.equal((await mf.dispatchFetch(origin + "/songs", { headers: link })).status, 200)
    for (const path of ["/api/account", "/media/file"]) {
      assert.equal((await mf.dispatchFetch(origin + path, { headers: link })).status, 403)
    }
  })
}

test("Invalid and same-origin catalog settings fail closed", async (t) => {
  for (const provider of [
    origin,
    "http://catalog.test",
    "https://catalog.test/",
    "https://*.test",
    "https://catalog.test:0",
    "https://catalog.test; connect-src *",
  ]) {
    const mf = await preview(t, provider)
    const res = await mf.dispatchFetch(origin + "/")
    assert.equal(res.status, 503)
  }
})

const api = "https://service.example.org"
const relay = "http://provider.internal"
const token = "test_" + "Z-".repeat(21)
const privateSettings = { PJEVO_PROVIDER_API: api, PJEVO_PROVIDER_TOKEN: token }
const json = { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" }

test("Provider credentials stay private", async (t) => {
  const mf = await preview(t, undefined, "a".repeat(32), privateSettings)
  const asset = await mf.dispatchFetch(origin + "/songs")
  assert.equal(asset.status, 200)
  const page = JSON.stringify([...asset.headers]) + (await asset.text())
  for (const value of [api, relay, token]) assert.ok(!page.includes(value))
  assert.equal((await mf.dispatchFetch(origin + "/v1/audio", json)).status, 403)
})

test("An incomplete provider stays disabled and incompatible settings fail closed", async (t) => {
  for (const key of [undefined, "short", "a".repeat(129), " ".repeat(48)]) {
    const mf = await preview(t, undefined, undefined, {
      PJEVO_PROVIDER_API: api,
      ...(key === undefined ? {} : { PJEVO_PROVIDER_TOKEN: key }),
    })
    assert.equal((await mf.dispatchFetch(relay + "/v1/audio", json)).status, 503)
  }
  for (const bad of [
    { PJEVO_PROVIDER_ORIGIN: "https://catalog.example.org" },
    { PJEVO_PROVIDER_API: origin },
    { PJEVO_PROVIDER_API: "http://invalid.test" },
  ]) {
    const mf = await preview(t, undefined, undefined, { ...privateSettings, ...bad })
    const res = await mf.dispatchFetch(origin + "/")
    assert.equal(res.status, 503)
  }
})

test("Only approved JSON calls reach the configured provider and redirects never carry secrets", async (t) => {
  const seen = []
  const mf = await preview(t, undefined, undefined, privateSettings, async (req) => {
    seen.push({ url: req.url, method: req.method, headers: req.headers, body: await req.text() })
    if (req.url.endsWith("/artwork")) return Response.redirect("https://another.test/out", 307)
    if (req.url.endsWith("/lyrics"))
      return new Response("limited", {
        status: 429,
        headers: { "Retry-After": "123", "Set-Cookie": "bad=1" },
      })
    return Response.json({ ok: true })
  })
  for (const path of ["/v1/tokens", "/v1/audio?url=unsafe", "/v1/audio/", "/v1/%61udio"])
    assert.equal((await mf.dispatchFetch(relay + path, json)).status, 404)
  const path = relay + "/v1/audio"
  assert.equal((await mf.dispatchFetch(path)).status, 404)
  for (const body of ["", "invalid", "[]", JSON.stringify({ q: "a".repeat(16384) })])
    assert.equal((await mf.dispatchFetch(path, { ...json, body })).status, 400)
  assert.equal((await mf.dispatchFetch(path, { ...json, headers: {} })).status, 400)
  assert.equal(seen.length, 0)
  const body = JSON.stringify({ q: "pjesma č", surface: "music" })
  for (const name of ["search", "resolve", "suggestions", "alternates", "lyrics", "artwork"]) {
    const payload = name === "search" ? body + " ".repeat(16384 - Buffer.byteLength(body)) : body
    const res = await mf.dispatchFetch(relay + "/v1/" + name, {
      ...json,
      body: payload,
      headers: {
        ...json.headers,
        Cookie: "visitor",
        Authorization: "Bearer client",
        Origin: origin,
        "X-Pjevo-Account": "id",
        "X-Pjevo-Play": "private",
        "X-Forwarded-For": "spoofed",
      },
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
    } else assert.deepEqual(await res.json(), { ok: true })
  }
  assert.equal(seen.length, 6)
})

test("Relay streams audio larger than the Worker heap without buffering it", async (t) => {
  const bytes = 150 * 1024 * 1024
  const prefix = Buffer.from('{"progress":25}\n{"size":' + bytes + "}\n")
  const mf = await preview(t, undefined, undefined, privateSettings, (req) => {
    assert.equal(req.url, api + "/v1/audio")
    let remaining = bytes
    return new Response(
      new ReadableStream({
        start(controller) {
          controller.enqueue(prefix)
        },
        pull(controller) {
          const n = Math.min(256 * 1024, remaining)
          controller.enqueue(new Uint8Array(n).fill(0xff))
          remaining -= n
          if (!remaining) controller.close()
        },
      }),
      { headers: { "Content-Type": "application/octet-stream" } },
    )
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

const otherKey = "second-token".repeat(4)
const registry = {
  PJEVO_PROVIDER_SERVICES: JSON.stringify({
    tracks: { worker: "track-source", priority: 1, legacyIds: true },
    disabled: { worker: "offline-source", enabled: false },
    albums: { worker: "album-source", priority: 2, namespace: "tracks" },
  }),
  PJEVO_PROVIDER_TOKENS_JSON: JSON.stringify({ tracks: token, albums: otherKey }),
}

test("Private catalog scopes routes, identities and credentials by plugin", async (t) => {
  const calls = []
  let external = 0
  const capture = (binding) => async (req) => {
    calls.push({ binding, url: req.url, method: req.method, headers: req.headers, body: await req.text() })
    return new Response("busy", { status: 429, headers: { "Retry-After": "5", "Set-Cookie": "bad" } })
  }
  const mf = await preview(
    t,
    undefined,
    undefined,
    registry,
    () => {
      external++
      return new Response(null, { status: 500 })
    },
    { CATALOG_0: capture("albums"), CATALOG_2: capture("tracks") },
  )
  const result = await mf.dispatchFetch(relay + "/tracks/v1/audio", {
    ...json,
    headers: { ...json.headers, Cookie: "never", Authorization: "Bearer user", "X-Pjevo-Play": "private" },
  })
  assert.equal(result.status, 429)
  assert.equal(result.headers.get("Retry-After"), "5")
  assert.equal(result.headers.get("Set-Cookie"), null)
  assert.equal(await result.text(), "busy")
  await mf.dispatchFetch(relay + "/albums/v1/manifest")
  for (const path of [
    "/disabled/v1/audio",
    "/unknown/v1/audio",
    "/tracks/v1/manifest",
    "/tracks/v1/search?q=x",
  ])
    assert.equal((await mf.dispatchFetch(relay + path, json)).status, 404)
  assert.equal((await mf.dispatchFetch(relay + "/tracks/v1/audio")).status, 404)
  assert.equal((await mf.dispatchFetch(relay + "/v1/audio", json)).status, 503)
  assert.deepEqual(
    calls.map((c) => [c.binding, c.url, c.method, c.body, c.headers.get("Authorization")]),
    [
      ["tracks", relay + "/v1/audio", "POST", "{}", "Bearer " + token],
      ["albums", relay + "/v1/manifest", "GET", "", "Bearer " + otherKey],
    ],
  )
  for (const header of ["Cookie", "X-Pjevo-Play"]) assert.equal(calls[0].headers.get(header), null)
  assert.equal(external, 0)
})

test("Missing bindings and invalid registries fail closed", async (t) => {
  const missing = await preview(t, undefined, undefined, registry)
  assert.equal((await missing.dispatchFetch(relay + "/tracks/v1/audio", json)).status, 503)
  for (const bad of [
    { PJEVO_PROVIDER_API: api },
    { PJEVO_PROVIDER_SERVICES: '{"tracks":{"worker":"pjevo"}}' },
    { PJEVO_PROVIDER_TOKENS_JSON: "{}" },
    { PJEVO_PROVIDER_TOKENS_JSON: JSON.stringify({ tracks: token, albums: token }) },
    { PJEVO_PROVIDER_SERVICES: '{"bad-":{"worker":"source"}}' },
    {
      PJEVO_PROVIDER_SERVICES:
        '{"tracks":{"worker":"one","legacyIds":true},"albums":{"worker":"two","legacyIds":true}}',
    },
  ]) {
    const invalid = await preview(t, undefined, undefined, { ...registry, ...bad })
    assert.equal((await invalid.dispatchFetch(origin)).status, 503)
  }
})
