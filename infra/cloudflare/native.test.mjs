import { test } from "node:test"
import assert from "node:assert/strict"
import { randomBytes, createHash, generateKeyPairSync, sign } from "node:crypto"
import { isoCBOR } from "@simplewebauthn/server/helpers"
import { setTimeout as delay } from "node:timers/promises"
import {
  preview, origin, processorKey as key, worker, processorEnv as env, json, processor, claim,
} from "./runtime.mjs"

const sha = (b) => createHash("sha256").update(b).digest()
const b64 = (b) => Buffer.from(b).toString("base64url")

async function browser(mf) {
  const headers = { Origin: origin, "Content-Type": "application/json" }
  async function send(path, p, code = 200, method = p === undefined ? "GET" : "POST") {
    const response = await mf.dispatchFetch(origin + "/api/" + path, {
      method,
      headers,
      body: JSON.stringify(p),
    })
    if (response.headers.has("Set-Cookie")) headers.Cookie = response.headers.get("Set-Cookie").split(";")[0]
    return json(response, code)
  }
  const guest = await send("account/session", {})
  headers["X-Pjevo-Account"] = guest.id
  return { headers, send, guest }
}
// A synthetic authenticator using a real ES256 credential and none attestation.
async function register(b) {
  const options = await b.send("account/passkey/start", { register: true })
  const { publicKey, privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" })
  const jwk = publicKey.export({ format: "jwk" }),
    cred = randomBytes(32)
  const cose = isoCBOR.encode(
    new Map([
      [1, 2],
      [3, -7],
      [-1, 1],
      [-2, new Uint8Array(Buffer.from(jwk.x, "base64url"))],
      [-3, new Uint8Array(Buffer.from(jwk.y, "base64url"))],
    ]),
  )
  const rp = sha(options.rp.id)
  const authData = Buffer.concat([
    rp,
    Buffer.from([69, 0, 0, 0, 0]),
    Buffer.alloc(16),
    Buffer.from([0, 32]),
    cred,
    cose,
  ])
  const attestationObject = isoCBOR.encode(
    new Map([
      ["fmt", "none"],
      ["attStmt", new Map()],
      ["authData", new Uint8Array(authData)],
    ]),
  )
  const payload = { id: b64(cred), rawId: b64(cred), type: "public-key", clientExtensionResults: {} }
  const registration = {
    ...payload,
    response: {
      clientDataJSON: b64(JSON.stringify({ type: "webauthn.create", challenge: options.challenge, origin })),
      attestationObject: b64(attestationObject),
    },
  }
  const registered = await b.send("account/passkey/finish", registration)
  assert.equal(registered.codes.length, 6)
  await b.send("account/passkey/finish", registration, 403)
  return async (guest) => {
    const challenge = await guest.send("account/passkey/start", { register: false })
    const data = Buffer.from(JSON.stringify({ type: "webauthn.get", challenge: challenge.challenge, origin }))
    const auth = Buffer.concat([rp, Buffer.from([5, 0, 0, 0, 1])])
    const signature = sign("sha256", Buffer.concat([auth, sha(data)]), privateKey)
    await guest.send("account/passkey/finish", {
      ...payload,
      response: {
        clientDataJSON: b64(data),
        authenticatorData: b64(auth),
        signature: b64(signature),
        userHandle: options.user.id,
      },
    })
    delete guest.headers["X-Pjevo-Account"]
  }
}
async function put(mf, path, headers, bytes, code = 200, checksum = sha(bytes).toString("hex")) {
  return json(
    mf.dispatchFetch(origin + path, {
      method: "PUT",
      body: bytes,
      headers: { ...headers, "X-Content-SHA256": checksum },
    }),
    code,
  )
}
async function putOutputs(mf, base, names = ["original", "lead", "backing", "instrumental"]) {
  const files = {},
    frame = Buffer.alloc(42)
  frame.write("fLaC")
  frame.writeUInt32BE((44100 << 12) + (1 << 9), 18)
  frame.writeUInt32BE(44100 * 20, 22)
  for (const name of names) {
    await put(mf, "/processor/v2/" + base + "output/" + name + "/0", worker, frame)
    files[name] = frame.length
  }
  return files
}

test("Party watches, concurrent edits, safe handoff and session boundaries", async (t) => {
  const mf = await preview(t, undefined, undefined, env)
  const a = await browser(mf), b = await browser(mf)
  assert.ok((await a.send("party", { action: "clock" })).now)
  const settings = { mix: [0, 100, 100, 100], volume: 0.75 }
  const create = {
    ...settings, action: "create", name: "Phone", song: null, playing: false, position: 0, queue: [],
  }
  await a.send("party", { ...create, playing: true }, 400)
  const { room, token, self } = await a.send("party", create)
  const { code, revision } = room
  assert.match(code, /^[A-HJ-NP-Z2-9]{8}$/)
  assert.equal(room.main, self)
  assert.equal(room.mainAt, undefined)
  const phone = { code, token }
  const watch = { ...phone, action: "watch", revision }
  await b.send("party", watch, 404)
  await b.send("party", { ...phone, action: "resume" }, 404)
  const stale = a.send("party", watch, 409)
  await delay(50)
  const pending = a.send("party", { ...watch, compact: true })
  await stale
  const joined = await b.send("party", { code, action: "join", name: "TV" })
  const tv = { code, token: joined.token }
  const updated = await pending
  assert.equal(room.isHost, true)
  assert.equal(joined.room.isHost, false)
  assert.deepEqual(updated.room, { ...joined.room, isHost: true })
  assert.equal(updated.token, undefined)
  assert.deepEqual(updated.room.devices, [{ id: self, name: "Phone" }, { id: joined.self, name: "TV" }])
  for (const secret of [token, joined.token, a.guest.id, b.guest.id, a.guest.session, b.guest.session])
    assert.ok(!JSON.stringify([updated.room, joined.room]).includes(secret))
  const change = { action: "queue", queue: ["a".repeat(32)], queueRevision: room.queueRevision }
  await b.send("party", { ...tv, ...change, queue: [...change.queue, ...change.queue] }, 400)
  const queued = await b.send("party", { ...tv, ...change })
  await a.send("party", { ...phone, ...change, queue: [] }, 409)
  await a.send("party", { ...phone, action: "main", device: "stranger" }, 400)
  await b.send("party", { ...tv, action: "mix", ...settings, volume: 2 }, 400)
  const mixed = await b.send("party", { ...tv, action: "mix", ...settings, volume: 0.5 })
  const handed = await a.send("party", { ...phone, action: "main", device: joined.self })
  assert.equal(handed.room.main, joined.self)
  assert.equal(handed.room.mainAt, handed.now + 180)
  assert.equal(handed.room.volume, 0.5)
  assert.deepEqual(handed.room.track, mixed.room.track)
  assert.deepEqual(handed.room.queue, queued.room.queue)
  const leaving = b.send("party", { ...tv, action: "watch", revision: handed.room.revision }, 404)
  await delay(50)
  await b.send("party", { ...tv, action: "leave" })
  await leaving
  const remaining = await a.send("party", watch)
  assert.equal(remaining.room.main, self)
  assert.equal(remaining.room.devices.length, 1)
  const again = await b.send("party", { code, action: "join", name: "TV" })
  const oldSession = b.send("party", {
    code, token: again.token, action: "watch", revision: again.room.revision, compact: true,
  }, 401)
  await delay(50)
  await register(b)
  await oldSession
  await b.send("party", { code, token: again.token, action: "watch", revision: 0 }, 404)
  assert.deepEqual((await a.send("party", watch)).room.devices, remaining.room.devices)
  await a.send("party", { ...phone, action: "leave" })
  await b.send("party", { code, action: "join", name: "TV" }, 404)
})

test("Unchanged party watches omit the queue only when the device opts in", async (t) => {
  const mf = await preview(t, undefined, undefined, env)
  const a = await browser(mf), b = await browser(mf)
  const queue = Array.from({ length: 1000 }, (_, i) => i.toString(16).padStart(32, "0"))
  const created = await a.send("party", {
    action: "create", name: "Phone", song: null, playing: false, position: 0, queue,
    mix: [0, 100, 100, 100], volume: 0.75,
  })
  const code = created.room.code
  const joined = await b.send("party", { action: "join", code, name: "TV" })
  const watch = { action: "watch", code, revision: joined.room.revision }
  const [compact, legacy] = await Promise.all([
    a.send("party", { ...watch, token: created.token, compact: true }),
    b.send("party", { ...watch, token: joined.token }),
  ])
  assert.deepEqual(compact, { unchanged: true })
  assert.deepEqual(legacy.room, joined.room)
  const fresh = await a.send("party", { ...watch, token: created.token, compact: true, revision: 0 })
  assert.deepEqual(fresh.room.queue, queue)
  assert.equal(fresh.room.isHost, true)
})

async function partySong(mf, a) {
  const upload = await a.send("import", {})
  await put(mf, "/api/import/" + upload.token + "/file/0", a.headers, Buffer.from("song"))
  const { id: song } = await a.send("import/" + upload.token + "/finish", { title: "Test", size: 4 })
  const job = await claim(mf), base = job.id + "/" + job.attempt + "/"
  const files = await putOutputs(mf, base)
  await json(processor(mf, base + "finish", { files, duration: 20 }))
  const url = origin + (await a.send("songs/" + song)).audio.original
  async function media(client, play, status) {
    const headers = { ...client.headers, Range: "bytes=0-8", "X-Pjevo-Play": play.id }
    const result = await mf.dispatchFetch(url, { headers })
    await result.arrayBuffer()
    assert.equal(result.status, status)
  }
  const start = () => ({ id: randomBytes(16).toString("hex"), action: "start", elapsed: 0, song })
  return { song, start, media }
}

// Advance only the bundled library's clock. Timers, cookies and the
// underlying storage still use the real isolated Miniflare runtime.
function partyClock(...clients) {
  const epoch = Date.now()
  return (seconds) => {
    for (const client of clients) client.headers["X-Test-Time"] = String(epoch + seconds * 1000)
  }
}

test("Party timing targets the active stage and song without moving playback or changing the bill", async (t) => {
  const mf = await preview(t, undefined, undefined, env)
  const host = await browser(mf), tv = await browser(mf), guest = await browser(mf)
  await register(host)
  const { song, start, media } = await partySong(mf, host)
  const { room, token, self } = await host.send("party", {
    action: "create", name: "Phone", song, playing: true, position: 4, queue: [song],
    mix: [0, 100, 100, 100], volume: 0.75,
  })
  const { code, track } = room
  const phone = { code, token }
  const joined = await tv.send("party", { action: "join", name: "TV", code })
  const stage = { code, token: joined.token, generation: track.generation }
  const edit = { ...phone, action: "timing", device: joined.self, generation: track.generation }
  await host.send("party", { ...edit, device: self, soundMs: -20, lyricsMs: 200 })
  const handed = await host.send("party", { ...phone, action: "main", device: joined.self })
  assert.equal(handed.room.stageTiming, undefined)
  const play = { ...start(), party: stage }
  await tv.send("playback", play)
  const balance = await host.send("account/balance")
  assert.equal(balance.reserved, 1)
  const phase = await tv.send("party", { ...stage, action: "phase", trackRevision: track.revision, phase: 0.04 })
  await guest.send("party", { ...edit, soundMs: 0 }, 404)
  await host.send("party", { ...edit, initialize: true, soundMs: 0 }, 403)
  await host.send("party", { ...edit, device: self, soundMs: 50 }, 409)
  for (const invalid of [
    {}, { soundMs: 1501 }, { lyricsMs: -1501 }, { soundMs: 0.1 }, { lyricsMs: "40" },
    { soundMs: 40, lyricsMs: null }, { initialize: 1, lyricsMs: 20 },
  ]) await host.send("party", { ...edit, ...invalid }, 400)
  const watch = tv.send("party", { ...stage, action: "watch", compact: true, revision: phase.room.revision })
  const sound = await host.send("party", { ...edit, soundMs: -1500 })
  assert.deepEqual((await watch).room, {
    ...phase.room, revision: phase.room.revision + 1, stageTiming: { soundMs: -1500 },
  })
  // A slow TV initialization must not overwrite an edit from the phone.
  const seed = { ...edit, ...stage, initialize: true, soundMs: 0, lyricsMs: 1500 }
  const seeded = await tv.send("party", seed)
  assert.deepEqual(seeded.room.stageTiming, { soundMs: -1500, lyricsMs: 1500 })
  assert.deepEqual((await tv.send("party", { ...seed, lyricsMs: 50 })).room, seeded.room)
  const friend = await guest.send("party", { action: "join", name: "Guest", code })
  assert.deepEqual(friend.room.stageTiming, seeded.room.stageTiming)
  const adjusted = await guest.send("party", { ...edit, token: friend.token, lyricsMs: 0 })
  const timing = { soundMs: -1500, lyricsMs: 0 }
  assert.deepEqual(adjusted.room, { ...friend.room, revision: friend.room.revision + 1, stageTiming: timing })
  assert.deepEqual(adjusted.room.track, track)
  assert.equal(adjusted.room.phase, phase.room.phase)
  assert.deepEqual(await host.send("account/balance"), balance)
  assert.deepEqual(await tv.send("account/balance"), tv.guest.balance)
  assert.deepEqual(await guest.send("account/balance"), guest.guest.balance)
  await media(tv, play, 206)
  const paused = await host.send("party", {
    ...phone, action: "transport", playing: false, position: 6, trackRevision: track.revision,
  })
  assert.deepEqual(paused.room.stageTiming, timing)
  assert.deepEqual((await tv.send("party", { ...stage, action: "resume" })).room.stageTiming, timing)
  const next = await host.send("party", {
    ...phone, action: "select", song, queue: [], queueRevision: room.queueRevision,
    trackRevision: paused.room.track.revision,
  })
  assert.deepEqual(next.room.stageTiming, sound.room.stageTiming)
  await host.send("party", { ...edit, lyricsMs: 200 }, 409)
  await host.send("party", { ...edit, soundMs: 500 }, 409)
  await tv.send("party", { ...stage, action: "leave" })
  const restored = await host.send("party", { ...phone, action: "watch", revision: 0 })
  assert.equal(restored.room.main, self)
  assert.equal(restored.room.stageTiming, undefined)
})

test("Party stage output changes keep lyric timing and reject stale edits and measurements", async (t) => {
  const mf = await preview(t, undefined, undefined, env)
  const tv = await browser(mf), phone = await browser(mf)
  await register(tv)
  const { song } = await partySong(mf, tv)
  const { room: { code, track }, self, token } = await tv.send("party", {
    action: "create", name: "TV", song, playing: false, position: 2, queue: [song],
    mix: [0, 100, 100, 100], volume: 0.75,
  })
  const balance = await tv.send("account/balance")
  const joined = await phone.send("party", { action: "join", name: "Phone", code })
  const local = "a".repeat(32), external = "b".repeat(32)
  const output = { action: "output", code, token, device: self, output: local, soundMs: -1500 }
  const guest = { code, token: joined.token, device: self }
  const timing = { ...guest, action: "timing", generation: track.generation, soundMs: 0, lyricsMs: -70 }
  const check = { ...guest, action: "soundCheck", trackRevision: track.revision }
  await phone.send("party", { ...output, ...guest }, 403)
  await tv.send("party", { ...output, device: joined.self }, 409)
  await tv.send("party", { ...output, previousOutput: external }, 409)
  for (const invalid of [
    { output: "A".repeat(32) }, { output: "TV speakers" }, { output: null }, { previousOutput: "x" },
    { previousOutput: null }, { soundMs: 1501 }, { soundMs: -1501 }, { soundMs: 2.5 }, { soundMs: "20" },
  ]) await tv.send("party", { ...output, ...invalid }, 400)
  for (const edit of [timing, check]) {
    await phone.send("party", { ...edit, stageOutput: null }, 400)
    await phone.send("party", { ...edit, stageOutput: local }, 409)
  }
  const adjusted = await phone.send("party", timing)
  const pending = await phone.send("party", check)
  const watch = phone.send("party", { ...guest, action: "watch", compact: true, revision: pending.room.revision })
  const first = await tv.send("party", output)
  const expected = { ...adjusted.room, revision: pending.room.revision + 1, stageOutput: local }
  assert.deepEqual((await watch).room, expected)
  assert.deepEqual(first.room, { ...expected, isHost: true })
  const active = await phone.send("party", { ...check, stageOutput: local })
  const replay = await tv.send("party", { ...output, previousOutput: external })
  assert.deepEqual(replay.room, { ...active.room, isHost: true })
  await tv.send("party", { ...output, output: external }, 409)
  // Even identical timing on a different speaker invalidates the microphone measurement.
  const switched = await tv.send("party", { ...output, output: external, previousOutput: local, soundMs: 0 })
  assert.deepEqual(switched.room, { ...first.room, revision: active.room.revision + 1, stageOutput: external })
  for (const edit of [timing, check, { ...check, cancel: true }])
    await phone.send("party", { ...edit, stageOutput: local }, 409)
  await phone.send("party", { ...timing, stageOutput: external, soundMs: 50 })
  const back = await tv.send("party", { ...output, previousOutput: external })
  assert.deepEqual(back.room.stageTiming, { soundMs: -1500, lyricsMs: -70 })
  assert.deepEqual(back.room.track, track)
  assert.deepEqual(await tv.send("account/balance"), balance)
  assert.deepEqual(await phone.send("account/balance"), phone.guest.balance)
  const next = await tv.send("party", {
    action: "select", code, token, song, queue: [], queueRevision: back.room.queueRevision, trackRevision: track.revision,
  })
  assert.equal(next.room.stageOutput, local)
  assert.deepEqual(next.room.stageTiming, { soundMs: -1500 })
  const handed = await tv.send("party", { action: "main", code, token, device: joined.self })
  assert.equal(handed.room.stageOutput, undefined)
  const seeded = await phone.send("party", { ...output, ...guest, device: joined.self, output: external, soundMs: 1500 })
  assert.deepEqual(seeded.room.stageTiming, { soundMs: 1500 })
  assert.equal(seeded.room.stageOutput, external)
  await phone.send("party", { ...guest, action: "leave" })
  const restored = await tv.send("party", { action: "resume", code, token })
  assert.equal(restored.room.main, self)
  assert.equal(restored.room.stageOutput, undefined)
  assert.equal(restored.room.stageTiming, undefined)
})

test("Party sound checks schedule one pair of tones on a paused track without spending credits", async (t) => {
  const mf = await preview(t, undefined, undefined, { ...env, TEST_CLOCK: "1" })
  const tv = await browser(mf), phone = await browser(mf), guest = await browser(mf)
  await register(tv)
  const { song } = await partySong(mf, tv)
  const at = partyClock(tv, phone, guest)
  at(0)
  const { room: { code, track }, self, token } = await tv.send("party", {
    action: "create", name: "TV", song, playing: false, position: 2, queue: [song],
    mix: [0, 100, 100, 100], volume: 0.75,
  })
  const joined = await phone.send("party", { action: "join", name: "Phone", code })
  const other = await guest.send("party", { action: "join", name: "Guest", code })
  const check = { code, action: "soundCheck", token: joined.token, device: self, trackRevision: track.revision }
  const cancel = { ...check, cancel: true }
  const balance = await tv.send("account/balance")
  await guest.send("party", check, 404)
  await tv.send("party", { ...check, token }, 409)
  await phone.send("party", { ...check, device: other.self }, 409)
  await phone.send("party", { ...check, trackRevision: 0 }, 409)
  await phone.send("party", { ...check, cancel: "false" }, 400)
  await phone.send("party", { ...check, at: 1 }, 400)
  await phone.send("party", { ...cancel, at: null }, 400)
  const watch = tv.send("party", { code, token, action: "watch", compact: true, revision: other.room.revision })
  const { room, now } = await phone.send("party", { ...check, from: self })
  const soundCheck = { from: joined.self, at: now + 2800 }
  assert.equal(room.limitId, undefined)
  assert.deepEqual(room, { ...other.room, revision: other.room.revision + 1, soundCheck })
  assert.deepEqual((await watch).room, { ...room, isHost: true })
  await guest.send("party", { ...cancel, token: other.token }, 409)
  await guest.send("party", { ...check, token: other.token }, 409)
  await phone.send("party", check, 409)
  await phone.send("party", { ...cancel, at: soundCheck.at - 1 }, 409)
  const stopped = await phone.send("party", { ...cancel, at: soundCheck.at })
  assert.deepEqual(stopped.room, { ...other.room, revision: room.revision + 1 })
  await phone.send("party", { ...cancel, at: soundCheck.at }, 409)
  assert.deepEqual((await phone.send("party", cancel)).room, stopped.room)
  await phone.send("party", check)
  at(7.299)
  await phone.send("party", check, 409)
  at(7.3)
  assert.equal((await tv.send("party", { code, token, action: "resume" })).room.soundCheck, undefined)
  await phone.send("party", { ...cancel, at: soundCheck.at }, 409)
  // Only successful starts count against the room-wide limit, even across callers.
  for (let i = 2; i < 10; i++) {
    await phone.send("party", check)
    await phone.send("party", cancel)
  }
  await guest.send("party", { ...check, token: other.token }, 429)
  assert.deepEqual(await tv.send("account/balance"), balance)
  assert.deepEqual(await phone.send("account/balance"), phone.guest.balance)
})

test("Party sound checks stop when the stage, output timing, track or requester changes", async (t) => {
  const mf = await preview(t, undefined, undefined, env)
  const tv = await browser(mf), phone = await browser(mf)
  await register(tv)
  const { song } = await partySong(mf, tv)
  const { room: { code, track }, self, token } = await tv.send("party", {
    action: "create", name: "TV", song, playing: false, position: 2, queue: [],
    mix: [0, 100, 100, 100], volume: 0.75,
  })
  const joined = await phone.send("party", { action: "join", name: "Phone", code })
  const check = { code, token: joined.token, action: "soundCheck", device: self, trackRevision: track.revision }
  const edit = { code, token, action: "timing", device: self, generation: track.generation }
  const started = await phone.send("party", check)
  const lyrics = await tv.send("party", { ...edit, lyricsMs: -100 })
  assert.deepEqual(lyrics.room.soundCheck, started.room.soundCheck)
  assert.equal((await tv.send("party", { ...edit, soundMs: 200 })).room.soundCheck, undefined)
  await phone.send("party", check)
  const handoff = await tv.send("party", { code, token, action: "main", device: joined.self })
  assert.equal(handoff.room.soundCheck, undefined)
  await tv.send("party", { ...check, token, device: joined.self })
  await phone.send("party", { code, token: joined.token, action: "leave" })
  const restored = await tv.send("party", { code, token, action: "resume" })
  assert.equal(restored.room.main, self)
  assert.equal(restored.room.soundCheck, undefined)
  const again = await phone.send("party", { action: "join", name: "Phone", code })
  await phone.send("party", { ...check, token: again.token })
  await phone.send("party", { code, token: again.token, action: "leave" })
  assert.equal((await tv.send("party", { code, token, action: "resume" })).room.soundCheck, undefined)
  const guest = await phone.send("party", { action: "join", name: "Guest", code })
  await phone.send("party", { ...check, token: guest.token })
  const play = await tv.send("party", { code, token, action: "transport", trackRevision: track.revision, position: 2, playing: true })
  assert.equal(play.room.soundCheck, undefined)
  await phone.send("party", { ...check, token: guest.token, trackRevision: play.room.track.revision }, 409)
})

test("An empty party can calibrate sound but needs a song for lyric delay or test tones", async (t) => {
  const mf = await preview(t, undefined, undefined, env)
  const host = await browser(mf)
  const { room, token, self } = await host.send("party", {
    action: "create", name: "TV", song: null, playing: false, position: 0, queue: [],
    mix: [0, 100, 100, 100], volume: 0.75,
  })
  const edit = { action: "timing", code: room.code, token, device: self, generation: room.track.generation }
  const phone = await host.send("party", { action: "join", name: "Phone", code: room.code })
  await host.send("party", { ...edit, action: "soundCheck", token: phone.token, trackRevision: room.track.revision }, 409)
  await host.send("party", { ...edit, lyricsMs: 0 }, 400)
  const calibrated = await host.send("party", { ...edit, soundMs: 1500, initialize: true })
  assert.deepEqual(calibrated.room.stageTiming, { soundMs: 1500 })
  assert.deepEqual(calibrated.room.track, room.track)
  assert.deepEqual(await host.send("account/balance"), host.guest.balance)
})

test("Party TV QR pairs once, discloses the invite only to the receiver and leaves audio untouched", async (t) => {
  const mf = await preview(t, undefined, undefined, env)
  const phone = await browser(mf), tv = await browser(mf), other = await browser(mf)
  const login = await register(phone)
  await login(other)
  const { song, start, media } = await partySong(mf, phone)
  await json(mf.dispatchFetch(origin + "/api/party", {
    method: "POST", headers: { Origin: origin }, body: JSON.stringify({ action: "tvStart" }),
  }), 401)
  const { pairId, receiver, now, expires } = await tv.send("party", { action: "tvStart" })
  assert.match(pairId, /^[0-9a-f]{32}$/)
  assert.match(receiver, /^[0-9a-f]{32}$/)
  assert.notEqual(pairId, receiver)
  assert.equal(expires - now, 180000)
  const status = { action: "tvStatus", pairId, receiver }
  const cancel = { ...status, action: "tvCancel" }
  await tv.send("party", { ...status, receiver: undefined }, 404)
  await tv.send("party", { ...cancel, receiver: pairId }, 404)
  await phone.send("party", status, 404)
  await phone.send("party", cancel, 404)
  const play = start()
  const balance = await phone.send("playback", play)
  const { room, token } = await phone.send("party", {
    action: "create", name: "Phone", song, playing: true, position: 2, queue: [song],
    mix: [0, 100, 100, 100], volume: 0.75, playId: play.id,
  })
  const { code } = room
  const pair = { action: "tvPair", code, token, pairId }
  await other.send("party", pair, 404) // Different session on the same account.
  await phone.send("party", { ...pair, token: pairId }, 404)
  await phone.send("party", { ...pair, pairId: receiver }, 404)
  assert.deepEqual(Object.keys(await tv.send("party", status)), ["now"])
  assert.deepEqual(await phone.send("party", pair), { ok: true })
  await phone.send("party", pair, 404)
  await phone.send("party", status, 404)
  for (let i = 0; i < 2; i++) {
    const result = await tv.send("party", status)
    assert.deepEqual(result, { now: result.now, code })
  }
  const before = await phone.send("party", { action: "watch", code, token, revision: 0 })
  assert.deepEqual(before.room, room)
  assert.deepEqual(await phone.send("account/balance"), balance)
  await media(phone, play, 206)
  await media(tv, play, 403)
  const joined = await tv.send("party", { action: "join", code, name: "TV" })
  assert.equal(joined.room.main, room.main)
  const guest = { code, token: joined.token, generation: room.track.generation }
  const stream = { ...start(), party: guest }
  assert.deepEqual(await tv.send("playback", stream), tv.guest.balance)
  await media(tv, stream, 206)
  const stage = await tv.send("party", { ...guest, action: "main", device: joined.self })
  assert.equal(stage.room.main, joined.self)
  assert.deepEqual(stage.room.track, room.track)
  assert.deepEqual(await phone.send("account/balance"), balance)
  assert.deepEqual(await tv.send("party", cancel), { ok: true })
  await tv.send("party", status, 404)
  await tv.send("party", cancel, 404)
  await media(tv, stream, 206)
  await media(phone, play, 206)
})

test("Party TV pairing allows a sleeping phone but cannot revive rooms or expired and canceled requests", async (t) => {
  const mf = await preview(t, undefined, undefined, { ...env, TEST_CLOCK: "1" })
  const phone = await browser(mf), tv = await browser(mf)
  const at = partyClock(phone, tv)
  at(0)
  const create = {
    action: "create", name: "Phone", song: null, playing: false, position: 0, queue: [],
    mix: [0, 100, 100, 100], volume: 0.75,
  }
  const { room: { code }, token } = await phone.send("party", create)
  async function begin() {
    const { pairId, receiver } = await tv.send("party", { action: "tvStart" })
    return { action: "tvStatus", pairId, receiver }
  }
  const pair = { action: "tvPair", code, token }
  const canceled = await begin(), pending = await begin(), paired = await begin()
  await tv.send("party", { ...canceled, action: "tvCancel" })
  await phone.send("party", { ...pair, pairId: canceled.pairId }, 404)
  at(31)
  assert.deepEqual(await phone.send("party", { ...pair, pairId: paired.pairId }), { ok: true })
  await phone.send("party", { action: "watch", code, token, revision: 0 }, 404)
  at(119)
  assert.equal((await tv.send("party", paired)).code, code)
  at(120)
  await tv.send("party", paired, 404)
  await phone.send("party", { ...pair, pairId: pending.pairId }, 404)
  const fresh = await phone.send("party", create)
  at(179)
  assert.deepEqual(Object.keys(await tv.send("party", pending)), ["now"])
  at(180)
  await tv.send("party", pending, 404)
  const bind = { action: "tvPair", code: fresh.room.code, token: fresh.token }
  await phone.send("party", { ...bind, pairId: pending.pairId }, 404)
  const revoked = await begin()
  await register(tv)
  await tv.send("party", revoked, 404)
  await phone.send("party", { ...bind, pairId: revoked.pairId }, 404)
  const latest = await begin()
  await phone.send("party", { ...bind, pairId: latest.pairId })
  await phone.send("party", { ...bind, action: "end" })
  await tv.send("party", latest, 404)
  const interrupted = await begin()
  await mf.reconfigure({ PJEVO_REVISION: "restart" })
  await tv.send("party", interrupted, 404)
})

test("Party TV requests and pairing attempts are rate limited even when invalid", async (t) => {
  const mf = await preview(t, undefined, undefined, env)
  const tv = await browser(mf)
  for (let i = 0; i < 10; i++) await tv.send("party", { action: "tvStart" })
  await tv.send("party", { action: "tvStart" }, 429)
  for (let i = 0; i < 30; i++) await tv.send("party", { action: "tvPair" }, 404)
  await tv.send("party", { action: "tvPair" }, 429)
})

test("Party resume retries still report a retired ticket when the first reply was lost", async (t) => {
  const mf = await preview(t, undefined, undefined, { ...env, TEST_CLOCK: "1" })
  const host = await browser(mf)
  await register(host)
  const { song, start, media } = await partySong(mf, host)
  const at = partyClock(host)
  at(0)
  const initial = await host.send("account/balance")
  const play = start()
  await host.send("playback", play)
  const { room, token } = await host.send("party", {
    action: "create", name: "Phone", song, playing: true, position: 0, queue: [],
    mix: [0, 100, 100, 100], volume: 0.75, playId: play.id,
  })
  const resume = { action: "resume", code: room.code, token, playId: play.id }
  assert.equal((await host.send("party", resume)).needsTicket, undefined)
  await media(host, play, 206)
  at(31)
  const first = await host.send("party", resume)
  assert.equal(first.inactive, true)
  assert.equal(first.needsTicket, true)
  const retry = await host.send("party", resume)
  assert.equal(retry.inactive, undefined)
  assert.equal(retry.needsTicket, true)
  assert.deepEqual(retry.room, first.room)
  assert.deepEqual(retry.room.track, room.track)
  await media(host, play, 403)
  assert.deepEqual(await host.send("account/balance"), initial)
  const restored = { ...start(), party: { code: room.code, token, generation: room.track.generation } }
  await host.send("playback", restored)
  const live = { ...resume, playId: restored.id }
  assert.equal((await host.send("party", live)).needsTicket, undefined)
  await host.send("playback", { ...restored, action: "cancel" })
  assert.equal((await host.send("party", live)).needsTicket, true)
  assert.equal((await host.send("party", { ...resume, playId: undefined })).needsTicket, undefined)
})

test("Party keeps playing on TV through a host lock, refresh and authenticated resume", async (t) => {
  const mf = await preview(t, undefined, undefined, { ...env, TEST_CLOCK: "1" })
  const host = await browser(mf), tv = await browser(mf)
  await register(host)
  const { song, start, media } = await partySong(mf, host)
  const at = partyClock(host, tv)
  at(0)
  const initial = await host.send("account/balance")
  const { room, token, self } = await host.send("party", {
    action: "create", name: "Phone", song, playing: true, position: 2, queue: [song],
    mix: [0, 100, 100, 100], volume: 0.75,
  })
  const { code, track } = room
  const joined = await tv.send("party", { action: "join", code, name: "TV" })
  const phone = { code, token, generation: track.generation }
  const guest = { code, token: joined.token, generation: track.generation }
  const handoff = await host.send("party", { ...phone, action: "main", device: joined.self })
  const lead = { ...start(), party: phone }, stage = { ...start(), party: guest }
  await host.send("playback", lead)
  await tv.send("playback", stage)
  const fast = await tv.send("party", { ...guest, action: "resume", playId: stage.id })
  assert.equal(fast.needsTicket, undefined)
  assert.deepEqual(fast.room, { ...handoff.room, isHost: false })
  assert.equal(fast.token, guest.token)
  assert.equal(fast.inactive, undefined)
  await media(tv, stage, 206)
  const phase = { action: "phase", trackRevision: track.revision, phase: 0.22 }
  await tv.send("party", { ...guest, ...phase })
  for (let seconds = 20; seconds <= 140; seconds += 20) {
    at(seconds)
    const updated = await tv.send("party", { ...guest, action: "watch", revision: 0 })
    assert.equal(updated.room.main, joined.self)
    assert.deepEqual(updated.room.track, track)
    assert.deepEqual(updated.room.queue, [song])
    assert.equal(updated.room.phase, phase.phase)
    if (seconds > 30) assert.deepEqual(updated.room.devices, [{ id: joined.self, name: "TV" }])
    if (seconds === 40) {
      await media(host, lead, 403)
      await host.send("party", { ...phone, action: "watch", revision: 0 }, 404)
      await tv.send("playback", { ...stage, action: "progress", elapsed: 10000 })
    }
    if (seconds % 60 === 0) await tv.send("playback", stage)
  }
  await media(tv, stage, 206)
  const paid = await host.send("account/balance")
  assert.equal(paid.available, initial.available - 1)
  assert.equal(paid.reserved, 0)
  const next = await tv.send("party", {
    ...guest, action: "select", song, trackRevision: track.revision, queueRevision: room.queueRevision, queue: [],
  })
  const playback = { ...start(), party: { ...guest, generation: next.room.track.generation } }
  assert.deepEqual(await tv.send("playback", playback), tv.guest.balance)
  assert.equal((await host.send("account/balance")).reserved, 1)
  const back = await host.send("party", { ...phone, action: "resume" })
  assert.equal(back.self, self)
  assert.equal(back.token, token)
  assert.equal(back.inactive, true)
  assert.deepEqual(back.room.devices, [{ id: self, name: "Phone" }, { id: joined.self, name: "TV" }])
  assert.equal(back.room.main, joined.self)
  assert.deepEqual(back.room.track, next.room.track)
  assert.deepEqual(back.room.queue, [])
  await media(host, lead, 403)
  const renewed = { ...start(), party: { ...phone, generation: next.room.track.generation } }
  await host.send("playback", renewed)
  await media(host, renewed, 206)
  await tv.send("party", { ...guest, action: "end" }, 403)
  at(160)
  await tv.send("party", { ...guest, action: "watch", revision: 0 })
  at(175)
  const only = await tv.send("party", { ...guest, action: "watch", revision: 0 })
  await media(host, renewed, 403)
  await media(tv, playback, 206)
  const wait = tv.send("party", { ...guest, action: "watch", revision: only.room.revision }, 404)
  await delay(50)
  await host.send("party", { ...phone, action: "end" })
  await wait
  assert.deepEqual(await host.send("account/balance"), paid)
  await media(tv, playback, 403)
  await tv.send("party", { ...guest, action: "resume" }, 404)
})

test("Party reserves a host seat without displacing the TV and bounds dormant devices", async (t) => {
  const mf = await preview(t, undefined, undefined, { ...env, TEST_CLOCK: "1" })
  const host = await browser(mf), tv = await browser(mf)
  const at = partyClock(host, tv)
  at(0)
  const { room: { code }, token, self } = await host.send("party", {
    action: "create", name: "Phone", song: null, playing: false, position: 0, queue: [],
    mix: [0, 100, 100, 100], volume: 0.75,
  })
  const join = (status = 200) => tv.send("party", { action: "join", code, name: "TV" }, status)
  const lead = await join()
  const sleeping = await join()
  const restoreGuest = { code, token: sleeping.token, action: "resume" }
  const watch = { code, token: lead.token, action: "watch", revision: 0 }
  const resume = { code, token, action: "resume" }
  at(20)
  await tv.send("party", watch)
  at(30)
  const alone = await tv.send("party", watch)
  assert.equal(alone.room.main, lead.self)
  assert.equal(alone.room.devices.length, 1)
  await tv.send("party", { ...watch, action: "main", device: self }, 400)
  const peers = []
  for (let i = 0; i < 10; i++) peers.push(await join())
  const current = await tv.send("party", { ...watch, action: "resume" })
  assert.equal(current.room.devices.length, 11)
  const { pairId, receiver } = await tv.send("party", { action: "tvStart" })
  await host.send("party", { action: "tvPair", code, token, pairId }, 409)
  assert.equal((await tv.send("party", { action: "tvStatus", pairId, receiver })).code, undefined)
  const watching = tv.send("party", { ...watch, revision: current.room.revision })
  await delay(50)
  await join(409)
  await tv.send("party", restoreGuest, 409)
  const restored = await host.send("party", resume)
  assert.deepEqual((await watching).room, { ...restored.room, isHost: false })
  assert.equal(restored.room.main, lead.self)
  assert.equal(restored.room.devices.length, 12)
  assert.equal(restored.inactive, true)
  await join(409)
  await tv.send("party", { action: "leave", code, token: peers.pop().token })
  assert.deepEqual(await host.send("party", { action: "tvPair", code, token, pairId }), { ok: true })
  assert.equal((await tv.send("party", restoreGuest)).room.devices.length, 12)
  for (const seconds of [61, 92]) {
    at(seconds)
    for (let i = 0; i < 11; i++) peers.push(await join())
  }
  at(123)
  await tv.send("party", { ...watch, action: "resume" }, 404)
  const returning = await tv.send("party", { code, action: "resume", token: peers.at(-1).token })
  assert.equal(returning.room.main, returning.self)
  assert.equal(returning.room.devices.length, 1)
  await host.send("party", { code, token, action: "leave" })
  await tv.send("party", { code, action: "resume", token: returning.token }, 404)
})

test("Party reconnect grace expires despite stale watches, invalid commands or host session expiry", async (t) => {
  const mf = await preview(t, undefined, undefined, { ...env, TEST_CLOCK: "1" })
  const host = await browser(mf), guest = await browser(mf)
  await register(host)
  const at = partyClock(host, guest)
  const create = {
    action: "create", name: "Phone", song: null, playing: false, position: 0, queue: [],
    mix: [0, 100, 100, 100], volume: 0.75,
  }
  at(0)
  const { room: { code }, token } = await host.send("party", create)
  const tv = await guest.send("party", { action: "join", name: "TV", code })
  at(29)
  await guest.send("party", { action: "end", token: tv.token, code }, 403)
  at(50)
  await guest.send("party", { action: "watch", token: tv.token, code, revision: 0 }, 404)
  at(119)
  await guest.send("party", { action: "resume", token, code }, 404)
  at(120)
  await host.send("party", { action: "resume", token, code }, 404)
  await guest.send("party", { action: "join", name: "TV", code }, 404)
  const grace = await host.send("party", create)
  at(239)
  const back = await host.send("party", { action: "resume", token: grace.token, code: grace.room.code })
  assert.equal(back.inactive, true)
  assert.equal(back.room.main, grace.self)
  at(30 * 86400 - 10)
  const fresh = await host.send("party", create)
  const joined = await guest.send("party", { action: "join", name: "TV", code: fresh.room.code })
  at(30 * 86400 + 5)
  await guest.send("party", { action: "resume", token: joined.token, code: fresh.room.code }, 404)
})

test("Party playback shares the creator's hold across accounts with separate live media tickets", async (t) => {
  const mf = await preview(t, undefined, undefined, env)
  const a = await browser(mf), b = await browser(mf), guest = await browser(mf)
  const login = await register(a)
  await login(b)
  const { song, start, media } = await partySong(mf, a)
  const phone = start(), tv = start(), guestPlay = start()
  const original = await a.send("playback", phone)
  assert.equal(original.reserved, 1)
  await b.send("playback", tv, 409)
  const create = {
    action: "create", name: "Phone", song, playing: true, position: 3.5,
    queue: [], mix: [0, 100, 100, 100], volume: 0.75, playId: phone.id,
  }
  await b.send("party", create, 409)
  const { room, token } = await a.send("party", create)
  const { code, track } = room
  const join = async (client, name) => {
    const member = await client.send("party", { action: "join", code, name })
    assert.equal(member.room.isHost, client === b)
    return { code, token: member.token, generation: member.room.track.generation }
  }
  phone.party = { code, token, generation: track.generation }
  tv.party = await join(b, "TV")
  guestPlay.party = await join(guest, "Guest")
  await b.send("playback", { ...tv, party: phone.party }, 404)
  await b.send("playback", { ...tv, party: { ...tv.party, generation: 99 } }, 409)
  assert.equal((await b.send("playback", tv)).available, original.available)
  assert.deepEqual(await guest.send("playback", guestPlay), guest.guest.balance)
  await guest.send("playback", { ...guestPlay, party: tv.party, action: "progress", elapsed: 10000 }, 409)
  await media(guest, guestPlay, 206)
  await media(a, guestPlay, 403)
  await media(a, phone, 206)
  await media(b, tv, 206)
  await media(b, phone, 403)
  await media(a, tv, 403)
  await media(guest, tv, 403)
  await a.send("playback", start(), 409)
  await a.send("playback", { ...phone, action: "progress", elapsed: 6500 })
  const partial = await b.send("playback", { ...tv, action: "progress", elapsed: 7000 })
  assert.equal(partial.reserved, 1)
  await a.send("playback", { ...phone, action: "cancel", elapsed: 8000 })
  await media(a, phone, 403)
  await media(b, tv, 206)
  assert.deepEqual(await guest.send("playback", { ...guestPlay, action: "progress", elapsed: 10000 }), guest.guest.balance)
  const spent = await b.send("account/balance")
  assert.equal(spent.available, original.available)
  assert.equal(spent.reserved, 0)
  assert.equal((await b.send("songs/" + song)).plays, 1)
  const phase = { action: "phase", trackRevision: track.revision, phase: -0.37 }
  await guest.send("party", { ...guestPlay.party, ...phase }, 403)
  await a.send("party", { ...phone.party, ...phase, trackRevision: 0 }, 409)
  await a.send("party", { ...phone.party, ...phase, phase: 86401 }, 400)
  await a.send("party", { ...phone.party, ...phase, phase: null }, 400)
  const before = (await b.send("party", { ...tv.party, action: "watch", revision: 0 })).room
  const pending = b.send("party", { ...tv.party, action: "watch", revision: before.revision })
  await delay(50)
  await a.send("party", { ...phone.party, ...phase })
  const after = await pending
  assert.deepEqual(after.room, { ...before, phase: phase.phase, revision: before.revision + 1 })
  const handed = await a.send("party", { ...phone.party, action: "main", device: before.devices[2].id })
  assert.equal(handed.room.phase, phase.phase)
  await a.send("party", { ...phone.party, ...phase }, 403)
  assert.deepEqual(await b.send("account/balance"), spent)
  const seek = { action: "transport", playing: true, position: 6, trackRevision: track.revision }
  const seeking = await b.send("party", { ...tv.party, ...seek })
  assert.equal(seeking.room.track.at, seeking.now + 180)
  assert.equal(seeking.room.phase, undefined)
  await guest.send("party", { ...guestPlay.party, ...phase, trackRevision: seeking.room.track.revision })
  await a.send("party", { ...phone.party, ...seek }, 409)
  const replay = await a.send("party", {
    ...phone.party, action: "select", song, queue: [], queueRevision: room.queueRevision,
    trackRevision: seeking.room.track.revision,
  })
  assert.equal(replay.room.track.at, replay.now + 350)
  assert.equal(replay.room.phase, undefined)
  await media(b, tv, 403)
  await media(guest, guestPlay, 403)
  assert.equal((await guest.send("account/balance")).reserved, 0)
  const next = { ...start(), party: { ...phone.party, generation: replay.room.track.generation } }
  assert.equal((await a.send("playback", next)).reserved, 1)
  assert.deepEqual(await b.send("playback", { ...tv, action: "cancel" }), { closed: true })
  assert.deepEqual(await guest.send("playback", { ...guestPlay, action: "end" }), { closed: true })
  await b.send("playback", tv, 409)
  await media(a, next, 206)
  await a.send("party", { ...phone.party, action: "leave" })
  await media(a, next, 403)
  assert.equal((await b.send("account/balance")).reserved, 0)
  const solo = start(), other = await browser(mf)
  await other.send("playback", solo)
  await media(other, solo, 206)
  const guestNext = { ...start(), party: { ...guestPlay.party, generation: replay.room.track.generation } }
  await guest.send("playback", guestNext)
  assert.equal((await b.send("account/balance")).reserved, 1)
  await a.send("playback", start(), 409)
  await media(guest, guestNext, 206)
  await mf.reconfigure({ PJEVO_REVISION: "restart" })
  await guest.send("party", { ...guestNext.party, action: "watch", revision: 0 }, 404)
  assert.equal((await guest.send("account/balance")).reserved, 0)
  assert.equal((await b.send("account/balance")).reserved, 0)
  await media(guest, guestNext, 403)
  await media(other, solo, 206)
})

test("Party guests with no credits can lead and only the starter pays, once", async (t) => {
  const mf = await preview(t, undefined, undefined, env)
  const host = await browser(mf), tv = await browser(mf), member = await browser(mf)
  await register(member)
  const { song, start, media } = await partySong(mf, member)
  const memberBalance = await member.send("account/balance")
  for (const [client, count] of [[host, 4], [tv, 5]]) {
    for (let i = 0; i < count; i++) {
      const play = start()
      await client.send("playback", play)
      await client.send("playback", { ...play, action: "end", elapsed: 20000 })
    }
  }
  await tv.send("playback", start(), 402)
  const create = {
    action: "create", name: "Phone", song, playing: false, position: 0,
    queue: [song], mix: [0, 100, 100, 100], volume: 0.75,
  }
  const { room, token } = await host.send("party", create)
  const { code, track } = room
  const joined = await tv.send("party", { action: "join", code, name: "TV" })
  const { token: other } = await member.send("party", { action: "join", code, name: "Friend" })
  const grant = { code, token: joined.token, generation: track.generation }
  const main = await tv.send("party", { ...grant, action: "main", device: joined.self })
  assert.equal(main.room.isHost, false)
  await tv.send("party", { ...grant, action: "phase", trackRevision: track.revision, phase: 0 }, 409)
  const resume = { action: "transport", playing: true, position: 0, trackRevision: track.revision }
  const playing = await tv.send("party", { ...grant, ...resume })
  const play = { ...start(), party: grant }
  assert.equal((await tv.send("playback", play)).available, 0)
  await media(tv, play, 206)
  assert.equal((await host.send("account/balance")).reserved, 1)
  // Dropping the last unsettled ticket refunds the host. The next ticket
  // reserves against the host again even if a different account opens it.
  await tv.send("playback", { ...play, action: "cancel" })
  assert.equal((await host.send("account/balance")).available, 1)
  const friend = { ...start(), party: { ...grant, token: other } }
  assert.deepEqual(await member.send("playback", friend), memberBalance)
  assert.equal((await host.send("account/balance")).reserved, 1)
  const back = { ...start(), party: grant }
  assert.equal((await tv.send("playback", back)).reserved, 0)
  const seek = await tv.send("party", { ...grant, ...resume, trackRevision: playing.room.track.revision })
  await member.send("playback", { ...friend, action: "cancel" })
  await tv.send("playback", { ...back, action: "cancel", elapsed: 12000 })
  const spent = await host.send("account/balance")
  assert.equal(spent.available, 0)
  assert.equal(spent.reserved, 0)
  assert.deepEqual(await member.send("account/balance"), memberBalance)
  // The current generation stays paid when all streams stop and restart.
  const final = { ...start(), party: grant }
  await tv.send("playback", final)
  const select = {
    action: "select", queue: [], song, queueRevision: room.queueRevision, trackRevision: seek.room.track.revision,
  }
  await member.send("party", { code, token: other, ...select }, 402)
  const current = await tv.send("party", { ...grant, action: "watch", revision: 0 })
  assert.deepEqual(current.room, seek.room)
  await media(tv, final, 206)
  const watch = tv.send("party", { ...grant, action: "watch", revision: current.room.revision }, 404)
  await delay(50)
  await host.send("party", { code, token, action: "leave" })
  await watch
  await media(tv, final, 403)
  await member.send("party", { action: "join", code, name: "Friend" }, 404)
  const fresh = await host.send("party", create)
  const again = await member.send("party", { action: "join", code: fresh.room.code, name: "Friend" })
  const party = { code: fresh.room.code, token: again.token, generation: fresh.room.track.generation }
  await member.send("party", { ...party, ...resume }, 402)
  await member.send("playback", { ...start(), party }, 402)
  assert.deepEqual(await member.send("account/balance"), memberBalance)
})

test("Party credit rules follow the host's role and stop on sign-out", async (t) => {
  const mf = await preview(t, undefined, undefined, env)
  const host = await browser(mf), tv = await browser(mf)
  await register(host)
  const { song, start, media } = await partySong(mf, host)
  await mf.reconfigure({ PJEVO_REVIEWER_ID: host.guest.id })
  const initial = await host.send("account/balance")
  const create = {
    action: "create", name: "Phone", song, playing: true, position: 0,
    queue: [], mix: [0, 100, 100, 100], volume: 0.75,
  }
  const { room } = await host.send("party", create)
  const { token } = await tv.send("party", { code: room.code, action: "join", name: "TV" })
  const party = { code: room.code, token, generation: room.track.generation }
  const play = { ...start(), party }
  assert.deepEqual(await tv.send("playback", play), tv.guest.balance)
  assert.deepEqual(await tv.send("playback", { ...play, action: "progress", elapsed: 12000 }), tv.guest.balance)
  assert.deepEqual(await host.send("account/balance"), initial)
  await media(tv, play, 206)
  await host.send("account/security", { action: "logout" })
  await media(tv, play, 403)
  await tv.send("party", { ...party, action: "watch", revision: 0 }, 404)
  await tv.send("playback", { ...start(), party }, 404)
})

test("Guest, passkey upgrade, login with guest merge, preferences and playlist revisions", async (t) => {
  const mf = await preview(t, undefined, undefined, env)
  const a = await browser(mf)
  assert.equal(a.guest.balance.available, 5)
  assert.deepEqual(await a.send("playlists"), [])
  const login = await register(a)
  assert.equal((await a.send("account")).balance.available, 100)
  const b = await browser(mf)
  const saved = await b.send("requests", { externalId: "guest-song", title: "Saved for later" })
  assert.equal(saved.requestedByMe, true)
  assert.deepEqual(await a.send("songs"), [])
  await a.send("songs/" + saved.id, undefined, 404)
  await a.send("songs/" + saved.id + "/retry", {}, 404)
  const list = await b.send("playlists", { name: "Guest list", songIds: [] })
  assert.deepEqual(await a.send("playlists"), [])
  await a.send("playlists/" + list.id, { revision: 1, name: "Not mine" }, 404, "PATCH")
  await b.send("account/preferences", { values: { roster: "one" }, base: { roster: null } })
  assert.equal(
    (await b.send("account/preferences", { values: { roster: "two" }, base: { roster: null } })).conflicts
      .roster,
    "one",
  )
  await login(b)
  assert.equal((await b.send("account")).id, a.guest.id)
  assert.equal((await a.send("songs"))[0].id, saved.id)
  assert.equal((await b.send("songs"))[0].requestedByMe, true)
  assert.equal((await b.send("playlists"))[0].name, "Guest list")
  await b.send("playlists/" + list.id, { revision: 1, name: "Merged" }, 200, "PATCH")
  await b.send("playlists/" + list.id, { revision: 1, name: "Stale" }, 409, "PATCH")
})

test("Only a registered reviewer can see the full request list and requester identities", async (t) => {
  const mf = await preview(t, undefined, undefined, env)
  const a = await browser(mf), b = await browser(mf), reviewer = await browser(mf)
  await register(a)
  await a.send("account", { name: "Singer A" })
  await b.send("account", { name: "Singer B" })
  const track = { externalId: "shared", title: "Shared request" }
  const first = await a.send("requests", track)
  const second = await b.send("requests", { externalId: "solo", title: "Only B" })
  await b.send("requests", track)
  const { token } = await a.send("import", {})
  await put(mf, "/api/import/" + token + "/file/0", a.headers, Buffer.from("test"))
  await a.send("import/" + token + "/finish", { requestId: first.id, size: 4 })
  await mf.reconfigure({ PJEVO_REVIEWER_ID: reviewer.guest.id })
  assert.deepEqual(await reviewer.send("requests"), { songs: [], repairs: [] })
  await register(reviewer)
  const people = [a, b].map((c, i) => ({ id: c.guest.id, name: i ? "Singer B" : "Singer A" }))
  const all = await reviewer.send("requests")
  assert.deepEqual(all.songs.sort(), [first.id, second.id].sort())
  assert.deepEqual(all.requesters[second.id], [people[1]])
  assert.deepEqual(all.requesters[first.id], [...people].sort((a, b) => a.id.localeCompare(b.id)))
  assert.equal((await reviewer.send("songs")).length, 2)
  const rows = await reviewer.send("songs")
  assert.equal(rows.find((s) => s.id === second.id).canCancel, true)
  assert.equal(rows.find((s) => s.id === first.id).canCancel, false)
  assert.equal((await b.send("songs")).find((s) => s.id === first.id).canCancel, true)
  await reviewer.send("songs/" + first.id + "/cancel", { review: true }, 409)
  await b.send("songs/" + first.id + "/cancel", { review: true }, 403)
  assert.equal((await reviewer.send("songs/" + second.id)).status, "requested")
  assert.deepEqual(await a.send("requests?all=true&reviewer=true"), { songs: [first.id], repairs: [] })
  assert.deepEqual((await a.send("songs")).map((s) => s.id), [first.id])
  const job = await claim(mf)
  await reviewer.send("songs/" + first.id + "/cancel", {}, 409)
  const base = job.id + "/" + job.attempt + "/"
  const files = await putOutputs(mf, base)
  await json(processor(mf, base + "finish", { files, duration: 20 }))
  const guest = await browser(mf)
  const [shared] = await guest.send("songs")
  assert.equal(shared.id, first.id)
  assert.equal(shared.completedAt, undefined)
  assert.deepEqual(await guest.send("requests"), { songs: [], repairs: [] })
  const feedback = "songs/" + first.id + "/feedback"
  await b.send(feedback, { rating: "bad", reasons: ["early", "wrong_words"], note: "Private note" })
  assert.equal((await a.send(feedback)).job, null)
  assert.deepEqual(await a.send("repairs"), [])
  const view = await reviewer.send("requests")
  assert.deepEqual(view.requesters, all.requesters)
  assert.deepEqual(view.repairs[0].requesters, [people[1]])
  assert.equal(JSON.stringify(view).includes("Private note"), false)
  for (const client of [a, b, guest]) {
    for (const path of ["songs", "requests", "repairs", feedback, "songs/" + first.id]) {
      const body = JSON.stringify(await client.send(path))
      assert.doesNotMatch(body, /requesters|Singer A|Singer B|Private note/)
      for (const { id } of people) assert.ok(!body.includes(id))
    }
  }
  await mf.reconfigure({ PJEVO_REVIEWER_ID: "" })
  assert.deepEqual(await reviewer.send("requests"), { songs: [], repairs: [] })
})

test("A saved request survives one withdrawal and deduplicates membership on guest merge", async (t) => {
  const mf = await preview(t, undefined, undefined, env)
  const a = await browser(mf), b = await browser(mf)
  const login = await register(a)
  const recording = { title: "Later", externalId: "studio~later" }
  const saved = await b.send("requests", recording)
  const path = "songs/" + saved.id + "/cancel"
  assert.equal((await a.send("requests", recording)).id, saved.id)
  assert.equal((await a.send("songs"))[0].canCancel, true)
  await a.send(path, {})
  await a.send(path, {}, 404)
  assert.deepEqual(await a.send("songs"), [])
  assert.equal((await b.send("songs"))[0].canCancel, true)
  assert.equal((await a.send("requests", recording)).id, saved.id)
  await login(b)
  assert.equal((await a.send("songs"))[0].canCancel, true)
  await a.send(path, {})
  assert.deepEqual(await a.send("songs"), [])
  assert.equal((await a.send("account/balance")).available, 100)
  assert.notEqual((await a.send("requests", recording)).id, saved.id)
})

test("Signing in combines holds for the same job without losing earned credits or cancellation rights", async (t) => {
  const mf = await preview(t, undefined, undefined, env)
  const reviewer = await browser(mf), member = await browser(mf), guest = await browser(mf)
  await register(reviewer)
  const login = await register(member)
  await mf.reconfigure({ PJEVO_REVIEWER_ID: reviewer.guest.id })
  const upload = async (client, title) => {
    const bytes = Buffer.from(title)
    const { token } = await client.send("import", {})
    await put(mf, "/api/import/" + token + "/file/0", client.headers, bytes)
    return client.send("import/" + token + "/finish", { title, size: bytes.length })
  }
  const sample = await upload(reviewer, "Sample")
  const job = await claim(mf)
  const base = job.id + "/" + job.attempt + "/"
  const files = await putOutputs(mf, base)
  await json(processor(mf, base + "finish", { files, duration: 20 }))
  await guest.send("songs/" + sample.id + "/feedback", {
    rating: "bad", reasons: ["early", "wrong_words", "artifacts"],
  })
  for (const { id } of (await reviewer.send("account")).inbox)
    await reviewer.send("account/review", { id, approve: true })
  assert.equal((await guest.send("account/balance")).available, 11)

  const shared = await upload(guest, "Shared")
  assert.equal((await upload(member, "Shared")).id, shared.id)
  assert.equal((await guest.send("account/balance")).reserved, 10)
  assert.equal((await member.send("account/balance")).reserved, 10)
  await login(guest)
  const merged = await member.send("account/balance")
  assert.equal(merged.reserved, 10)
  assert.equal(merged.available, 96)
  await member.send("songs/" + shared.id + "/cancel", {})
  assert.equal((await member.send("account/balance")).available, 106)
})

test("The original requester can leave without interrupting processing for another account", async (t) => {
  const mf = await preview(t, undefined, undefined, env)
  const a = await browser(mf), b = await browser(mf), reviewer = await browser(mf)
  await register(a)
  await register(b)
  await register(reviewer)
  await mf.reconfigure({ PJEVO_REVIEWER_ID: reviewer.guest.id })
  const track = { externalId: "studio~shared", title: "Shared song" }
  const { id } = await a.send("requests", track)
  const { token } = await a.send("import", {})
  await put(mf, "/api/import/" + token + "/file/0", a.headers, Buffer.from("audio"))
  await a.send("import/" + token + "/finish", { requestId: id, size: 5 })
  assert.equal((await b.send("requests", track)).id, id)
  assert.equal((await reviewer.send("requests", track)).id, id)
  for (const client of [a, b]) assert.equal((await client.send("account/balance")).reserved, 10)
  const path = "songs/" + id + "/cancel"
  await a.send(path, {})
  await a.send(path, {}, 404)
  await reviewer.send(path, {})
  await reviewer.send(path, {}, 403)
  assert.deepEqual(await a.send("requests"), { songs: [], repairs: [] })
  assert.deepEqual(await a.send("songs"), [])
  assert.deepEqual((await b.send("requests")).songs, [id])
  assert.deepEqual((await reviewer.send("requests")).requesters[id].map((p) => p.id), [b.guest.id])
  assert.equal((await a.send("account/balance")).reserved, 0)
  assert.equal((await a.send("account/balance")).available, 100)
  assert.equal((await b.send("account/balance")).reserved, 10)
  assert.equal((await b.send("songs"))[0].canCancel, true)
  const job = await claim(mf)
  const base = job.id + "/" + job.attempt + "/"
  const input = await mf.dispatchFetch(origin + "/processor/v2/" + base + "input/source", { headers: worker })
  assert.equal(await input.text(), "audio")
  await b.send(path, {}, 409)
  const files = await putOutputs(mf, base)
  await json(processor(mf, base + "finish", { files, duration: 20 }))
  assert.equal((await b.send("songs/" + id)).status, "ready")
  assert.deepEqual((await b.send("requests")).songs, [id])
  assert.deepEqual((await a.send("requests")).songs, [])
  assert.equal((await a.send("account/balance")).available, 100)
  assert.equal((await b.send("account/balance")).reserved, 0)
  assert.equal((await b.send("account/balance")).available, 90)
  for (const [client, outcome] of [[a, "request released"], [b, "request spent"]]) {
    const { ledger } = await client.send("account")
    assert.deepEqual(ledger.filter((r) => r.reason.startsWith("request ")).map((r) => r.reason).sort(),
      ["request reserved", outcome].sort())
  }
})

test("The original requester can rejoin the running job with exactly one fresh reservation", async (t) => {
  const mf = await preview(t, undefined, undefined, env)
  const a = await browser(mf), b = await browser(mf)
  await register(a)
  await register(b)
  const track = { externalId: "studio~rejoin", title: "Rejoin" }
  const { id } = await a.send("requests", track)
  const { token } = await a.send("import", {})
  await put(mf, "/api/import/" + token + "/file/0", a.headers, Buffer.from("audio"))
  await a.send("import/" + token + "/finish", { requestId: id, size: 5 })
  assert.equal((await b.send("requests", track)).id, id)
  const cancel = "songs/" + id + "/cancel"
  await a.send(cancel, {})
  assert.equal((await a.send("account/balance")).available, 100)
  assert.deepEqual((await a.send("requests")).songs, [])

  const job = await claim(mf)
  const base = job.id + "/" + job.attempt + "/"
  await json(processor(mf, base + "progress", { stage: "Separating", progress: 42 }))
  const joins = await Promise.all([a.send("requests", track), a.send("requests", track)])
  for (const song of joins) {
    assert.equal(song.id, id)
    assert.equal(song.requestedByMe, true)
    assert.equal(song.progress, 42)
  }
  await a.send(cancel, {}, 409)
  for (const client of [a, b]) {
    assert.deepEqual((await client.send("requests")).songs, [id])
    const balance = await client.send("account/balance")
    assert.equal(balance.available, 90)
    assert.equal(balance.reserved, 10)
  }

  const files = await putOutputs(mf, base)
  await json(processor(mf, base + "finish", { files, duration: 20 }))
  assert.equal((await json(processor(mf, "claim"))).idle, true)
  for (const client of [a, b]) {
    assert.equal((await client.send("songs/" + id)).status, "ready")
    const { balance, ledger } = await client.send("account")
    assert.equal(balance.available, 90)
    assert.equal(balance.reserved, 0)
    const count = (reason) => ledger.filter((row) => row.reason === reason).length
    assert.equal(count("request reserved"), client === a ? 2 : 1)
    assert.equal(count("request released"), client === a ? 1 : 0)
    assert.equal(count("request spent"), 1)
  }
})

test("Each withdrawal refunds only its own hold and the last permits a fresh import", async (t) => {
  const mf = await preview(t, undefined, undefined, env)
  const a = await browser(mf), other = await browser(mf)
  await register(a)
  const add = async (client = a, status = 200) => {
    const bytes = Buffer.from("queued input")
    const { token } = await client.send("import", {})
    await put(mf, "/api/import/" + token + "/file/0", client.headers, bytes)
    return client.send("import/" + token + "/finish", { title: "Queued", size: bytes.length }, status)
  }
  const first = await add()
  const path = "songs/" + first.id + "/cancel"
  assert.equal((await a.send("songs"))[0].canCancel, true)
  assert.deepEqual(await other.send("songs"), [])
  await other.send(path, {}, 404)
  await add(other, 402)
  assert.deepEqual(await other.send("requests"), { songs: [], repairs: [] })
  await register(other)
  assert.equal((await add(other)).id, first.id)
  assert.equal((await add(other)).id, first.id)
  assert.equal((await other.send("account/balance")).reserved, 10)
  assert.equal((await other.send("songs"))[0].canCancel, true)
  await other.send(path, {})
  await other.send(path, {}, 404)
  assert.equal((await other.send("account/balance")).available, 100)
  assert.deepEqual(await other.send("songs"), [])
  assert.equal((await a.send("songs"))[0].id, first.id)
  await a.send("songs/" + first.id, {}, 403, "DELETE")
  assert.equal((await a.send("account/balance")).reserved, 10)
  await a.send(path, {})
  await a.send(path, {}, 404)
  assert.deepEqual(await a.send("songs"), [])
  assert.deepEqual(await a.send("requests"), { songs: [], repairs: [] })
  const balance = await a.send("account/balance")
  assert.equal(balance.available, 100)
  assert.equal(balance.reserved, 0)
  assert.equal((await other.send("account/balance")).available, 100)
  assert.equal((await other.send("account/balance")).reserved, 0)
  const again = await add()
  assert.notEqual(again.id, first.id)
  await claim(mf)
  assert.equal((await a.send("songs/" + again.id)).stage, "Reading audio")
  await a.send("songs/" + again.id + "/cancel", {}, 409)
  assert.equal((await a.send("account/balance")).reserved, 10)
})

async function completeTrack(mf, client, title, result, lyrics, outputs) {
  const { token } = await client.send("import", {})
  const data = Buffer.from(title)
  await put(mf, "/api/import/" + token + "/file/0", client.headers, data)
  const song = await client.send("import/" + token + "/finish", { title, size: data.length, lyrics })
  const job = await claim(mf)
  const base = job.id + "/" + job.attempt + "/"
  const files = await putOutputs(mf, base, outputs)
  await json(processor(mf, base + "finish", { files, duration: 20, ...result }))
  return client.send("songs/" + song.id)
}

test("Language correction respects capability, original version, deduplication and protected text", async t => {
  const mf = await preview(t, undefined, undefined, env)
  const a = await browser(mf)
  await register(a)
  const original = [{ start: 1, end: 3, text: "Draft" }]
  const s = await completeTrack(mf, a, "Example", { lyrics: original })
  const path = "songs/" + s.id + "/feedback"
  const report = { rating: "bad", reasons: ["wrong_language"], position: 11 }
  for (const targetLanguage of [undefined, "auto", "constructor", ["hr"]])
    await a.send(path, { ...report, targetLanguage }, 400)
  const first = await a.send(path, { ...report, reasons: ["wrong_words", "wrong_language"], targetLanguage: "hr" })
  const duplicate = await a.send(path, { ...report, position: 18, targetLanguage: "hr" })
  assert.equal(duplicate.job.id, first.job.id)
  await delay(120)
  assert.ok((await json(processor(mf, "claim"))).idle)
  const job = await claim(mf, { languageRepair: 1 })
  assert.deepEqual(job.repair.reasons, ["wrong_language"])
  assert.equal(job.repair.targetLanguage, "hr")
  assert.equal(job.sheet, undefined)
  const finish = opusBase(job) + "finish"
  const lyrics = [{ start: 1, end: 4, text: "Primjer" }]
  await json(processor(mf, finish, { lyrics, transcribedLanguage: "en" }), 400)
  await json(processor(mf, finish, { lyrics, transcribedLanguage: "hr", catalogVerified: true }), 400)
  await json(processor(mf, finish, { lyrics, transcribedLanguage: "hr" }))
  const updated = await a.send("songs/" + s.id)
  assert.equal(updated.lyricsDraft, true)
  assert.equal(updated.lyrics[0].text, "Primjer")
  const b = await browser(mf)
  assert.equal((await b.send(path)).job, null)
  await register(b)
  const known = await completeTrack(mf, b, "Edited", {}, "[00:01.00]Original")
  await b.send("songs/" + known.id + "/feedback", {
    rating: "bad", reasons: ["wrong_words"], note: "lyrics in english, should be in Croatian", position: 13,
  })
  const protectedJob = await claim(mf, { languageRepair: 1 })
  assert.equal(protectedJob.repair.targetLanguage, "hr")
  await json(processor(mf, opusBase(protectedJob) + "finish", { lyrics, transcribedLanguage: "hr" }), 400)
  await json(processor(mf, opusBase(protectedJob) + "finish", {}))
  assert.equal((await b.send("songs/" + known.id)).lyrics[0].text, "Original")
})

test("Instrumental classification respects lyrics, explicit corrections and previous versions", async (t) => {
  const mf = await preview(t, undefined, undefined, env)
  const a = await browser(mf)
  await register(a)
  const inst = await completeTrack(mf, a, "Piano", { instrumental: true })
  assert.equal(inst.status, "ready")
  assert.equal(inst.instrumental, true)
  assert.equal(inst.hasLyrics, false)
  assert.equal(inst.lyricsStage, "instrumental")
  assert.equal((await a.send("songs"))[0].instrumental, true)
  const timed = await completeTrack(mf, a, "Duet", { instrumental: true }, "[00:01.00]Voice")
  assert.ok(!timed.instrumental && timed.hasLyrics)
  assert.equal(timed.lyricsStage, "ready")
  const unknown = await completeTrack(mf, a, "Unknown", { instrumental: false })
  assert.ok(!unknown.instrumental && !unknown.hasLyrics)
  assert.equal(unknown.lyricsStage, "unavailable")
  const feedback = "songs/" + inst.id + "/feedback"
  await a.send(feedback, { rating: "bad", reasons: ["missing_lyrics"] })
  const repair = await claim(mf, { checkInstrumental: true })
  assert.deepEqual(repair.repair.reasons, ["missing_lyrics"])
  const lyrics = [{ start: 1, end: 3, text: "Voice" }]
  await json(processor(mf, repair.id + "/" + repair.attempt + "/finish", { lyrics }))
  const fixed = await a.send("songs/" + inst.id)
  assert.ok(!fixed.instrumental && fixed.hasLyrics)
  assert.deepEqual(fixed.lyrics, lyrics)
  await mf.reconfigure({ PJEVO_REVIEWER_ID: a.guest.id })
  await a.send(feedback + "/revert", { jobId: repair.id })
  assert.equal((await a.send("songs/" + inst.id)).instrumental, true)
  const edited = await a.send("songs/" + inst.id, { lyrics }, 200, "PATCH")
  assert.ok(edited.hasLyrics && !edited.instrumental)
  assert.equal((await json(processor(mf, "claim", { checkInstrumental: true }))).idle, true)
})

test("Idle processors can classify previously untagged stems once without changing audio or credits", async (t) => {
  const mf = await preview(t, undefined, undefined, env)
  const a = await browser(mf)
  await register(a)
  const track = await completeTrack(mf, a, "Legacy", {})
  const balance = (await a.send("account/balance")).available
  assert.equal((await json(processor(mf, "claim"))).idle, true)
  const capabilities = { checkInstrumental: true }
  const scan = await claim(mf, capabilities)
  assert.equal(scan.checkInstrumental, true)
  assert.deepEqual(scan.inputs, { original: 42, lead: 42, backing: 42 })
  const base = scan.id + "/" + scan.attempt + "/"
  const input = (name) => mf.dispatchFetch(origin + "/processor/v2/" + base + "input/" + name, { headers: worker })
  assert.equal((await input("lead")).status, 200)
  assert.notEqual((await input("source")).status, 200)
  await json(processor(mf, base + "progress"))
  await json(processor(mf, base + "finish", { instrumental: 1 }), 400)
  await json(processor(mf, base + "finish", { instrumental: true }))
  await json(processor(mf, base + "finish", { instrumental: true }), 409)
  assert.equal((await json(processor(mf, "claim", capabilities))).idle, true)
  const tagged = await a.send("songs/" + track.id)
  assert.equal(tagged.instrumental, true)
  assert.equal(tagged.lyricsStage, "instrumental")
  assert.deepEqual(tagged.audio, track.audio)
  assert.equal((await a.send("account/balance")).available, balance)
  assert.deepEqual(await a.send("repairs"), [])

  const next = await completeTrack(mf, a, "Concurrent", {})
  const pending = await claim(mf, capabilities)
  await mf.reconfigure({ PJEVO_REVIEWER_ID: a.guest.id })
  const path = "songs/" + next.id
  await a.send(path, { lyrics: [{ start: 1, end: 3, text: "Voice" }] }, 200, "PATCH")
  await json(processor(mf, pending.id + "/" + pending.attempt + "/finish", { instrumental: true }), 409)
  assert.equal((await a.send(path)).lyricsStage, "ready")
})

const opusStatus = (mf, since, code = 200) =>
  json(mf.dispatchFetch(origin + "/processor/v2/opus/status", {
    headers: since === undefined ? worker : { ...worker, "X-Pjevo-Since": String(since) },
  }), code)
const opusBase = (job) => job.id + "/" + job.attempt + "/"
const capable = { opus: 1 }
const slots = ["original", "karaoke", "guide", "instrumental", "lead", "backing"]

// Six aligned sections per rendition of the 20s FLAC fixture. The opt-in
// native test below exercises the same endpoints using real encoded audio.
async function putPacks(mf, base, names = slots) {
  const opus = { v: 1, frames: 960000 }, files = {}
  for (const tier of ["low", "high"]) {
    const size = tier === "low" ? 128 : 192
    const frame = Buffer.alloc(size)
    frame.write("OggS")
    frame.write("OpusHead\x01\x02", 28)
    opus[tier] = Object.fromEntries(names.map((name, i) => [
      name, { offset: size * 6 * i, sizes: Array(6).fill(size) },
    ]))
    const pack = Buffer.concat(Array(6 * names.length).fill(frame))
    await put(mf, "/processor/v2/" + base + "output/" + tier + "/0", worker, pack)
    files[tier] = pack.length
  }
  return { opus, files }
}

test("Only capable processors can backfill Opus, with atomic publication and private cache revalidation", async (t) => {
  const other = { Authorization: "Bearer other." + "b".repeat(64) }
  const mf = await preview(t, undefined, undefined, {
    PROCESSORS: JSON.stringify({ mac: key, other: "b".repeat(64) }),
  })
  const a = await browser(mf)
  await register(a)
  const track = await completeTrack(mf, a, "Legacy", { instrumental: false })
  const path = "songs/" + track.id
  const balance = (await a.send("account/balance")).available
  assert.equal((await mf.dispatchFetch(origin + "/processor/v2/opus/status", { headers: a.headers })).status, 401)
  assert.equal((await opusStatus(mf)).remaining, 1)
  assert.equal((await json(processor(mf, "claim"))).idle, true)
  assert.equal((await json(processor(mf, "claim", { opus: true }))).idle, true)
  const job = await claim(mf, capable)
  assert.equal(job.opus, 1)
  assert.deepEqual(job.inputs, { lead: 42, backing: 42, instrumental: 42 })
  const base = opusBase(job)
  assert.equal((await opusStatus(mf)).active, 1)
  assert.equal((await json(processor(mf, "claim", capable, other))).idle, true)
  await json(processor(mf, base + "progress", {}, other), 409)
  await json(processor(mf, base + "progress"))
  const input = (slot) => mf.dispatchFetch(origin + "/processor/v2/" + base + "input/" + slot, { headers: worker })
  assert.equal((await input("original")).status, 404)
  assert.equal((await input("lead")).status, 200)
  await put(mf, "/processor/v2/" + base + "output/lead/0", worker, Buffer.from("data"), 400)
  await put(mf, "/processor/v2/" + base + "output/high/19", worker, Buffer.from("data"), 400)
  const { opus, files } = await putPacks(mf, base)
  const finish = (manifest = opus, lengths = files) => processor(mf, base + "finish", { opus: manifest, files: lengths })
  await json(finish({ ...opus, frames: 1 }), 400)
  await json(finish({ ...opus, low: { ...opus.low, lead: opus.low.original } }), 400)
  await json(finish({ ...opus, high: { ...opus.high, lead: { offset: 0, sizes: [1] } } }), 400)
  await json(finish(opus, { ...files, high: files.high - 1 }), 422)
  assert.equal((await a.send(path)).opus, undefined)
  const commits = await Promise.all([finish(), finish()])
  assert.deepEqual(commits.map((r) => r.status).sort(), [200, 409])
  await json(finish(), 409)
  assert.equal((await json(processor(mf, "claim", capable))).idle, true)
  assert.deepEqual(await opusStatus(mf), {
    total: 1, ready: 1, remaining: 0, active: 0, failed: 0,
    bytes: files.low + files.high, lowBytes: files.low, highBytes: files.high,
    karaoke: { count: 1, lowBytes: 768, highBytes: 1152, flacBytes: 84, lowOver5MB: 0 },
  })
  assert.equal((await a.send("account/balance")).available, balance)
  assert.equal((await a.send("songs"))[0].opus, undefined)
  const detail = await a.send(path)
  assert.deepEqual(detail.audio, track.audio)
  const { urls, ...manifest } = detail.opus
  assert.deepEqual(manifest, opus)
  const play = { song: track.id, id: "c".repeat(32), elapsed: 0 }
  const media = (url, headers) => mf.dispatchFetch(origin + url, {
    headers: { ...a.headers, "X-Pjevo-Play": play.id, Range: "bytes=768-771", ...headers },
  })
  assert.equal((await media(urls.low)).status, 403)
  await a.send("playback", { ...play, action: "start" })
  const cold = await media(urls.low)
  assert.equal(cold.status, 206)
  assert.equal(await cold.text(), "OggS")
  assert.equal(cold.headers.get("Content-Range"), "bytes 768-771/" + files.low)
  assert.equal(cold.headers.get("Cache-Control"), "private, no-cache, must-revalidate")
  assert.equal(cold.headers.get("Vary"), "Cookie, X-Pjevo-Review")
  const etag = cold.headers.get("ETag")
  assert.ok(etag)
  const cached = { "If-None-Match": etag }
  assert.equal((await media(urls.high, cached)).status, 206)
  await a.send("playback", { ...play, action: "cancel" })
  assert.equal((await media(urls.low, cached)).status, 403)
  play.id = "d".repeat(32)
  await a.send("playback", { ...play, action: "start" })
  assert.equal((await media(urls.low, cached)).status, 304)
  await a.send(path + "/feedback", { rating: "bad", reasons: ["wrong_part"], position: 3 })
  const repair = await claim(mf, capable)
  assert.ok(repair.repair)
  const replacement = await putOutputs(mf, opusBase(repair), ["lead", "backing", "instrumental"])
  await json(processor(mf, opusBase(repair) + "finish", { files: replacement }))
  assert.equal((await media(urls.low, cached)).status, 403)
  assert.equal((await a.send(path)).opus, undefined)
  assert.equal((await opusStatus(mf)).ready, 0)
  const again = opusBase(await claim(mf, capable))
  await json(processor(mf, again + "finish", await putPacks(mf, again)))
  const next = (await a.send(path)).opus.urls.low
  assert.notEqual(next, urls.low)
  assert.equal((await media(next, cached)).status, 206)
  await mf.reconfigure({ PJEVO_REVIEWER_ID: a.guest.id })
  await a.send(path + "/feedback/revert", { jobId: repair.id })
  assert.deepEqual((await a.send(path)).opus.urls, urls)
  assert.equal((await json(processor(mf, "claim", capable))).idle, true)
  await a.send(path, {}, 200, "DELETE")
  assert.equal((await opusStatus(mf)).total, 0)
})

test("A drained Opus backlog wakes for publications and reuses metadata-only edits after restart", async (t) => {
  const mf = await preview(t, undefined, undefined, env)
  const a = await browser(mf)
  await register(a)
  const idle = async () => assert.equal((await json(processor(mf, "claim", capable))).idle, true)
  await idle()
  await mf.reconfigure({ PJEVO_REVIEWER_ID: a.guest.id })
  await idle()
  const track = await completeTrack(mf, a, "New", { instrumental: false })
  const first = await json(processor(mf, "opus/claim", capable))
  assert.equal(first.id, track.id)
  const base = opusBase(first)
  await json(processor(mf, base + "finish", await putPacks(mf, base)))
  await idle()
  await mf.reconfigure({})
  await idle()
  const path = "songs/" + track.id
  const before = (await a.send(path)).opus
  const edited = await a.send(path, { lyrics: [{ start: 1, end: 3, text: "Updated" }] }, 200, "PATCH")
  assert.deepEqual(edited.opus.low, before.low)
  assert.deepEqual(edited.opus.high, before.high)
  assert.notEqual(edited.opus.urls.low, before.urls.low)
  assert.notEqual(edited.opus.urls.high, before.urls.high)
  await idle()
  assert.equal((await opusStatus(mf)).ready, 1)
})

test("The manual historical Opus route only encodes inactive versions", async (t) => {
  const mf = await preview(t, undefined, undefined, env)
  const a = await browser(mf)
  await register(a)
  await mf.reconfigure({ PJEVO_REVIEWER_ID: a.guest.id })
  const track = await completeTrack(mf, a, "Prior version", { instrumental: false })
  const path = "songs/" + track.id
  const historical = () => json(processor(mf, "opus/claim", { ...capable, historical: true }))
  assert.equal((await historical()).idle, true)
  await a.send(path, { lyrics: [{ start: 1, end: 3, text: "Updated" }] }, 200, "PATCH")
  const previous = await historical()
  assert.equal(previous.opus, 1)
  assert.ok(track.audio.original.endsWith("/" + previous.id + "-original.flac"))
  assert.equal((await opusStatus(mf)).active, 0)
  const base = opusBase(previous)
  const lead = await mf.dispatchFetch(origin + "/processor/v2/" + base + "input/lead", { headers: worker })
  assert.equal(lead.status, 200)
  assert.equal((await lead.arrayBuffer()).byteLength, previous.inputs.lead)
  await json(processor(mf, base + "finish", await putPacks(mf, base)))
  assert.equal((await historical()).idle, true)
  assert.equal((await a.send(path)).opus, undefined)
  const next = await claim(mf, capable)
  assert.equal(next.id, track.id)
  const selected = opusBase(next)
  await json(processor(mf, selected + "finish", await putPacks(mf, selected)))
  assert.equal((await opusStatus(mf)).ready, 1)
  assert.equal((await historical()).idle, true)
})

test("Explicit Opus backfills run beside foreground jobs with bounded concurrency", async (t) => {
  const mf = await preview(t, undefined, undefined, env)
  const a = await browser(mf)
  await register(a)
  for (const name of ["First", "Second", "Third"]) await completeTrack(mf, a, name, {})
  const since = Math.max(...(await a.send("songs")).map((s) => s.completedAt)) + 1
  const recent = async () => (await opusStatus(mf, since)).recent
  for (const bad of ["-1", "1.5", "1e9", "NaN", "9007199254740992"]) await opusStatus(mf, bad, 400)
  const background = () => json(processor(mf, "opus/claim", capable))
  await json(processor(mf, "opus/claim", {}), 400)
  const [one, two] = await Promise.all([background(), background()])
  assert.equal(one.opus, 1)
  assert.equal(two.opus, 1)
  assert.notEqual(one.id, two.id)
  assert.equal((await background()).idle, true)
  assert.equal((await json(processor(mf, "claim", capable))).idle, true)
  const { token } = await a.send("import", {})
  await put(mf, "/api/import/" + token + "/file/0", a.headers, Buffer.from("Foreground"))
  const foreground = await a.send("import/" + token + "/finish", { title: "Foreground", size: 10 })
  assert.deepEqual(await recent(), {
    since, total: 0, ready: 0, pending: 0, active: 0, failed: 0,
    newestCompletedAt: null, newestPublishedCompletedAt: null,
    jobs: { queued: 1, processing: 0, failedImports: 0 },
  })
  const job = opusBase(await claim(mf, capable))
  assert.deepEqual((await recent()).jobs, { queued: 0, processing: 1, failedImports: 0 })
  const files = await putOutputs(mf, job)
  await json(processor(mf, job + "finish", { files, duration: 20 }))
  const { completedAt } = await a.send("songs/" + foreground.id)
  const pending = {
    since, total: 1, ready: 0, pending: 1, active: 0, failed: 0,
    newestCompletedAt: completedAt, newestPublishedCompletedAt: null,
    jobs: { queued: 0, processing: 0, failedImports: 0 },
  }
  assert.deepEqual(await recent(), pending)
  assert.equal((await opusStatus(mf)).active, 2)
  const base = opusBase(one)
  await json(processor(mf, base + "finish", await putPacks(mf, base)))
  const fresh = await background()
  assert.equal(fresh.id, foreground.id)
  assert.deepEqual(await recent(), { ...pending, pending: 0, active: 1 })
  assert.equal((await opusStatus(mf)).ready, 1)
  const current = opusBase(fresh)
  await json(processor(mf, current + "finish", await putPacks(mf, current)))
  const done = { ...pending, pending: 0, ready: 1, newestPublishedCompletedAt: completedAt }
  assert.deepEqual(await recent(), done)
  assert.deepEqual((await opusStatus(mf, completedAt)).recent, { ...done, since: completedAt })
  assert.equal((await opusStatus(mf, completedAt + 1)).recent.total, 0)
  await mf.reconfigure(env)
  assert.deepEqual(await recent(), done)
  assert.equal((await opusStatus(mf)).ready, 2)
})

test("Opus retries are bounded, follow split stems and cannot publish across a version change", async (t) => {
  const mf = await preview(t, undefined, undefined, env)
  const a = await browser(mf)
  await register(a)
  const extra = ["harmony", "doubles"]
  const track = await completeTrack(mf, a, "Duet", { instrumental: false }, undefined,
    ["original", "lead", "backing", "instrumental", ...extra])
  const path = "songs/" + track.id
  for (let n = 0; n < 3; n++) {
    const job = await claim(mf, capable)
    assert.deepEqual(job.inputs, { lead: 42, backing: 42, instrumental: 42, harmony: 42, doubles: 42 })
    const base = opusBase(job)
    await json(processor(mf, base + "fail"))
    await json(processor(mf, base + "progress"), 409)
  }
  assert.equal((await opusStatus(mf)).failed, 1)
  const { recent } = await opusStatus(mf, track.completedAt)
  assert.equal(recent.failed, 1)
  assert.equal(recent.pending, 0)
  assert.equal((await json(processor(mf, "claim", capable))).idle, true)
  await mf.reconfigure({ PJEVO_REVIEWER_ID: a.guest.id })
  const edit = (text) => a.send(path, { lyrics: [{ start: 1, end: 3, text }] }, 200, "PATCH")
  await edit("Changed")
  const stale = opusBase(await claim(mf, capable))
  const payload = await putPacks(mf, stale, [...slots, ...extra])
  await edit("Changed again")
  await json(processor(mf, stale + "finish", payload), 409)
  assert.equal((await a.send(path)).opus, undefined)
  const fresh = opusBase(await claim(mf, capable))
  await json(processor(mf, fresh + "finish", await putPacks(mf, fresh, [...slots, ...extra])))
  assert.deepEqual((await a.send(path)).opus.low.doubles, payload.opus.low.doubles)
  assert.equal((await opusStatus(mf)).ready, 1)
})

test("Cover revalidation checks session and private song access before reuse", async (t) => {
  const mf = await preview(t, undefined, undefined, env)
  const a = await browser(mf), other = await browser(mf)
  await register(a)
  const { token } = await a.send("import", {})
  await put(mf, "/api/import/" + token + "/file/0", a.headers, Buffer.from("song"))
  await put(mf, "/api/import/" + token + "/cover/0", a.headers, Buffer.from("cover"))
  const song = await a.send("import/" + token + "/finish", {
    title: "Test", size: 4, coverType: "image/png", coverSize: 5,
  })
  const cover = (headers = {}, method = "GET") =>
    mf.dispatchFetch(origin + song.cover, { method, headers: { ...a.headers, ...headers } })
  const cold = await cover()
  assert.equal(cold.status, 200)
  assert.equal(await cold.text(), "cover")
  const etag = cold.headers.get("ETag")
  assert.match(etag, /^"[a-f0-9]{64}"$/)
  const cached = { "If-None-Match": etag }
  const hit = await cover({ "If-None-Match": '"old", W/' + etag })
  assert.equal(hit.status, 304)
  assert.equal(await hit.text(), "")
  for (const response of [cold, hit]) {
    assert.equal(response.headers.get("ETag"), etag)
    assert.equal(response.headers.get("Vary"), "Cookie")
    assert.equal(response.headers.get("Cache-Control"), "private, no-cache, must-revalidate")
  }
  const head = await cover({}, "HEAD")
  assert.equal(head.status, 200)
  assert.equal(head.headers.get("Content-Length"), "5")
  assert.equal(head.headers.get("ETag"), etag)
  assert.equal(await head.text(), "")
  assert.equal((await cover(cached, "HEAD")).status, 304)
  const partial = await cover({ "If-None-Match": '"old"', Range: "bytes=1-3" })
  assert.equal(partial.status, 206)
  assert.equal(partial.headers.get("Content-Range"), "bytes 1-3/5")
  assert.equal(await partial.text(), "ove")
  assert.equal((await cover({ Range: "bytes=5-" })).status, 416)
  assert.equal((await cover({ ...other.headers, ...cached })).status, 404)
  const revoked = { ...a.headers, ...cached }
  await a.send("account/security", { action: "logout" })
  assert.equal((await cover(revoked)).status, 401)
})

test("Chunked upload, lease isolation, commit, media ranges, credits and repair", async (t) => {
  const mf = await preview(t, undefined, undefined, env)
  const a = await browser(mf),
    other = await browser(mf)
  const bytes = Buffer.from("source input")
  const { token } = await a.send("import", {})
  const path = "/api/import/" + token + "/file/0"
  await put(mf, path, other.headers, bytes, 403)
  await put(mf, path, a.headers, bytes, 422, "0".repeat(64))
  await put(mf, path, a.headers, bytes)
  const params = {
    title: "Test", artist: "Artist & Guest", album: "Night",
    artists: JSON.stringify([" Artist ", null, "Guest"]),
    size: bytes.length, lyrics: "[00:00.20]Sample",
  }
  await a.send("import/" + token + "/finish", params, 402)
  await register(a)
  const s = await a.send("import/" + token + "/finish", params)
  assert.deepEqual(await other.send("songs"), [])
  await other.send("songs/" + s.id, undefined, 404)
  assert.equal((await a.send("songs"))[0].requestedByMe, true)
  assert.deepEqual(s.artists, ["Artist", "Guest"])
  assert.equal(s.album, "Night")
  assert.equal((await a.send("account/balance")).reserved, 10)
  const job = await claim(mf)
  assert.equal(job.sheet.lyrics[0].text, "Sample")
  assert.equal((await json(processor(mf, "claim"))).idle, true)
  const base = job.id + "/" + job.attempt + "/"
  await json(processor(mf, job.id + "/" + "0".repeat(32) + "/progress"), 409)
  const input = await mf.dispatchFetch(origin + "/processor/v2/" + base + "input/source", { headers: worker })
  assert.equal(await input.text(), bytes.toString())
  const files = await putOutputs(mf, base)
  const tags = {
    title: "Ignored", artist: "Ignored", album: "Ignored", album_artist: "Band",
    date: "2020-05-04", track: "3/12", disc: "2", recordingId: "ignored", manual: true,
  }
  await json(processor(mf, base + "finish", { files, duration: 20, tags }))
  await json(processor(mf, base + "finish", { files, duration: 20 }), 409)
  const balance = await a.send("account/balance")
  assert.equal(balance.reserved, 0)
  assert.equal(balance.available, 90)
  const detail = await a.send("songs/" + s.id)
  assert.equal(detail.status, "ready")
  assert.equal(detail.requestedByMe, true)
  await other.send("songs/" + s.id, { liked: true }, 200, "PATCH")
  const [shared] = await other.send("songs")
  assert.equal(shared.id, s.id)
  assert.equal(shared.liked, true)
  assert.ok(!shared.requestedByMe)
  assert.equal((await a.send("songs"))[0].liked, false)
  assert.equal(detail.title, "Test")
  assert.equal(detail.artist, "Artist & Guest")
  assert.equal(detail.album, "Night")
  assert.deepEqual(detail.artists, ["Artist", "Guest"])
  assert.deepEqual(detail.music, { albumArtist: "Band", year: 2020, track: 3, disc: 2 })
  const audio = origin + detail.audio.lead
  assert.equal((await mf.dispatchFetch(audio, { headers: a.headers })).status, 403)
  const play = { song: s.id, id: "b".repeat(32), elapsed: 0 }
  await a.send("playback", { ...play, action: "start" })
  const h = { "X-Pjevo-Play": play.id, Range: "bytes=0-3" }
  assert.equal((await mf.dispatchFetch(audio, { headers: { ...other.headers, ...h } })).status, 403)
  const res = await mf.dispatchFetch(audio, { headers: { ...a.headers, ...h } })
  assert.equal(res.status, 206)
  assert.equal(await res.text(), "fLaC")
  assert.equal(res.headers.get("Content-Range"), "bytes 0-3/42")
  const etag = res.headers.get("ETag")
  assert.ok(etag?.startsWith('"'))
  assert.equal(res.headers.get("Cache-Control"), "private, no-cache, must-revalidate")
  assert.equal(res.headers.get("Vary"), "Cookie, X-Pjevo-Review")
  const replay = (owner = a, tag = etag) =>
    mf.dispatchFetch(audio, {
      headers: { ...owner.headers, ...h, "X-Pjevo-Play": play.id, "If-None-Match": tag },
    })
  assert.equal((await replay(other)).status, 403)
  const stale = await replay(a, '"old"')
  assert.equal(stale.status, 206)
  assert.equal(await stale.text(), "fLaC")
  const canceled = await a.send("playback", { ...play, action: "cancel" })
  assert.equal((await replay()).status, 403)
  assert.equal(canceled.available, 90)
  assert.equal((await a.send("songs/" + s.id + "/played", {})).plays, 0)
  play.id = "c".repeat(32)
  await a.send("playback", { ...play, action: "start" })
  const hit = await replay()
  assert.equal(hit.status, 304)
  assert.equal(hit.headers.get("ETag"), etag)
  assert.equal(hit.headers.get("Cache-Control"), res.headers.get("Cache-Control"))
  assert.equal(await hit.text(), "")
  for (let i = 0; i < 2; i++)
    assert.equal((await a.send("playback", { ...play, action: "progress", elapsed: 10000 })).available, 89)
  assert.equal((await a.send("songs/" + s.id + "/played", {})).plays, 1)
  const { ledger } = await a.send("account")
  assert.equal(ledger.filter((row) => row.reason === "play spent").length, 1)
  assert.equal(ledger.filter((row) => row.reason === "play released").length, 1)
  assert.equal(ledger.filter((row) => row.reason === "request reserved").length, 1)
  await a.send("songs/" + s.id + "/feedback", { rating: "bad", reasons: ["wrong_part"], position: 3 })
  assert.deepEqual(await other.send("repairs"), [])
  assert.equal((await other.send("songs/" + s.id + "/feedback")).job, null)
  const repair = await claim(mf)
  assert.deepEqual(repair.repair.partPositions, [3])
  await json(
    processor(mf, repair.id + "/" + repair.attempt + "/finish", {
      files: {},
      singers: { count: 1, segments: [{ start: 1, end: 3, singer: 1 }] },
    }),
  )
  assert.equal((await a.send("songs/" + s.id)).singers.count, 1)
  // The earlier media URL no longer names the active version.
  assert.equal((await replay()).status, 403)
  assert.deepEqual((await a.send("songs"))[0].music, detail.music)
  assert.equal((await a.send("repairs"))[0].status, "applied")
  assert.deepEqual(await other.send("repairs"), [])
  const another = await other.send("songs/" + s.id + "/feedback", {
    rating: "bad", reasons: ["early"], position: 6,
  })
  assert.equal((await other.send("repairs"))[0].id, another.job.id)
  const coReporter = await browser(mf)
  const sharedJob = await coReporter.send("songs/" + s.id + "/feedback", {
    rating: "bad", reasons: ["wrong_part"], position: 11,
  })
  assert.equal(sharedJob.job.id, another.job.id)
  assert.deepEqual(sharedJob.job.reasons, ["wrong_part"])
  assert.equal(sharedJob.job.position, 11)
  assert.deepEqual((await other.send("repairs"))[0].reasons, ["early"])
  assert.equal((await a.send("repairs"))[0].id, repair.id)
  assert.equal((await a.send("songs/" + s.id + "/feedback")).job.id, repair.id)
})

test("One catalog job and one reservation per requester through progress, retries and completion", async (t) => {
  const secret = "q".repeat(40)
  const source = [Buffer.alloc(8388608, 63), Buffer.from("tail")]
  const calls = []
  const services = {
    ...env,
    PJEVO_PROVIDER_SERVICES: JSON.stringify({ studio: { worker: "audio-source" } }),
    PJEVO_PROVIDER_TOKENS_JSON: JSON.stringify({ studio: secret }),
  }
  const mf = await preview(t, undefined, undefined, services, undefined, {
    CATALOG_0: async (req) => {
      assert.equal(req.headers.get("Authorization"), "Bearer " + secret)
      assert.equal(req.headers.get("Cookie"), null)
      const op = new URL(req.url).pathname.split("/").pop()
      calls.push(op)
      if (op === "manifest")
        return Response.json({
          protocolVersion: 1,
          transport: "private-post",
          name: "Studio",
          id: "studio",
          capabilities: ["audio", "search", "lyrics"],
          surfaces: ["music"],
          domains: [],
        })
      const p = await req.json()
      assert.equal(p.protocolVersion, 1)
      if (op === "search")
        return Response.json([{ title: "Example", artist: "Group", externalId: "abc", duration: 20 }])
      assert.equal(p.externalId, "abc")
      if (op === "lyrics")
        return Response.json({ lyrics: [{ start: 0, end: 1, text: "Line" }], credit: "Example" })
      return new Response(Buffer.concat([
        Buffer.from('{"progress":40}\n{"externalId":"abc","meta":{"vcodec":"none","ext":"wav"},"size":8388612}\n'),
        ...source,
      ]))
    },
  })
  const a = await browser(mf)
  await register(a)
  const [s] = await a.send("search?q=Example")
  assert.equal(s.externalId, "studio~abc")
  const [first, second] = await Promise.all([1, 2].map(() => a.send("requests", { ...s, acquire: true })))
  assert.equal(first.id, second.id)
  const guest = await browser(mf)
  assert.deepEqual(await guest.send("songs"), [])
  await guest.send("requests", { ...s, acquire: true }, 402)
  assert.deepEqual(await guest.send("requests"), { songs: [], repairs: [] })
  assert.deepEqual(await guest.send("songs"), [])
  assert.equal((await guest.send("account/balance")).reserved, 0)
  const job = await claim(mf)
  assert.equal(job.sheet.lyrics[0].text, "Line")
  assert.equal(job.inputs.source, 8388612)
  await json(processor(mf, job.id + "/" + job.attempt + "/progress", { stage: "Separating", progress: 42 }))
  const b = await browser(mf)
  await register(b)
  const joins = await Promise.all([1, 2].map(() => b.send("requests", { ...s, acquire: true })))
  assert.deepEqual(joins.map((r) => r.id), [first.id, first.id])
  for (const client of [a, b]) {
    assert.deepEqual(await client.send("requests"), { songs: [first.id], repairs: [] })
    assert.equal((await client.send("songs"))[0].progress, 42)
    assert.equal((await client.send("account/balance")).reserved, 10)
  }
  await json(processor(mf, job.id + "/" + job.attempt + "/fail"))
  for (const client of [a, b]) assert.equal((await client.send("account/balance")).reserved, 10)
  const again = await claim(mf)
  assert.equal(again.id, job.id)
  assert.notEqual(again.attempt, job.attempt)
  assert.equal(calls.filter((v) => v === "audio").length, 1)
  await json(processor(mf, job.id + "/" + job.attempt + "/progress"), 409)
  const base = again.id + "/" + again.attempt + "/"
  const files = await putOutputs(mf, base)
  await json(processor(mf, base + "finish", { files, duration: 20 }))
  assert.equal((await json(processor(mf, "claim"))).idle, true)
  for (const client of [a, b]) {
    assert.deepEqual(await client.send("requests"), { songs: [first.id], repairs: [] })
    assert.equal((await client.send("songs"))[0].status, "ready")
    const balance = await client.send("account/balance")
    assert.equal(balance.available, 90)
    assert.equal(balance.reserved, 0)
    const { ledger } = await client.send("account")
    for (const reason of ["request reserved", "request spent"])
      assert.equal(ledger.filter((row) => row.reason === reason).length, 1)
  }
  assert.equal((await guest.send("requests", { ...s, acquire: true })).id, first.id)
  assert.equal((await guest.send("account/balance")).available, 5)
  const pack = opusBase(await claim(mf, capable))
  await json(processor(mf, pack + "finish", await putPacks(mf, pack)))
  const work = await claim(mf, { compact: 1 })
  const proof = await json(processor(mf, "compact/" + opusBase(work) + "prove", {
    source: source.map(b => sha(b).toString("hex")), files: {},
  }))
  assert.equal(Object.keys(proof.keep).length, 4)
})

test("Catalog credits survive search, suggestions, link imports and alternate selection", async (t) => {
  const row = {
    title: "Example", externalId: "first", duration: 20, artist: "Group feat. Guest",
    artists: ["Group", null, " Guest ", {}], album: " Dawn ", music: { manual: true },
  }
  const services = {
    ...env,
    PJEVO_PROVIDER_SERVICES: JSON.stringify({ studio: { worker: "audio-source" } }),
    PJEVO_PROVIDER_TOKENS_JSON: JSON.stringify({ studio: "m".repeat(40) }),
  }
  const mf = await preview(t, undefined, undefined, services, undefined, {
    CATALOG_0: async (req) => {
      const op = new URL(req.url).pathname.split("/").pop()
      if (op === "manifest")
        return Response.json({
          protocolVersion: 1, transport: "private-post", id: "studio", name: "Studio",
          capabilities: ["audio", "search", "suggestions", "alternates", "resolve"],
          surfaces: ["music"], domains: ["music.example.org"],
        })
      if (op === "search") return Response.json([row])
      if (op === "suggestions") return Response.json([{ ...row, externalId: "another" }])
      if (op === "resolve") return Response.json([{ ...row, externalId: "link" }])
      if (op === "alternates")
        return Response.json({
          candidates: [{
            externalId: "alt", title: "Other version", duration: 21,
            artist: "Band", artists: ["Band"], album: "Different album",
          }],
        })
      assert.equal(op, "audio")
      const p = await req.json()
      if (p.externalId === "first") return new Response('{"error":"unavailable"}\n')
      assert.equal(p.externalId, "alt")
      return new Response('{"externalId":"alt","meta":{"vcodec":"none","artists":["Band","Guest"]},"size":4}\n1234')
    },
  })
  const a = await browser(mf)
  await register(a)
  const [found] = await a.send("search?q=Example")
  const requested = await a.send("requests", { ...found, acquire: true })
  await claim(mf)
  const { items } = await a.send("suggestions?after=" + requested.id)
  const { token } = await a.send("import", {})
  await put(mf, "/api/import/" + token + "/file/0", a.headers, Buffer.from("source"))
  const linked = await a.send("import/" + token + "/finish", {
    size: 6, catalogLink: "https://music.example.org/share",
  })
  for (const item of [found, requested, items[0], linked]) {
    assert.deepEqual(item.artists, ["Group", "Guest"])
    assert.equal(item.album, "Dawn")
    assert.equal(item.music, undefined)
  }
  const selected = await a.send("songs/" + requested.id)
  assert.equal(selected.requestedExternalId, "studio~first")
  assert.equal(selected.externalId, "studio~alt")
  assert.equal(selected.title, "Other version")
  assert.equal(selected.artist, "Band")
  assert.equal(selected.album, "Different album")
  assert.deepEqual(selected.artists, ["Band", "Guest"])
})

test("Decoded file tags supply missing metadata without accepting arbitrary fields", async (t) => {
  const mf = await preview(t, undefined, undefined, env)
  const a = await browser(mf)
  await register(a)
  const { token } = await a.send("import", {})
  await put(mf, "/api/import/" + token + "/file/0", a.headers, Buffer.from("source"))
  const song = await a.send("import/" + token + "/finish", { size: 6 })
  const job = await claim(mf)
  await json(processor(mf, job.id + "/" + job.attempt + "/decoded", {
    duration: 30,
    tags: {
      title: "Noć", artist: "Đurđa", album: "Mjesec", albumartist: "Grupa",
      year: "2008", disc: "-1", track: "2/14", manual: true, releaseId: "invalid",
    },
  }))
  const result = await a.send("songs/" + song.id)
  assert.equal(result.title, "Noć")
  assert.equal(result.artist, "Đurđa")
  assert.equal(result.album, "Mjesec")
  assert.deepEqual(result.music, { albumArtist: "Grupa", year: 2008, track: 2 })
})

test("MusicBrainz alarm adds album and band credits, and only reviewers can correct them", async (t) => {
  const band = { id: "00000000-0000-4000-8000-000000000001", name: "River Band", type: "Group" }
  const recording = {
    id: "00000000-0000-4000-8000-000000000002",
    title: "Ljeto", length: 20000, "artist-credit": [{ artist: band }],
  }
  const album = {
    id: "00000000-0000-4000-8000-000000000003",
    title: "Seasons", status: "Official", "artist-credit": [{ artist: band }],
    "release-group": { id: "00000000-0000-4000-8000-000000000004", "primary-type": "Album" },
  }
  const calls = []
  const mf = await preview(t, undefined, undefined, { ...env, PJEVO_MUSICBRAINZ: "0" }, (req) => {
    const url = new URL(req.url)
    assert.equal(req.method, "GET")
    assert.equal(req.headers.get("Authorization"), null)
    assert.equal(req.headers.get("Cookie"), null)
    assert.match(req.headers.get("User-Agent"), /Pjevo/)
    calls.push(url.origin + url.pathname)
    if (url.pathname === "/ws/2/recording")
      return Response.json({ count: 1, recordings: [{ ...recording, releases: [album] }] })
    if (url.pathname === "/ws/2/release/" + album.id)
      return Response.json({ ...album, media: [{ position: 1, tracks: [{ position: 1, recording }] }] })
    return new Response(null, { status: 404 })
  })
  const a = await browser(mf)
  await register(a)
  const { token } = await a.send("import", {})
  await put(mf, "/api/import/" + token + "/file/0", a.headers, Buffer.from("source"))
  const song = await a.send("import/" + token + "/finish", {
    size: 6, title: recording.title, artist: band.name,
  })
  const job = await claim(mf)
  const base = job.id + "/" + job.attempt + "/"
  const files = await putOutputs(mf, base)
  await json(processor(mf, base + "finish", { files, duration: 20 }))
  assert.equal((await a.send("songs/" + song.id)).musicStatus, undefined)
  assert.equal(calls.length, 0)
  await mf.reconfigure({ PJEVO_MUSICBRAINZ: "1" })
  let matched
  for (let n = 0; n < 100; n++) {
    matched = (await a.send("songs")).find((row) => row.id === song.id)
    if (matched?.musicStatus) break
    await delay(100)
  }
  assert.equal(matched.musicStatus, "matched", JSON.stringify(matched))
  assert.deepEqual(calls, [
    "https://musicbrainz.org/ws/2/recording",
    "https://musicbrainz.org/ws/2/release/" + album.id,
  ])
  assert.equal(matched.music.recordingId, recording.id)
  assert.deepEqual(matched.music.artists, [band])
  assert.equal(matched.album, album.title)
  assert.equal(matched.music.releaseId, album.id)
  assert.equal(matched.music.tracks[0].recordingId, recording.id)
  await a.send("songs/" + song.id + "/metadata", {
    action: "save", revision: matched.musicRevision, title: recording.title,
    artist: "Other Band", artists: ["Other Band"], album: album.title,
  }, 403)
  const detail = await a.send("songs/" + song.id)
  assert.equal(detail.artist, band.name)
  assert.deepEqual(detail.music, matched.music)

  // A new release may enable review access or disable the upstream lookup.
  const path = "songs/" + song.id
  await mf.reconfigure({ PJEVO_REVIEWER_ID: a.guest.id, PJEVO_MUSICBRAINZ: "0" })
  assert.equal((await a.send("account")).reviewer, true)
  assert.equal((await a.send(path)).musicRevision, matched.musicRevision)
  await a.send(path + "/metadata", {
    action: "save", revision: matched.musicRevision, title: "Corrected",
    artist: "Other Band", artists: ["Other Band"], album: "My album", disc: 2, track: 7,
  })
  const saved = await a.send(path)
  assert.equal(saved.musicStatus, "manual")
  assert.equal(saved.album, "My album")
  assert.equal(saved.music.track, 7)
  assert.equal(saved.music.recordingId, undefined)
  assert.deepEqual(saved.audio, detail.audio)
  await a.send(path + "/metadata", { action: "reset", revision: matched.musicRevision }, 409)
  await a.send(path + "/metadata", { action: "detach", revision: saved.musicRevision })
  const original = await a.send(path)
  assert.equal(original.artist, band.name)
  assert.equal(original.album, "")
  assert.equal(calls.length, 2)
  await mf.reconfigure({ PJEVO_MUSICBRAINZ: "1" })
  const { candidates } = await a.send(path + "/metadata", { action: "search", title: recording.title, artist: band.name })
  assert.equal(candidates[0].releaseId, album.id)
  await a.send(path + "/metadata", {
    action: "match", revision: original.musicRevision, recordingId: recording.id, releaseId: album.id,
  })
  const selected = await a.send(path)
  assert.equal(selected.musicStatus, "manual")
  assert.equal(selected.music.releaseId, album.id)
  assert.equal(selected.music.tracks.length, 1)
  await a.send(path + "/metadata", { action: "reset", revision: selected.musicRevision })
  for (let n = 0; n < 60 && (await a.send(path)).musicStatus !== "matched"; n++) await delay(50)
  assert.equal((await a.send(path)).musicStatus, "matched")
  assert.equal(calls.length, 4)
})

// Opt in with make test-native. No real library, cloud account or provider is used.
test(
  "Mac processor against the bundled Worker, SQLite and R2",
  { skip: !process.env.PJEVO_MODEL_TEST, timeout: 180000 },
  async (t) => {
    const { createServer } = await import("node:http")
    const { once } = await import("node:events")
    const { spawn } = await import("node:child_process")
    const { mkdtemp, readdir, writeFile, rm } = await import("node:fs/promises")
    const { tmpdir } = await import("node:os")
    const { join } = await import("node:path")
    const mf = await preview(t, undefined, undefined, env)
    const server = createServer(async (req, res) => {
      try {
        assert.ok(req.url.startsWith("/processor/v2/"))
        const parts = []
        for await (const part of req) parts.push(part)
        const headers = new Headers(req.headers)
        headers.delete("host")
        const response = await mf.dispatchFetch(origin + req.url, {
          headers,
          method: req.method,
          body: parts.length ? Buffer.concat(parts) : undefined,
        })
        res.writeHead(response.status, {
          "content-type": response.headers.get("content-type") || "application/octet-stream",
        })
        res.end(Buffer.from(await response.arrayBuffer()))
      } catch {
        res.writeHead(500)
        res.end()
      }
    })
    server.listen(0, "127.0.0.1")
    await once(server, "listening")
    const dir = await mkdtemp(join(tmpdir(), "pjevo-test-"))
    t.after(async () => {
      server.close()
      await rm(dir, { recursive: true, force: true })
    })
    const tokenFile = join(dir, "test.token")
    await writeFile(tokenFile, key, { mode: 0o600 })
    const a = await browser(mf)
    await register(a)
    const reviewer = await browser(mf)
    await register(reviewer)
    await mf.reconfigure({ PJEVO_REVIEWER_ID: reviewer.guest.id })
    const wave = Buffer.alloc(32044)
    wave.write("RIFF")
    wave.writeUInt32LE(32036, 4)
    wave.write("WAVEfmt ", 8)
    wave.writeUInt32LE(16, 16)
    wave.writeUInt16LE(1, 20)
    wave.writeUInt16LE(1, 22)
    wave.writeUInt32LE(8000, 24)
    wave.writeUInt32LE(16000, 28)
    wave.writeUInt16LE(2, 32)
    wave.writeUInt16LE(16, 34)
    wave.write("data", 36)
    wave.writeUInt32LE(32000, 40)
    for (let i = 0; i < 16000; i++) wave.writeInt16LE(Math.round(4000 * Math.sin(i * 0.3)), 44 + i * 2)
    const { token } = await a.send("import", {})
    await put(mf, "/api/import/" + token + "/file/0", a.headers, wave)
    const s = await a.send("import/" + token + "/finish", {
      title: "Tone",
      size: wave.length,
      lyrics: "[00:00.10]Sample",
    })
    const startMac = () => spawn(process.env.PJEVO_MODEL_TEST, ["-B", "-m", "workers.native"], {
      cwd: "../..",
      stdio: ["ignore", "pipe", "pipe"],
      env: {
        ...process.env,
        PJEVO_DATA: dir,
        TMPDIR: dir,
        PJEVO_WORKER_URL: "http://127.0.0.1:" + server.address().port,
        PJEVO_WORKER_TOKEN_FILE: tokenFile,
        PJEVO_WORKER_ID: "mac",
        PJEVO_OFFLINE: "1",
        PJEVO_ASTRA: "off",
        PJEVO_TRANSCRIBE: "1",
        PJEVO_ACCELERATOR: "cpu",
        PJEVO_SINGER_DEVICE: "cpu",
      },
    })
    let python = startMac(), log = ""
    python.stdout.on("data", (b) => (log += b))
    python.stderr.on("data", (b) => (log += b))
    t.after(async () => {
      if (python.exitCode == null && python.signalCode == null) {
        python.kill()
        await once(python, "exit")
      }
    })
    for (let i = 0; i < 300; i++) {
      const details = await a.send("songs/" + s.id)
      if (details.status === "ready" && details.opus && !Object.keys(details.audio).length) {
        const status = await json(mf.dispatchFetch(origin + "/processor/v2/compact/status", { headers: worker }))
        assert.equal(status.remaining, 0)
        assert.equal(status.originals, 1)
        assert.equal(status.leads, 1)
        assert.equal(details.lyrics[0].text, "Sample")
        assert.equal(details.alignmentModel, "Whisper large-v3 turbo")
        assert.equal(status.compact, 0)
        assert.equal(status.recordings, 0)
        assert.equal(status.opusOnly, 1)
        assert.equal(details.hasStems, true)
        assert.equal(details.recording, undefined)
        // A fresh model process must be able to regenerate both tiers from
        // the retained source after the service drops all four FLAC inputs.
        const version = details.opus.urls.low.split("/").at(-1).slice(0, 32)
        const rebuild = async command => {
          const recovery = spawn(process.env.PJEVO_MODEL_TEST, ["-B", "-m", "workers.backfill", command, version], {
            cwd: "../..", stdio: ["ignore", "pipe", "pipe"],
            env: {
              ...process.env, TMPDIR: dir, PJEVO_DATA: dir, PJEVO_OFFLINE: "1",
              PJEVO_WORKER_URL: "http://127.0.0.1:" + server.address().port,
              PJEVO_WORKER_TOKEN_FILE: tokenFile, PJEVO_WORKER_ID: "mac", PJEVO_ACCELERATOR: "cpu",
            },
          })
          recovery.stdout.on("data", (b) => (log += b))
          recovery.stderr.on("data", (b) => (log += b))
          assert.equal((await once(recovery, "exit"))[0], 0, log.slice(-1600))
        }
        await rebuild("--rebuild")
        const restored = await a.send("songs/" + s.id)
        assert.notDeepEqual(restored.opus.urls, details.opus.urls)
        assert.deepEqual(restored.opus.low, details.opus.low)
        assert.deepEqual(restored.opus.high, details.opus.high)
        const play = { song: s.id, id: "f".repeat(32), action: "start", elapsed: 0 }
        await a.send("playback", play)
        assert.equal(details.opus.frames, 96000)
        for (const pack of [details.opus, restored.opus]) for (const tier of ["low", "high"]) {
          const { offset, sizes } = pack[tier].karaoke
          assert.equal(sizes.length, 2)
          const res = await mf.dispatchFetch(origin + pack.urls[tier], {
            headers: { ...a.headers, "X-Pjevo-Play": play.id, Range: "bytes=" + offset + "-" + (offset + sizes[0] - 1) },
          })
          assert.equal(res.status, 206)
          const audio = Buffer.from(await res.arrayBuffer())
          assert.equal(audio.toString("ascii", 28, 36), "OpusHead")
          assert.equal(audio.length, sizes[0])
        }
        // A fresh agent sees an outstanding repair and no reviewer asset.
        // Its independent recording consumer must still publish the original.
        python.kill()
        await once(python, "exit")
        await a.send("songs/" + s.id + "/feedback", { rating: "bad", reasons: ["early"] })
        const issue = (await reviewer.send("account")).inbox[0]
        assert.equal(issue.recordingStatus, "queued")
        const repair = await claim(mf, { compact: 3, cpuRecovery: 1 })
        assert.ok(repair.repair)
        python = startMac()
        python.stdout.on("data", (b) => (log += b))
        python.stderr.on("data", (b) => (log += b))
        const comparison = () => reviewer.send("account/review/" + issue.id)
        let fresh = await comparison()
        for (let n = 0; n < 100 && fresh.recordingStatus !== "ready"; n++) {
          await delay(150)
          fresh = await comparison()
        }
        assert.equal(fresh.recordingStatus, "ready", log.slice(-1600))
        assert.equal(fresh.original.recording.frames, restored.opus.frames)
        await rebuild("--rebuild-recording")
        const result = await comparison()
        assert.equal(result.recordingStatus, "ready")
        const recording = result.original.recording
        assert.notEqual(recording.urls.high, fresh.original.recording.urls.high)
        assert.deepEqual(recording.high, fresh.original.recording.high)
        assert.equal(recording.frames, restored.opus.frames)
        const clip = await mf.dispatchFetch(origin + recording.urls.high, {
          headers: { ...reviewer.headers, "X-Pjevo-Review": issue.id,
            Range: "bytes=0-" + (recording.high.original.sizes[0] - 1) },
        })
        assert.equal(clip.status, 206)
        assert.match(clip.headers.get("Cache-Control"), /no-store/)
        assert.equal(Buffer.from(await clip.arrayBuffer()).toString("ascii", 28, 36), "OpusHead")
        assert.deepEqual((await a.send("songs/" + s.id)).opus, restored.opus)
        await reviewer.send("account/review", { id: issue.id, approve: false })
        // The finish response can still be in flight when the packs become visible.
        const jobs = async () => (await readdir(dir)).filter(name => name.startsWith("pjevo-model-"))
        for (let n = 0; n < 40 && (await jobs()).length; n++) await delay(50)
        assert.deepEqual(await jobs(), [])
        return
      }
      if (details.status === "failed" || python.exitCode != null) assert.fail(log.slice(-1600))
      await delay(500)
    }
    assert.fail(log.slice(-1600))
  },
)

test("Hibernating notifications, independent queues and competing processors", async (t) => {
  const mf = await preview(t, undefined, undefined, {
    PROCESSORS: JSON.stringify({ mac: key, other: "b".repeat(64) }),
  })
  const a = await browser(mf),
    b = await browser(mf)
  await register(a)
  await register(b)
  const response = await mf.dispatchFetch(origin + "/processor/v2/events", {
    headers: { ...worker, Upgrade: "websocket" },
  })
  assert.equal(response.status, 101)
  const ws = response.webSocket
  ws.accept()
  t.after(() => ws.close())
  const message = new Promise((resolve) =>
    ws.addEventListener("message", (e) => resolve(e.data), { once: true }),
  )
  async function add(client, title) {
    const { token } = await client.send("import", {})
    const data = Buffer.from(title)
    await put(mf, "/api/import/" + token + "/file/0", client.headers, data)
    return (await client.send("import/" + token + "/finish", { size: data.length, title })).id
  }
  const first = await add(a, "old"),
    second = await add(a, "newest"),
    third = await add(b, "second user")
  const enqueue = (who, queue) =>
    who.send("queue/events", {
      queue,
      action: "sync",
      sessionId: randomBytes(16).toString("hex"),
      eventId: randomBytes(16).toString("hex"),
    })
  await enqueue(a, [second, first])
  await enqueue(b, [third])
  assert.equal(await Promise.race([message, delay(2500).then(() => null)]), "work")
  await delay(150)
  assert.equal((await claim(mf)).inputs.source, 6)
  const other = await json(processor(mf, "claim", {}, { Authorization: "Bearer other." + "b".repeat(64) }))
  assert.equal(other.inputs.source, 11)
  const active = await a.send("songs")
  assert.equal(active.length, 2)
  assert.deepEqual(active.map((s) => s.processingPosition).sort(), [1, 2])
  assert.deepEqual((await b.send("songs")).map((s) => [s.id, s.processingPosition]), [[third, 1]])
  assert.equal(active.find((s) => s.id === first).stage, "Queued")
  assert.match(active.find((s) => s.id === second).stage, /Reading/)
  await json(processor(mf, other.id + "/" + other.attempt + "/progress"), 409)
  await a.send("songs/" + first + "/prioritize", {}, 403)
})

test("Rate limit during lyric lookup retries the sheet with the saved source and same hold", async (t) => {
  let audio = 0,
    lyrics = 0
  const mf = await preview(
    t,
    undefined,
    undefined,
    { ...env, PJEVO_PROVIDER_API: "https://studio.example.com", PJEVO_PROVIDER_TOKEN: "x".repeat(44) },
    (req) => {
      if (req.url.endsWith("/audio")) {
        audio++
        return new Response('{"externalId":"song","meta":{"vcodec":"none","ext":"wav"},"size":4}\n1234')
      }
      if (req.url.endsWith("/lyrics")) {
        if (!lyrics++) return new Response(null, { status: 429, headers: { "Retry-After": "2" } })
        return Response.json({ lyrics: [{ start: 0, end: 1, text: "Retried" }], credit: "Catalog" })
      }
      return new Response(null, { status: 404 })
    },
  )
  const b = await browser(mf)
  await register(b)
  const track = await b.send("requests", { externalId: "song", title: "Retry", duration: 17, acquire: true })
  await delay(200)
  const s = await b.send("songs/" + track.id)
  assert.ok(s.retry?.retryAt > Date.now())
  assert.equal(s.hasSource, true)
  const job = await claim(mf)
  assert.equal(job.sheet.lyrics[0].text, "Retried")
  assert.equal(audio, 1)
  assert.equal(lyrics, 2)
  assert.equal((await b.send("account/balance")).reserved, 10)
})

test("Large uploads stream past chunk boundaries and deduplicate on the same bytes", async (t) => {
  const mf = await preview(t, undefined, undefined, env)
  const a = await browser(mf)
  await register(a)
  const block = 8 * 1024 * 1024,
    head = Buffer.alloc(block, 65),
    tail = Buffer.from("BCD")
  async function add() {
    const { token } = await a.send("import", {})
    const base = "/api/import/" + token + "/file/"
    await put(mf, base + "0", a.headers, head)
    await put(mf, base + "1", a.headers, tail)
    return a.send("import/" + token + "/finish", { title: "Large", size: block + tail.length })
  }
  const first = await add(),
    again = await add()
  assert.equal(first.id, again.id)
  assert.equal((await a.send("account/balance")).reserved, 10)
  const job = await claim(mf)
  const url = origin + "/processor/v2/" + job.id + "/" + job.attempt + "/input/source"
  const range = (Range) => mf.dispatchFetch(url, { headers: { ...worker, Range } })
  const middle = await range("bytes=" + (block - 1) + "-" + (block + 1))
  assert.equal(middle.status, 206)
  assert.equal(await middle.text(), "ABC")
  assert.equal(await (await range("bytes=-2")).text(), "CD")
  for (const field of ["bytes=-", "bytes=-0", "bytes=4-1", "bytes=99999999-"])
    assert.equal((await range(field)).status, 416)
})

test("Processor acquisition requires a matching lease and saves the source exactly once", async (t) => {
  const calls = []
  const mf = await preview(
    t,
    undefined,
    undefined,
    {
      ...env,
      PJEVO_PROVIDER_SERVICES: JSON.stringify({ studio: { worker: "audio-source" } }),
      PJEVO_PROVIDER_TOKENS_JSON: JSON.stringify({ studio: "x".repeat(44) }),
    },
    undefined,
    {
      CATALOG_0: async (req) => {
        const op = new URL(req.url).pathname.split("/").pop()
        calls.push(op)
        if (op === "manifest")
          return Response.json({
            id: "studio",
            name: "Studio",
            protocolVersion: 1,
            transport: "private-post",
            capabilities: ["audio", "lyrics"],
            audioDelivery: "processor",
          })
        assert.equal(op, "lyrics")
        return Response.json({ lyrics: [{ start: 0, end: 1, text: "Line" }], credit: "Example" })
      },
    },
  )
  const a = await browser(mf)
  await register(a)
  const add = (id) =>
    a.send("requests", {
      externalId: "studio~" + id,
      title: "Test",
      duration: 20,
      acquire: true,
      acquireCommand: "ignored",
      catalogSource: "video",
    })
  const supported = { acquisitionProviders: ["studio"] }
  const base = (job) => job.id + "/" + job.attempt + "/"
  const canceled = await add("one")
  const other = await browser(mf)
  await register(other)
  const saved = await other.send("requests", { externalId: "studio~saved" })
  await add("saved")
  assert.equal((await other.send("account/balance")).reserved, 0)
  for (let i = 0; i < 2; i++)
    await other.send("songs/" + saved.id + "/retry", { acquire: true })
  assert.equal((await other.send("account/balance")).reserved, 10)
  await a.send("songs/" + saved.id + "/cancel", {})
  assert.equal((await other.send("account/balance")).reserved, 10)
  await other.send("songs/" + saved.id + "/cancel", {})
  assert.equal((await other.send("account/balance")).available, 100)
  await a.send("songs/" + canceled.id + "/cancel", {})
  const first = await add("one")
  assert.notEqual(first.id, canceled.id)
  await delay(250)
  assert.equal((await json(processor(mf, "claim"))).idle, true)
  assert.equal((await json(processor(mf, "claim", { acquisitionProviders: ["other"] }))).idle, true)
  await json(processor(mf, "claim", { acquisitionProviders: ["../studio"] }), 400)
  assert.equal((await a.send("songs"))[0].canCancel, true)
  const job = await claim(mf, supported)
  const [started] = await a.send("songs")
  assert.equal(started.progress, 0)
  assert.equal(started.canCancel, false)
  await a.send("songs/" + first.id + "/cancel", {}, 409)
  assert.deepEqual(job.acquire, { provider: "studio", externalId: "one", surface: "video" })
  assert.deepEqual(job.inputs, {})
  assert.equal(job.sheet.lyrics[0].text, "Line")
  const lease = base(job)
  await json(processor(mf, lease + "acquired", { size: 4 }), 422)
  await json(processor(mf, lease + "finish", {}), 409)
  await put(mf, "/processor/v2/" + lease + "output/lead/0", worker, Buffer.from("data"), 400)
  await json(processor(mf, lease + "acquisition-error", { error: "rate_limited", retryAfter: 2 }))
  await a.send("songs/" + first.id + "/cancel", {}, 409)
  assert.equal((await json(processor(mf, "claim", supported))).idle, true)
  const next = base(await claim(mf, supported))
  assert.notEqual(next, lease)
  await put(mf, "/processor/v2/" + lease + "output/source/0", worker, Buffer.from("data"), 409)
  await put(mf, "/processor/v2/" + next + "output/source/0", worker, Buffer.from("data"))
  await json(processor(mf, next + "acquired", { size: 3 }), 422)
  await json(processor(mf, next + "acquired", { size: 4 }))
  await json(processor(mf, next + "acquired", { size: 4 }), 409)
  await json(processor(mf, next + "fail"))
  const replay = await claim(mf)
  assert.equal(replay.acquire, undefined)
  assert.deepEqual(replay.inputs, { source: 4 })
  const files = await putOutputs(mf, base(replay))
  await json(processor(mf, base(replay) + "finish", { files, duration: 20 }))
  assert.equal((await a.send("songs/" + first.id)).status, "ready")
  await a.send("songs/" + first.id + "/cancel", {}, 409)
  const unapproved = await add("two")
  const denied = await claim(mf, supported)
  const joiner = await browser(mf)
  await register(joiner)
  for (const client of [other, joiner])
    assert.equal((await client.send("requests", { externalId: "studio~two" })).id, unapproved.id)
  // The original requester already paid for the completed song above.
  const requesters = [[a, 90], [other, 100], [joiner, 100]]
  for (const [client, total] of requesters) {
    const balance = await client.send("account/balance")
    assert.equal(balance.available, total - 10)
    assert.equal(balance.reserved, 10)
  }
  const fail = () => processor(mf, base(denied) + "acquisition-error", { error: "denied" })
  await json(fail())
  await json(fail(), 409)
  const failed = await a.send("songs/" + unapproved.id)
  assert.equal((await opusStatus(mf, failed.completedAt)).recent.jobs.failedImports, 1)
  assert.equal((await opusStatus(mf, failed.completedAt + 1)).recent.jobs.failedImports, 0)
  for (const [client, total] of requesters) {
    assert.equal((await client.send("songs/" + unapproved.id)).status, "failed")
    const balance = await client.send("account/balance")
    assert.equal(balance.reserved, 0)
    assert.equal(balance.available, total)
  }
  const visitor = await browser(mf)
  assert.deepEqual((await visitor.send("songs")).map((s) => s.id), [first.id])
  await visitor.send("songs/" + unapproved.id, undefined, 404)
  await joiner.send("songs/" + unapproved.id + "/retry", { acquire: true })
  for (const [client] of requesters)
    assert.equal((await client.send("account/balance")).reserved, client === joiner ? 10 : 0)
  assert.ok(!calls.includes("audio"))
})

// Exercise both queues against the bundled Worker. The processor's generated
// waveform test above checks the same protocol with actual encoded sections.
async function reviewFixture(t, compact = true) {
  const mf = await preview(t, undefined, undefined, { ...env, TEST_CLOCK: "1" })
  const a = await browser(mf), reviewer = await browser(mf)
  await register(a)
  await register(reviewer)
  await mf.reconfigure({ PJEVO_REVIEWER_ID: reviewer.guest.id })
  const title = "Review"
  const song = await completeTrack(mf, a, title, { instrumental: false })
  const path = "songs/" + song.id
  const post = (url, body, code) => json(processor(mf, url, body), code)
  const api = origin + "/processor/v2/recording/"
  const status = (headers = worker) => json(mf.dispatchFetch(api + "status", { headers }))
  const alarm = seconds => status({ ...worker, "X-Test-Time": String(Date.now() + seconds * 1000), "X-Test-Alarm": "1" })
  const packs = await claim(mf, capable)
  const base = opusBase(packs)
  await post(base + "finish", await putPacks(mf, base))
  const version = (await a.send(path)).opus.urls.high.split("/").at(-1).slice(0, 32)
  const flac = Buffer.alloc(42)
  flac.write("fLaC")
  flac.writeUInt32BE((44100 << 12) + (1 << 9), 18)
  flac.writeUInt32BE(882000, 22)
  const digest = b => [sha(b).toString("hex")]
  const lossless = digest(flac)
  const source = digest(title)
  const compactSong = async () => {
    const job = await post("compact/claim", { compact: 3 })
    assert.equal(job.compact, 3)
    const prefix = "compact/" + opusBase(job)
    const files = Object.fromEntries(job.slots.map(k => [k, lossless]))
    await post(prefix + "prove", { source, files })
    await post(prefix + "finish", { source: digest("wrong") }, 422)
    await post(prefix + "finish", { source })
    assert.deepEqual((await a.send(path)).audio, {})
  }
  if (compact) await compactSong()
  const report = (...reasons) => a.send(path + "/feedback", { rating: "bad", reasons })
  const inbox = async () => (await reviewer.send("account")).inbox
  const review = issue => reviewer.send("account/review/" + issue.id)
  const decide = (issue, approve = false) => reviewer.send("account/review", { id: issue.id, approve })
  const reserve = () => post("recording/claim", { recording: 1 })
  const upload = async j => {
    const prefix = "recording/" + opusBase(j)
    const ogg = Buffer.alloc(6 * 128)
    ogg.write("OggS")
    ogg.write("OpusHead\x01\x02", 28)
    await put(mf, "/processor/v2/" + prefix + "output/recording/0", worker, ogg)
    const readback = await mf.dispatchFetch(api + opusBase(j) + "verify/recording", { headers: worker })
    assert.deepEqual(Buffer.from(await readback.arrayBuffer()), ogg)
    const body = { lossless, frames: 960000, recording: { offset: 0, sizes: Array(6).fill(128) },
      size: ogg.length, readback: digest(ogg) }
    return (extra = {}, code) => post(prefix + "finish", { ...body, ...extra }, code)
  }
  const input = (j, name) => mf.dispatchFetch(api + opusBase(j) + "input/" + name, { headers: worker })
  const listen = (url, issue) => mf.dispatchFetch(origin + url, {
    headers: { ...reviewer.headers, "X-Pjevo-Review": issue.id, Range: "bytes=0-3" },
  })
  return { mf, a, reviewer, title, path, version, status, post, report, reserve, inbox, review, decide,
    upload, input, listen, alarm, source, lossless, compactSong }
}

test("A report prepares one verified recording independently of the repair and normal playback", async t => {
  const { mf, a, title, path, version, status, post, report, reserve, inbox, review, decide,
    upload, input, listen, source, lossless } = await reviewFixture(t)
  const before = await a.send(path)
  assert.equal((await status()).recordings, 0)
  assert.deepEqual(await reserve(), { idle: true })
  await post("recording/rebuild", { recording: 1, version }, 409)
  assert.equal((await processor(mf, "recording/retire", { recording: 1, retire: "unused" }, a.headers)).status, 401)
  await report("early", "wrong_words")
  const [first, second] = await inbox()
  assert.equal(first.recordingStatus, "queued")
  assert.equal((await review(first)).original.recording, undefined)
  const repair = await claim(mf, { compact: 3, cpuRecovery: 1 })
  assert.ok(repair.repair)
  const recording = await reserve()
  assert.equal(recording.recording, 1)
  assert.deepEqual(recording.inputs, { source: title.length })
  assert.deepEqual(recording.recovery, { v: 1, source, files: { original: lossless } })
  assert.equal(await (await input(recording, "source")).text(), title)
  assert.equal((await review(first)).recordingStatus, "processing")
  assert.deepEqual(await reserve(), { idle: true })
  const finish = await upload(recording)
  await finish({ lossless: source }, 422)
  await finish({ readback: source }, 422)
  assert.equal((await status()).recordings, 0)
  await finish()
  assert.equal((await review(second)).recordingStatus, "ready")
  const url = (await review(first)).original.recording.urls.high
  assert.equal((await review(second)).original.recording.urls.high, url)
  assert.equal((await status()).recordings, 1)
  assert.equal((await post("recording/retire", { recording: 1, retire: "unused" })).songs, 0)
  assert.deepEqual((await a.send(path)).opus, before.opus)
  assert.equal((await a.send(path)).recording, undefined)
  await post(opusBase(repair) + "finish", { files: {} })
  await decide(first, true)
  assert.equal((await listen(url, first)).status, 403)
  const response = await listen(url, second)
  assert.equal(response.status, 206)
  assert.match(response.headers.get("Cache-Control"), /no-store/)
  assert.equal(await response.text(), "OggS")
  assert.equal((await status()).retiring, 0)
  await decide(second)
  assert.equal((await listen(url, second)).status, 403)
  assert.equal((await status()).retiring, 1)
})

test("Reopening during grace cancels deletion, then a later report re-creates the recording", async t => {
  const { mf, a, title, path, report, inbox, reserve, review, decide, upload, alarm, status, input, post } = await reviewFixture(t)
  const bucket = await mf.getR2Bucket("LIBRARY")
  const objects = async () => (await bucket.list()).objects.map(o => o.key)
  const start = await objects()
  await report("late")
  await (await upload(await reserve()))()
  const [key] = (await objects()).filter(k => !start.includes(k))
  assert.ok(key)
  const [first] = await inbox()
  const url = (await review(first)).original.recording.urls.high
  const repair = await claim(mf, { compact: 3 })
  await post(opusBase(repair) + "finish", { files: {} })
  await decide(first)
  await alarm(3500)
  assert.ok(await bucket.head(key))
  await report("drift")
  const [next] = await inbox()
  assert.equal((await review(next)).original.recording.urls.high, url)
  assert.equal((await status()).retiring, 0)
  await alarm(3700)
  assert.ok(await bucket.head(key))
  await decide(next)
  await alarm(7400)
  assert.equal((await alarm(7410)).recordings, 0)
  assert.equal(await bucket.head(key), null)
  assert.ok((await a.send(path)).opus)
  await report("backing")
  const fresh = await reserve()
  assert.equal(await (await input(fresh, "source")).text(), title)
  await (await upload(fresh))()
  assert.notEqual((await review((await inbox())[0])).original.recording.urls.high, url)
})

test("A decision during upload cannot publish a stale recording, even after another submission", async t => {
  const { report, inbox, reserve, upload, decide, status, post } = await reviewFixture(t)
  await report("late")
  const old = await reserve()
  const stale = await upload(old)
  await decide((await inbox())[0])
  await report("backing")
  const current = await reserve()
  assert.notEqual(current.attempt, old.attempt)
  await stale({}, 409)
  assert.equal((await status()).recordings, 0)
  await post("recording/" + opusBase(current) + "fail")
  assert.equal((await status()).queued, 1)
  for (let n = 0; n < 2; n++) await post("recording/" + opusBase(await reserve()) + "fail")
  assert.equal((await status()).failed, 1)
  assert.deepEqual(await reserve(), { idle: true })
  assert.equal((await post("recording/seed", { recording: 1 })).added, 1)
  await (await upload(await reserve()))()
  assert.equal((await status()).ready, 1)
})

test("A reviewer lease keeps its original across concurrent lossless compaction", async t => {
  const { report, inbox, reserve, upload, review, input, lossless, compactSong } = await reviewFixture(t, false)
  await report("artifacts")
  const job = await reserve()
  assert.deepEqual(job.inputs, { original: 42 })
  assert.deepEqual(job.originalDigests, lossless)
  await compactSong()
  assert.equal((await input(job, "original")).status, 200)
  await (await upload(job))()
  assert.equal((await review((await inbox())[0])).recordingStatus, "ready")
})

test("Only exact rebuilds retire FLACs, both fallback and Opus stay grant-bound, protected repairs survive", async (t) => {
  const mf = await preview(t, undefined, undefined, { ...env, TEST_CLOCK: "1" })
  const a = await browser(mf)
  await register(a)
  const title = "Rebuild"
  const track = await completeTrack(mf, a, title, { instrumental: false })
  const path = "songs/" + track.id
  const post = (url, body, status) => json(processor(mf, url, body), status)
  const status = () => json(mf.dispatchFetch(origin + "/processor/v2/compact/status", { headers: worker }))
  const ready = async () => {
    const base = opusBase(await claim(mf, capable))
    await post(base + "finish", await putPacks(mf, base))
  }
  const options = { compact: 1 }
  assert.equal((await post("compact/claim", options)).idle, true)
  assert.equal((await processor(mf, "compact/seed", options, a.headers)).status, 401)
  await ready()
  const details = await a.send(path)
  assert.equal((await post("compact/seed", options)).added, 0)
  assert.equal((await status()).remaining, 1)
  const digest = b => [sha(b).toString("hex")]
  const flac = Buffer.alloc(42)
  flac.write("fLaC")
  flac.writeUInt32BE((44100 << 12) + (1 << 9), 18)
  flac.writeUInt32BE(882000, 22)
  const source = digest(title)
  const all = { original: digest(flac), lead: digest(flac), backing: digest(flac), instrumental: digest(flac) }
  const pack = Buffer.alloc((Math.ceil(960000 / 1152) + 1) * 384)
  for (let i = 0; i < pack.length; i += 384) pack.set([255, 251, 148, 4], i)
  const compact = async (job, retained) => {
    const base = "compact/" + opusBase(job)
    const get = name => mf.dispatchFetch(origin + "/processor/v2/" + base + name, { headers: worker })
    assert.equal(await (await get("input/source")).text(), title)
    await post(base + "prove", { source: digest("wrong"), files: all }, 422)
    const rebuilt = job.protectedAudio ? all : { ...all, lead: digest("different") }
    const proof = await post(base + "prove", { source, files: rebuilt })
    assert.deepEqual(Object.keys(proof.keep).sort(), retained)
    assert.equal((await get("input/original")).status, 400)
    assert.equal((await get("input/lead")).status, 200)
    const files = {}, readback = {}
    for (const slot of job.slots) {
      await put(mf, "/processor/v2/" + base + "output/" + slot + "/0", worker, pack)
      const bytes = Buffer.from(await (await get("verify/" + slot)).arrayBuffer())
      assert.deepEqual(bytes, pack)
      files[slot] = bytes.length
      readback[slot] = digest(bytes)
    }
    const finish = { frames: 960000, files, source, readback }
    await post(base + "finish", { ...finish, frames: 456 }, 409)
    await post(base + "finish", { ...finish, readback: {} }, 422)
    assert.equal((await a.send(path)).audio.lead.endsWith(".flac"), true)
    const result = await post(base + "finish", finish)
    assert.deepEqual(result.retained.sort(), retained)
    await post(base + "finish", finish, 409)
    return result
  }
  const first = await post("compact/claim", options)
  assert.equal(first.protectedAudio, false)
  const result = await compact(first, ["lead"])
  assert.equal(result.retiringChunks, 3)
  const migrated = await a.send(path)
  assert.deepEqual(migrated.opus, details.opus)
  assert.equal((await status()).originals, 1)
  for (const field of ["compact", "recovery", "files", "protectedAudio"]) assert.ok(!(field in migrated))
  assert.ok(Object.values(migrated.audio).every(url => url.endsWith(".mp3")))
  const play = { song: track.id, id: "c".repeat(32), elapsed: 0 }
  const get = url => mf.dispatchFetch(origin + url, {
    headers: { ...a.headers, "X-Pjevo-Play": play.id, Range: "bytes=0-3" },
  })
  assert.equal((await get(migrated.audio.lead)).status, 403)
  await a.send("playback", { ...play, action: "start" })
  assert.equal(await (await get(track.audio.original)).text(), "fLaC")
  assert.equal(await (await get(details.opus.urls.high)).text(), "OggS")
  const fallback = await get(migrated.audio.original)
  assert.equal(fallback.status, 206)
  assert.equal(fallback.headers.get("content-type"), "audio/mpeg")
  assert.deepEqual(Buffer.from(await fallback.arrayBuffer()), pack.subarray(0, 4))
  await a.send(path + "/feedback", { rating: "bad", reasons: ["lead_bleed"], position: 3 })
  await delay(150)
  assert.equal((await post("claim", {})).idle, true)
  const repair = await claim(mf, options)
  assert.deepEqual(repair.inputs, { source: title.length, lead: flac.length })
  assert.deepEqual(repair.recovery, {
    v: 1, source, files: { original: all.original, backing: all.backing, instrumental: all.instrumental },
  })
  const base = opusBase(repair)
  const input = k => mf.dispatchFetch(origin + "/processor/v2/" + base + "input/" + k, { headers: worker })
  assert.equal(await (await input("source")).text(), title)
  assert.equal((await input("original")).status, 404)
  const replacement = await putOutputs(mf, base, ["lead", "backing", "instrumental"])
  await post(base + "finish", { files: replacement })
  await ready()
  const fixed = await claim(mf, options)
  assert.equal(fixed.protectedAudio, true)
  assert.equal(fixed.slots.includes("original"), false)
  assert.deepEqual((await compact(fixed, ["backing", "instrumental", "lead"])).recovered, [])
  assert.equal((await status()).compact, 2)
  // Neither a partial mismatch nor a corrected master can enter CPU replay.
  assert.deepEqual(await post("compact/claim", { compact: 1, cpu: true }), { idle: true })
  await mf.reconfigure({ PJEVO_REVIEWER_ID: a.guest.id })
  await a.send(path + "/feedback/revert", { jobId: repair.id })
  assert.deepEqual((await a.send(path)).audio, migrated.audio)
  await a.send(path, { lyrics: [{ start: 0, end: 1, text: "One" }] }, 200, "PATCH")
  const edited = await a.send(path)
  assert.equal(edited.hasStems, true)
  assert.equal(edited.opus.frames, 960000)
  assert.ok(edited.audio.lead.endsWith(".mp3"))
  assert.equal((await post("claim", { ...options, opus: 1 })).idle, true)
  // Two versions share MP3s after the lyric edit. The corrected mix also
  // shares the original recording. Prepare everything before retiring any.
  const v2 = { compact: 2 }
  const retire = { ...v2, retire: "mp3" }
  assert.equal((await post("compact/retire", retire)).versions, 0)
  assert.equal((await post("compact/seed", v2)).added, 3)
  assert.equal((await post("compact/claim", options)).idle, true)
  const ogg = Buffer.alloc(6 * 128)
  ogg.write("OggS")
  ogg.write("OpusHead\x01\x02", 28)
  for (let i = 0; i < 3; i++) {
    const job = await post("compact/claim", v2)
    assert.equal(job.compact, 2)
    assert.deepEqual(job.slots, [])
    assert.deepEqual(job.recovery, { v: 1, source, files: { original: all.original } })
    const prefix = "compact/" + opusBase(job)
    assert.deepEqual(await post(prefix + "prove", { source, files: {} }), { keep: {} })
    await put(mf, "/processor/v2/" + prefix + "output/recording/0", worker, ogg)
    const rendered = await mf.dispatchFetch(origin + "/processor/v2/" + prefix + "verify/recording", { headers: worker })
    assert.equal(rendered.headers.get("content-type"), "audio/ogg")
    assert.deepEqual(Buffer.from(await rendered.arrayBuffer()), ogg)
    const finish = { source, frames: 960000, recording: { offset: 0, sizes: Array(6).fill(128) },
      size: ogg.length, readback: digest(ogg) }
    await post(prefix + "finish", { ...finish, readback: digest("wrong") }, 422)
    await post(prefix + "finish", { ...finish, frames: 12 }, 409)
    assert.equal((await post(prefix + "finish", finish)).retiringChunks, 0)
  }
  const current = await a.send(path)
  assert.deepEqual(current.audio, {})
  assert.equal(current.hasStems, true)
  assert.deepEqual(current.opus, edited.opus)
  assert.equal(current.recording, undefined)
  assert.equal((await status()).recordings, 1)
  assert.equal((await status()).compact, 3)
  assert.equal((await status()).opusOnly, 3)
  const reviewer = await browser(mf)
  await register(reviewer)
  await mf.reconfigure({ PJEVO_REVIEWER_ID: reviewer.guest.id })
  const report = (await reviewer.send("account")).inbox[0].id
  const audit = await reviewer.send("account/review/" + report)
  for (const snapshot of [audit.original, audit.fixed]) {
    assert.deepEqual(snapshot.audio, {})
    assert.equal(snapshot.recording.frames, 960000)
    assert.equal(snapshot.opus.frames, 960000)
    for (const url of [snapshot.recording.urls.high, snapshot.opus.urls.low]) {
      const clip = await mf.dispatchFetch(origin + url, {
        headers: { ...reviewer.headers, "X-Pjevo-Review": report, Range: "bytes=0-3" },
      })
      assert.equal(clip.status, 206)
      assert.match(clip.headers.get("Cache-Control"), /no-store/)
      assert.equal(await clip.text(), "OggS")
    }
  }
  await a.send("playback", { ...play, action: "start" })
  assert.equal((await get(audit.original.recording.urls.high)).status, 403)
  assert.equal((await post("compact/retire", retire)).chunks, 7)
  assert.equal((await status()).compact, 0)
  assert.equal((await post("compact/retire", retire)).done, true)
  assert.equal((await get(edited.audio.lead)).status, 206)
  assert.equal(await (await get(edited.opus.urls.low)).text(), "OggS")
  const restore = { ...v2, version: edited.opus.urls.low.split("/").at(-1).slice(0, 32) }
  for (let i = 0; i < 2; i++) {
    const lease = await post("compact/rebuild", restore)
    assert.deepEqual(lease.slots, [])
    await post("compact/rebuild", restore, 409)
    await post("compact/" + opusBase(lease) + "fail", {})
  }
  assert.equal((await status()).remaining, 0)
  assert.deepEqual((await reviewer.send("account/review/" + report)).original.recording, audit.original.recording)
  await mf.reconfigure({ PJEVO_REVIEWER_ID: a.guest.id })
  await a.send(path, {}, 200, "DELETE")
  assert.equal((await status()).versions, 0)
  assert.equal((await status()).recordings, 0)
})

test("Legacy CPU recovery checks stored audio without modifying either playable rendition", async (t) => {
  const mf = await preview(t, undefined, undefined, env)
  const a = await browser(mf)
  await register(a)
  const post = (url, body, status) => json(processor(mf, url, body), status)
  const cpu = { compact: 1, cpu: true }
  const digest = b => [sha(b).toString("hex")]
  const flac = Buffer.alloc(42)
  flac.write("fLaC")
  flac.writeUInt32BE((44100 << 12) + (1 << 9), 18)
  flac.writeUInt32BE(882000, 22)
  const hash = digest(flac)
  const mp3 = Buffer.alloc((Math.ceil(960000 / 1152) + 1) * 384)
  mp3.set([255, 251, 148, 4])
  const stems = ["backing", "instrumental", "lead"]
  for (const match of [false, true]) {
    const title = "Legacy " + match
    const source = digest(title)
    const song = await completeTrack(mf, a, title, { instrumental: false })
    const path = "songs/" + song.id
    const pack = opusBase(await claim(mf, capable))
    await post(pack + "finish", await putPacks(mf, pack))
    const job = await claim(mf, { compact: 1 })
    const base = "compact/" + opusBase(job)
    await post(base + "prove", { source, files: { original: hash } })
    const files = {}, readback = {}
    for (const k of job.slots) {
      await put(mf, "/processor/v2/" + base + "output/" + k + "/0", worker, mp3)
      files[k] = mp3.length
      readback[k] = digest(mp3)
    }
    await post(base + "finish", { frames: 960000, files, source, readback })
    const before = await a.send(path)
    const trial = await post("compact/claim", cpu)
    assert.equal(trial.cpu, true)
    assert.deepEqual(trial.slots.sort(), stems)
    const prefix = "compact/" + opusBase(trial)
    const rebuilt = Object.fromEntries(stems.map(k => [k, match ? hash : digest("wrong")]))
    await post(prefix + "prove", { source, files: rebuilt }, 422)
    await post(prefix + "finish", { cpu: true, source: digest("wrong"), rebuilt }, 422)
    const done = await post(prefix + "finish", { cpu: true, source, rebuilt })
    assert.deepEqual(done.recovered.sort(), match ? stems : [])
    assert.equal(done.retiringChunks, match ? 3 : 0)
    assert.deepEqual((await a.send(path)).opus, before.opus)
    assert.deepEqual((await a.send(path)).audio, before.audio)
    assert.equal((await post("compact/claim", cpu)).idle, true)
    if (match) {
      await a.send(path + "/feedback", { rating: "bad", reasons: ["wrong_part"], position: 3 })
      await delay(200)
      assert.equal((await post("claim", { compact: 1 })).idle, true)
      const repair = await claim(mf, { compact: 1, cpuRecovery: 1 })
      assert.deepEqual(repair.inputs, { source: title.length })
      assert.deepEqual(repair.recovery, { v: 1, source, cpu: true, files: { original: hash, ...rebuilt } })
    }
  }
})
