import { test } from "node:test"
import assert from "node:assert/strict"
import { createHash, randomBytes } from "node:crypto"
import { preview, origin } from "./runtime.mjs"

const digest = (data) => createHash("sha256").update(data).digest("hex")
const secret = randomBytes(32).toString("hex")
const processor = randomBytes(32).toString("hex")
const auth = { Authorization: "Bearer mac." + processor, "X-Pjevo-Migration": secret }
const settings = {
  PROCESSORS: JSON.stringify({ mac: processor }),
  PJEVO_MUSICBRAINZ: "0",
  PJEVO_MIGRATION_WINDOW: `${Date.now() + 3600000}:${digest(secret)}`,
}
const id = "1".repeat(32)
const path = (key = id) => origin + "/processor/v2/migrate/" + key + "/"

function fixture() {
  const bytes = { source: Buffer.from("synthetic recording") }
  for (const [i, name] of ["original", "lead", "backing", "instrumental"].entries()) {
    const frame = Buffer.alloc(42)
    frame.write("fLaC")
    frame.writeUIntBE(34, 5, 3)
    frame.writeUInt32BE((44100 << 12) + (1 << 9) + (15 << 4), 18)
    frame.writeUInt32BE(44100 * 20, 22)
    frame[41] = i
    bytes[name] = frame
  }
  const files = Object.fromEntries(
    Object.entries(bytes).map(([name, data]) => [name, { size: data.length, parts: [digest(data)] }]),
  )
  const song = {
    id, title: "Test", artist: "Example", album: "Night",
    externalId: "test-recording", duration: 20, createdAt: Date.now() - 60000,
  }
  const version = {
    lyrics: [{ start: 1, end: 4, text: "Sample", words: [{ start: 1, end: 3, text: "Sample" }] }],
    catalogLyrics: [{ start: 0.9, end: 4, text: "Sample" }],
    credit: "Fixture",
    singers: { count: 2, segments: [{ start: 1, end: 4, singer: 2 }] },
  }
  return { bytes, payload: { song, version, files } }
}

async function json(response) {
  const res = await response
  const raw = await res.text()
  assert.equal(res.status, 200, raw.slice(0, 250))
  return JSON.parse(raw)
}

function post(mf, url, data, headers = auth) {
  return mf.dispatchFetch(url, {
    method: "POST",
    headers: { ...headers, "Content-Type": "application/json" },
    body: JSON.stringify(data),
  })
}

function put(mf, name, data, checksum = digest(data)) {
  return mf.dispatchFetch(path() + name + "/0", {
    method: "PUT", headers: { ...auth, "X-Content-SHA256": checksum }, body: data,
  })
}

async function reject(response, statuses = [400, 409, 422]) {
  const res = await response
  assert.ok(statuses.includes(res.status), "Unexpected status " + res.status)
  await res.body?.cancel()
}

test("Prepared song imports require both credentials and an active migration window", async (t) => {
  const mf = await preview(t, undefined, undefined, settings)
  const { payload } = fixture()
  const denied = (headers) => reject(post(mf, path() + "begin", payload, headers), [401, 403, 404])
  await denied({ Origin: origin })
  await denied({ Authorization: auth.Authorization })
  await denied({ "X-Pjevo-Migration": secret })
  await denied({ ...auth, Origin: origin })
  await denied({ ...auth, "X-Pjevo-Migration": "0".repeat(64) })
  await mf.reconfigure({ PJEVO_MIGRATION_WINDOW: `${Date.now() - 1}:${digest(secret)}` })
  await denied(auth)
  await mf.reconfigure({ PJEVO_MIGRATION_WINDOW: "" })
  await denied(auth)
})

test("Prepared songs resume verified chunks and publish once without a job or debit", async (t) => {
  const mf = await preview(t, undefined, undefined, settings)
  const { bytes, payload } = fixture()
  const headers = { Origin: origin }
  const session = await post(mf, origin + "/api/account/session", {}, headers)
  const guest = await json(session)
  headers.Cookie = session.headers.get("Set-Cookie").split(";")[0]
  headers["X-Pjevo-Account"] = guest.id
  const api = (route, data) => json(data === undefined
    ? mf.dispatchFetch(origin + "/api/" + route, { headers })
    : post(mf, origin + "/api/" + route, data, headers))
  const begin = () => json(post(mf, path() + "begin", payload))
  const before = await api("account")
  const missing = structuredClone(payload)
  delete missing.files.original
  await reject(post(mf, path() + "begin", missing))
  assert.equal((await begin()).status, "upload")
  await reject(put(mf, "lead", bytes.lead, digest(bytes.original)))
  await reject(put(mf, "lead", bytes.original, digest(bytes.lead)))
  await json(put(mf, "source", bytes.source))
  await reject(post(mf, path() + "finish", {}))
  assert.deepEqual(await api("songs"), [])
  await mf.reconfigure({})
  const partial = await begin()
  assert.equal(partial.received.source, 1)
  assert.equal(partial.received.lead ?? 0, 0)
  for (const [slot, data] of Object.entries(bytes)) {
    if (slot !== "source") await json(put(mf, slot, data))
  }
  const result = await json(post(mf, path() + "finish", {}))
  assert.equal(result.status, "published")
  assert.equal(result.id, id)
  assert.equal((await begin()).status, "published")
  const verified = await json(mf.dispatchFetch(path() + "verify/0", { headers: auth }))
  assert.equal(verified.total, Object.keys(bytes).length)
  assert.equal(verified.checked, verified.total)

  const other = "2".repeat(32)
  const sameRecording = { ...payload, song: { ...payload.song, id: other } }
  const existing = await json(post(mf, path(other) + "begin", sameRecording))
  assert.equal(existing.status, "existing")
  assert.equal(existing.id, id)
  const conflict = { ...payload, song: { ...payload.song, externalId: "another-recording" } }
  await reject(post(mf, path() + "begin", conflict), [409])
  assert.equal((await api("songs")).length, 1)
  const detail = await api("songs/" + id)
  assert.equal(detail.status, "ready")
  assert.equal(detail.externalId, payload.song.externalId)
  assert.deepEqual(detail.lyrics, payload.version.lyrics)
  assert.deepEqual(detail.catalogLyrics, payload.version.catalogLyrics)
  assert.deepEqual(detail.singers, payload.version.singers)
  assert.deepEqual((await api("account")).ledger, before.ledger)
  const balance = await api("account/balance")
  assert.equal(balance.available, guest.balance.available)
  assert.equal(balance.reserved, 0)
  const claim = await json(post(mf, origin + "/processor/v2/claim", {}, { Authorization: auth.Authorization }))
  assert.equal(claim.idle, true)
  const url = origin + detail.audio.lead
  await reject(mf.dispatchFetch(url, { headers }), [403])
  const play = { id: "3".repeat(32), song: id, elapsed: 0 }
  await api("playback", { ...play, action: "start" })
  const res = await mf.dispatchFetch(url, { headers: { ...headers, "X-Pjevo-Play": play.id, Range: "bytes=0-41" } })
  assert.equal(res.status, 206)
  assert.deepEqual(Buffer.from(await res.arrayBuffer()), bytes.lead)
  assert.equal((await api("playback", { ...play, action: "cancel" })).available, balance.available)
})
