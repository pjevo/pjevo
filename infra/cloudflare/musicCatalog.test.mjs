import assert from "node:assert/strict"
import test from "node:test"
import { match } from "./musicCatalog.ts"

const id = n => "00000000-0000-4000-8000-" + String(n).padStart(12, "0")
const group = { artist: { name: "Bend, Daleki", type: "Group", id: id(1) } }
const guest = { name: "Iva", artist: { name: "Ivana", type: "Person", id: id(2) } }
const credits = [{ ...group, joinphrase: " feat. " }, guest]
const song = { id: id(10), title: "Čaša", length: 203000, "artist-credit": credits }
const album = {
  id: id(20), title: "Koraci", date: "2011-07-14", status: "Official", "artist-credit": [group],
  "release-group": { id: id(30), "primary-type": "Album" },
}
const second = { ...album, id: id(21), title: "Drugo", "release-group": { id: id(31), "primary-type": "Album" } }
const release = {
  ...album, media: [
    { position: 2, tracks: [{ position: 1, recording: song }] },
    { position: 1, tracks: [
      { position: 2, recording: { id: id(11), title: "Opet" } },
      { position: 1, recording: { id: id(12), title: "Korak" } },
    ] },
  ],
}
const request = { title: "Casa", artist: "Bend, Daleki, Iva", duration: 202.75 }
const explicit = { recordingId: song.id, releaseId: album.id }
const hits = (...recordings) => ({ recordings, count: recordings.length })
const albumHits = hits({ ...song, releases: [album] })

function fixture(...values) {
  const calls = []
  const fetcher = async (path, params) => {
    calls.push([path, params])
    assert.ok(values.length, "Unexpected metadata request " + path)
    return values.shift()
  }
  return { calls, fetcher }
}

test("automatic release lookup joins credited names and orders physical disc positions", async () => {
  const band = { ...credits[0], artist: { ...group.artist, aliases: [{ name: "BD" }, { name: "BD" }, null] } }
  const row = { ...song, "artist-credit": [band, guest], releases: [album] }
  const { calls, fetcher } = fixture(hits(row), release)
  const { match: result } = await match(request, fetcher)
  assert.deepEqual(calls, [
    ["recording", { query: 'recording:"Casa" AND artist:"Bend, Daleki, Iva"', limit: "20" }],
    ["release/" + album.id, { inc: "recordings artist-credits release-groups" }],
  ])
  assert.equal(result.artist, "Bend, Daleki feat. Iva")
  assert.equal(result.albumArtist, "Bend, Daleki")
  assert.deepEqual(result.artists, [
    { ...group.artist, aliases: ["BD"] },
    { ...guest.artist, name: "Iva", aliases: ["Ivana"] },
  ])
  assert.equal(result.year, 2011)
  assert.equal(result.releaseGroupId, id(30))
  assert.deepEqual([result.disc, result.track], [2, 1])
  assert.deepEqual(result.tracks.map(t => t.title), ["Korak", "Opet", "Čaša"])
  assert.equal(result.tracks[2].recordingId, result.recordingId)
})

test("private labels, placeholders and incomplete automatic requests make no requests", async () => {
  const { fetcher } = fixture()
  for (const label of ["/Users/private.mp3", "a@example.org", "Voice memo 0001", "https://example.org",
    "C:\\private", "www.example.org", "1234567890abcdefabcdef"]) {
    assert.deepEqual(await match({ ...request, title: label }, fetcher), { match: null })
    assert.deepEqual(await match({ ...request, artist: label }, fetcher), { match: null })
  }
  for (const fields of [{ artist: "Unknown artist" }, { title: "Untitled" }, { duration: 0 }, { duration: null }]) {
    assert.deepEqual(await match({ ...request, ...fields }, fetcher), { match: null })
  }
  for (const invalid of [{ search: 1 }, { duration: -1 }, { recordingId: "../artist" }, { releaseId: album.id }]) {
    await assert.rejects(match(invalid, fetcher), TypeError)
  }
})

test("manual searches escape Lucene input and omit private hints and disambiguation from saved metadata", async () => {
  const row = { ...song, disambiguation: "studio " + "x".repeat(220), releases: [album] }
  const { calls, fetcher } = fixture(hits(row, row), hits(row), release)
  const options = await match({ title: 'A" OR "B', search: true, album: "local file" }, fetcher)
  assert.deepEqual(calls, [["recording", { query: 'recording:"A\\" OR \\"B"', limit: "20" }]])
  assert.equal(options.candidates.length, 1)
  assert.equal(options.candidates[0].disambiguation, row.disambiguation.slice(0, 160))
  const result = await match(request, fetcher)
  assert.ok(!("disambiguation" in result.match))
})

test("exact alternate albums outrank partial titles, grouping reissues and limiting the list", async () => {
  const partial = Array.from({ length: 17 }, (_, n) => ({ ...song, id: id(40 + n), title: "Čaša vode" }))
  const row = { ...song, releases: [album, { ...album, id: id(22) }, second] }
  const { fetcher } = fixture(hits(...partial, row))
  const { candidates } = await match({ ...request, search: true, album: second.title }, fetcher)
  assert.equal(candidates.length, 12)
  assert.deepEqual(candidates.slice(0, 2).map(c => c.album), ["Drugo", "Koraci"])
})

