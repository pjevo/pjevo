import assert from "node:assert/strict"
import test from "node:test"
import { setTimeout as delay } from "node:timers/promises"
import { origin, preview, json, processorEnv, worker } from "./runtime.mjs"

async function guest(mf) {
  const headers = { Origin: origin, "Content-Type": "application/json" }
  const request = (path, body) => mf.dispatchFetch(origin + "/api/" + path, {
    headers, method: body === undefined ? "GET" : "POST", body: JSON.stringify(body),
  })
  const session = await request("account/session", {})
  headers.Cookie = session.headers.get("Set-Cookie").split(";")[0]
  headers["X-Pjevo-Account"] = (await json(session)).id
  const send = (path, body, status) => json(request(path, body), status)
  return { headers, request, send }
}

test("Account sync returns only current preferences, playlists and balance for the live account", async (t) => {
  const mf = await preview(t, undefined, undefined, { TEST_CLOCK: "1" })
  const a = await guest(mf), b = await guest(mf)
  const initial = await a.request("account/sync")
  assert.equal(initial.headers.get("Cache-Control"), "private, no-store")
  assert.deepEqual(await json(initial), {
    balance: await a.send("account/balance"), preferences: {}, playlists: [],
  })
  const list = await a.send("playlists", { name: "Local songs" })
  const prefs = { queue: JSON.stringify(["test"]) }
  await a.send("account/preferences", { values: prefs, base: { queue: null } })
  assert.deepEqual(await a.send("account/sync"), {
    balance: await a.send("account/balance"), preferences: prefs, playlists: [list],
  })
  assert.deepEqual(await b.send("account/sync"), {
    balance: await b.send("account/balance"), preferences: {}, playlists: [],
  })
  b.headers["X-Pjevo-Account"] = a.headers["X-Pjevo-Account"]
  await b.send("account/sync", undefined, 401)
  await a.send("account/sync", {}, 404)
  a.headers["X-Test-Time"] = String(Date.now() + 181 * 86_400_000)
  await a.send("account/sync", undefined, 401)
})

test("Only opted-in text searches go to the selected processor and respect cooldowns", async (t) => {
  const calls = [], dispatched = []
  const mf = await preview(t, undefined, undefined, {
    ...processorEnv, PJEVO_SEARCH_PROCESSOR: "mac",
    PJEVO_PROVIDER_SERVICES: JSON.stringify({ studio: { worker: "music-service" } }),
    PJEVO_PROVIDER_TOKENS_JSON: JSON.stringify({ studio: "z".repeat(40) }),
  }, undefined, {
    CATALOG_0: async req => {
      if (req.url.endsWith("/manifest")) return Response.json({
        protocolVersion: 1, transport: "private-post", id: "studio", name: "Studio",
        capabilities: ["search", "resolve", "charts"], domains: ["music.example.org"], audioDelivery: "processor",
      })
      const { q, url } = await req.json()
      calls.push(q ?? url)
      return Response.json([{ externalId: "regular", title: "Service" }])
    },
  })
  const a = await guest(mf)
  const path = "search?q="
  assert.equal((await a.send(path + "offline"))[0].title, "Service")
  const res = await mf.dispatchFetch(origin + "/processor/v2/events", {
    headers: { ...worker, Upgrade: "websocket", "X-Pjevo-Search": "studio" },
  })
  const ws = res.webSocket
  ws.accept()
  t.after(() => ws.close())
  ws.addEventListener("message", ev => {
    if (ev.data === "work") return
    const frame = JSON.parse(ev.data)
    assert.deepEqual(Object.keys(frame).sort(), ["id", "provider", "q", "surface"])
    const { id, provider, surface, q } = frame
    assert.equal(provider, "studio")
    dispatched.push(q)
    const reply = q === "busy" ? { retryAfter: 30 } : q === "bad" ? { items: [{}] } :
      { items: [{ externalId: "ok", title: surface, secret: "discard" }] }
    ws.send(JSON.stringify({ id, ...reply }))
  })
  const [hit] = await a.send(path + "live")
  assert.equal(hit.externalId, "studio~ok")
  assert.equal(hit.title, "music")
  assert.equal(hit.secret, undefined)
  assert.deepEqual(await a.send(path + "live"), [hit])
  assert.equal((await a.send(path + "live&source=video"))[0].catalogSource, "video")
  for (const q of ["bad", "__pjevo_global_top__", "https://music.example.org/private"])
    assert.equal((await a.send(path + q))[0].title, "Service")
  for (const q of ["busy", "blocked"]) await a.send(path + q, undefined, 429)
  assert.deepEqual(dispatched, ["live", "live", "bad", "busy"])
  assert.deepEqual(calls, ["offline", "bad", "__pjevo_global_top__", "https://music.example.org/private"])
})