test("explicit recording and release lookups require matching MusicBrainz IDs and membership", async () => {
  const { calls, fetcher } = fixture(song, release, {}, { ...release, id: id(22) }, { ...release, media: release.media.slice(1) })
  const standalone = await match({ recordingId: song.id }, fetcher)
  assert.equal(standalone.match.recordingId, song.id)
  assert.equal(standalone.match.releaseId, undefined)
  assert.deepEqual(calls, [["recording/" + song.id, { inc: "artist-credits" }]])
  assert.equal((await match(explicit, fetcher)).match.track, 1)
  for (let i = 0; i < 3; i++) assert.equal((await match(explicit, fetcher)).match, null)
})

test("repeated recordings have no invented position and partial track lists stay hidden", async () => {
  const track = { recording: song, position: 1 }
  const repeated = { position: 1, tracks: [track, { ...track, position: 2 }] }
  const partial = { position: 1, "track-count": 3, tracks: [track] }
  const { fetcher } = fixture({ ...album, media: [repeated] }, { ...album, media: [partial] })
  assert.equal((await match(explicit, fetcher)).match.track, undefined)
  assert.equal((await match(explicit, fetcher)).match.tracks, undefined)
})

test("recording-only fallback retains the known album on ambiguity, absence and partial releases", async () => {
  const ambiguous = hits({ ...song, releases: [album, second] })
  for (const responses of [[ambiguous], [albumHits, {}], [albumHits, album], [albumHits, { ...album, media: [] }]]) {
    const { match: result } = await match(request, fixture(...responses).fetcher)
    assert.equal(result.recordingId, song.id)
    assert.equal(result.album, undefined)
    assert.equal(result.releaseId, undefined)
  }
  const { fetcher } = fixture(ambiguous, ambiguous, release)
  assert.equal((await match({ ...request, album: "Original" }, fetcher)).match.album, undefined)
  assert.equal((await match({ ...request, album: album.title }, fetcher)).match.album, album.title)
})

test("incomplete releases cannot hide contradictory IDs, timing, versions or upstream outages", async () => {
  const wrongCredit = { ...song, "artist-credit": [{ artist: { ...group.artist, id: id(3) } }, guest] }
  const invalid = [wrongCredit, { ...song, title: "Čaša (Live)" }, { id: song.id, length: 290000 }].map(recording => ({
    ...album, media: [{ position: 1, tracks: [{ position: 1, recording }] }],
  }))
  for (const row of [...invalid, { ...album, status: "Bootleg" }, { ...release, id: id(23) },
    { ...release, media: release.media.slice(1) }]) {
    assert.equal((await match(request, fixture(albumHits, row).fetcher)).match, null)
  }
  await assert.rejects(match(request, async path => {
    if (path === "recording") return albumHits
    throw new Error("unavailable")
  }), /unavailable/)
})

test("videos, live versions, wrong timings and partial credits stay unmatched", async () => {
  const live = { ...album, "release-group": { "primary-type": "Album", "secondary-types": ["Live"] } }
  for (const fields of [{ video: true }, { disambiguation: "Uživo, 2012" }, { length: 218000 }, { length: null },
    { releases: [live] }, { "artist-credit": [...credits, null] }, { "artist-credit": [group] },
    { "artist-credit": [{ artist: {} }, guest] }, { title: "Čaša (remix)" }]) {
    assert.deepEqual(await match(request, fixture(hits({ ...song, ...fields })).fetcher), { match: null })
  }
})

test("only unanimously identified performers survive ambiguous versions, with bounded aliases", async () => {
  const names = Array.from({ length: 12 }, (_, i) => ({ name: "Alias " + i }))
  const otherGuest = { ...guest, artist: { ...guest.artist, aliases: names } }
  const other = { ...song, id: id(11), "artist-credit": [credits[0], otherGuest] }
  const { match: result } = await match(request, fixture(hits(song, other)).fetcher)
  assert.deepEqual(Object.keys(result), ["artists"])
  assert.deepEqual(result.artists.map(a => a.id), [id(1), id(2)])
  assert.equal(result.artists[1].aliases.length, 8)
  const namesake = { ...guest, artist: { ...guest.artist, id: id(3) } }
  const label = { name: "Iva", artist: { id: id(2) } }
  for (const credit of [namesake, label, null]) {
    const row = { ...other, "artist-credit": [credits[0], credit] }
    assert.equal((await match(request, fixture(hits(song, other, row)).fetcher)).match, null)
  }
})

test("alternate local spellings enrich a single artist on both full and partial matches", async () => {
  const band = { ...group.artist, name: "Prljavo kazalište" }
  const row = { ...song, "artist-credit": [{ artist: band }] }
  const query = { ...request, artist: "Prljavo kazaliste" }
  for (const result of [hits(row), hits(row, { ...row, id: id(11) })]) {
    const { match: data } = await match(query, fixture(result).fetcher)
    assert.deepEqual(data.artists, [{ ...band, aliases: [query.artist] }])
  }
})

test("large automatic searches retry within the two-second window and never assume complete coverage", async () => {
  const truncated = { ...hits(song), count: 21 }
  const { calls, fetcher } = fixture(truncated, hits(song), truncated, truncated, truncated, hits(song, { ...song, id: id(11) }))
  assert.equal((await match(request, fetcher)).match.recordingId, song.id)
  assert.match(calls[1][1].query, / AND dur:\[200750 TO 204750\]$/)
  assert.equal((await match(request, fetcher)).match, null)
  assert.equal((await match(request, fetcher)).match, null)
})