test("Catalog shares validated provider results only, with expiry, cooldown and per-viewer suggestions", async (t) => {
  const calls = []
  const services = {
    TEST_CLOCK: "1",
    PJEVO_PROVIDER_SERVICES: JSON.stringify({ studio: { worker: "music-service" } }),
    PJEVO_PROVIDER_TOKENS_JSON: JSON.stringify({ studio: "z".repeat(40) }),
  }
  const mf = await preview(t, undefined, undefined, services, undefined, {
    CATALOG_0: async (req) => {
      const op = new URL(req.url).pathname.split("/").pop()
      if (op === "manifest")
        return Response.json({
          protocolVersion: 1, transport: "private-post", id: "studio", name: "Studio",
          capabilities: ["search", "artwork", "suggestions", "resolve"],
          surfaces: ["music", "video"], domains: ["music.example.org"],
        })
      const args = await req.json()
      calls.push([op, args.q ?? args.externalId])
      if (op === "suggestions" && args.externalId === "next" &&
        calls.filter(([action, key]) => action === op && key === "next").length === 1)
        return new Response(null, { status: 502, headers: { "X-Pjevo-Catalog-Outcome": "private text" } })
      if (args.q === "limited") return new Response(null, { status: 429, headers: { "Retry-After": "5" } })
      if (args.q === "invalid") return Response.json([{ title: "No ID" }])
      if (op === "artwork") {
        await delay(25)
        const type = args.externalId === "bad" ? "text/html" : "image/png"
        return new Response("pixels", { headers: { "Content-Type": type } })
      }
      if (op === "search") await delay(25)
      return Response.json([{ title: "Example", externalId: op === "suggestions" ? "next" : "seed" }])
    },
  })
  const hits = (op, key) => calls.filter(([action, id]) => action === op && id === key).length
  const a = await guest(mf), b = await guest(mf)
  const now = Date.now()
  a.headers["X-Test-Time"] = String(now)
  const path = "search?q=example"
  const [first, second] = await Promise.all([a.send(path), b.send(path)])
  assert.deepEqual(first, second)
  assert.equal(hits("search", "example"), 1)
  assert.deepEqual(await b.send(path), first)
  assert.equal(hits("search", "example"), 1)
  assert.equal((await a.send(path + "&source=video"))[0].catalogSource, "video")
  assert.equal(hits("search", "example"), 2)
  const cover = "artwork/studio~seed"
  for (const result of await Promise.all([a.request(cover), b.request(cover)])) {
    assert.equal(result.headers.get("Cache-Control"), "private, no-store")
    assert.equal(await result.text(), "pixels")
  }
  assert.equal(await (await b.request(cover)).text(), "pixels")
  assert.equal(hits("artwork", "seed"), 1)
  assert.equal((await mf.dispatchFetch(origin + "/api/" + cover)).status, 401)

  const seed = await a.send("requests", first[0])
  await b.send("requests", first[0])
  const next = await a.send("requests", { title: "Next", externalId: "studio~next" })
  const suggestions = "suggestions?after=" + seed.id
  assert.equal((await a.send(suggestions)).items[0].id, next.id)
  assert.equal((await b.send(suggestions)).items[0].id, undefined)
  assert.deepEqual((await b.send(suggestions + "&exclude=studio~next")).items, [])
  assert.equal(hits("suggestions", "seed"), 1)
  const retry = "suggestions?after=" + next.id
  assert.equal((await a.send(retry)).catalogUnavailable, true)
  assert.equal((await a.send(retry)).catalogUnavailable, undefined)
  assert.equal(hits("suggestions", "next"), 2)

  for (let i = 0; i < 2; i++) {
    await a.send("search?q=invalid", undefined, 400)
    await a.send("search?q=https://music.example.org/private")
    assert.equal((await a.request("artwork/studio~bad")).status, 404)
  }
  assert.equal(hits("search", "invalid"), 2)
  assert.equal(hits("artwork", "bad"), 2)
  assert.equal(hits("resolve", undefined), 2)
  await a.send("search?q=limited", undefined, 429)
  await a.send(path, undefined, 429)
  assert.equal(hits("search", "example"), 2)
  a.headers["X-Test-Time"] = String(now + 61_000)
  await a.send(path)
  assert.equal(hits("search", "example"), 3)
  assert.equal(await (await a.request(cover)).text(), "pixels")
  assert.equal(hits("artwork", "seed"), 2)
})
