import { preview, origin, processorEnv, json, processor, claim } from "./runtime.mjs"
import assert from "node:assert/strict"
const { chromium } = await import(process.env.PLAYWRIGHT || "playwright")
import { test } from "node:test"
test("Hosted UI accounts, shared imports, cancellation and failure refunds", async (t) => {
  const mf = await preview(t, undefined, undefined, processorEnv)
  const browser = await chromium.launch()
  t.after(() => browser.close())
  const page = await browser.newPage({ locale: "en-US", viewport: { width: 1440, height: 940 } })
  const cdp = await page.context().newCDPSession(page)
  await cdp.send("WebAuthn.enable")
  await cdp.send("WebAuthn.addVirtualAuthenticator", {
    options: {
      protocol: "ctap2",
      transport: "internal",
      hasResidentKey: true,
      hasUserVerification: true,
      isUserVerified: true,
      automaticPresenceSimulation: true,
    },
  })
  page.setDefaultTimeout(7500)
  const errors = []
  page.on("pageerror", (err) => {
    errors.push(err.message)
    console.log(err.message)
  })
  await page.route("**/*", async (route) => {
    const req = route.request()
    const url = new URL(req.url())
    if (url.origin !== origin) return route.abort()
    const path = url.pathname
    if (!path.startsWith("/api/") && !path.startsWith("/media/")) {
      const asset = path.startsWith("/assets/") || path.includes(".") ? path : "/index.html"
      return route.fulfill({ path: "../../web/dist" + asset })
    }
    const response = await mf.dispatchFetch(req.url(), {
      method: req.method(),
      headers: await req.allHeaders(),
      body: req.postDataBuffer() ?? undefined,
    })
    const data = Buffer.from(await response.arrayBuffer())
    if (!response.ok) console.log(req.method(), path, response.status, data.toString().slice(0, 200))
    await route.fulfill({ status: response.status, headers: Object.fromEntries(response.headers), body: data })
  })
  const button = (name) => page.getByRole("button", { name, exact: typeof name === "string" })
  const register = async () => {
    await button(/^Account and credits/).click()
    await button("Create account with passkey").click()
    await page.locator(".ac-codes code").first().waitFor()
    await button("I’ve saved my codes").click()
    await button(/Account and credits, 100/).waitFor()
  }
  await page.goto(origin + "/songs")
  await register()
  const importSong = async () => {
    await page.locator(".sidebar").getByRole("button", { name: "Import music" }).click()
    await page
      .locator('input[name="file"]')
      .setInputFiles({ name: "test.wav", mimeType: "audio/wav", buffer: Buffer.alloc(8388612, 32) })
    await page.locator('input[name="title"]').fill("Two blocks")
    const result = page.waitForResponse((r) => r.url().endsWith("/finish") && r.ok())
    await button(/^Create karaoke mix/).click()
    return (await result).json()
  }
  const song = await importSong()
  assert.equal(song.title, "Two blocks")
  await button(/Account and credits, 90/).waitFor()
  await page.goto(origin + "/requests")
  await page.getByText("Two blocks").first().waitFor()
  await page.getByRole("link", { name: "Active 1", exact: true }).waitFor()
  await page.getByRole("link", { name: "Requests 1", exact: true }).waitFor()
  assert.equal(await page.locator(".requestBy").count(), 0)
  const member = await page.evaluate(async () => (await fetch("/api/account")).json())
  await mf.reconfigure({ PJEVO_REVIEWER_ID: member.id })
  await page.reload()
  await page.getByText("Requested by " + member.name + " #" + member.id.slice(0, 8)).waitFor()
  await button("Request details").click()
  await page.locator("dialog").getByText("Requested by " + member.name + " #" + member.id).waitFor()
  await page.keyboard.press("Escape")
  await page.setViewportSize({ width: 390, height: 844 })
  await page.evaluate(() => localStorage.setItem("pjevo.language", "hr"))
  await page.reload()
  await page.getByText("Zahtjev · " + member.name + " #" + member.id.slice(0, 8)).waitFor()
  await button("Otkaži zahtjev · Two blocks").click()
  await page.getByText(/Ako je još netko zatražio pjesmu/).waitFor()
  await page.getByText(/Otkazivanjem posljednjeg zahtjeva/).waitFor()
  await button("Zadrži zahtjev").click()
  await page.getByRole("dialog").waitFor({ state: "hidden" })
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
  await page.evaluate(() => localStorage.removeItem("pjevo.language"))
  await page.setViewportSize({ width: 1440, height: 940 })
  await page.goto("about:blank")
  const memberCookies = await page.context().cookies()
  await page.context().clearCookies()
  await page.goto(origin + "/requests")
  await button(/Account and credits, 5/).waitFor()
  await page.getByRole("link", { name: "Requests", exact: true }).waitFor()
  await page.getByRole("link", { name: "Active 0", exact: true }).waitFor()
  await page.getByRole("link", { name: "Completed 0", exact: true }).waitFor()
  assert.equal(await page.getByText("Two blocks").count(), 0)
  await register()
  assert.equal((await importSong()).id, song.id)
  await page.getByRole("link", { name: "Active 1", exact: true }).waitFor()
  await button(/Account and credits, 90/).waitFor()
  const secondCookies = await page.context().cookies()
  const switchAccount = async (cookies) => {
    await page.goto("about:blank")
    await page.context().clearCookies()
    await page.context().addCookies(cookies)
    await page.goto(origin + "/requests")
  }
  await page.goto("about:blank")
  await mf.reconfigure({ PJEVO_REVIEWER_ID: "" })
  await page.context().clearCookies()
  await page.context().addCookies(memberCookies)
  await page.goto(origin + "/requests")
  await button(/Account and credits, 90/).waitFor()
  await button("Cancel request · Two blocks").click()
  await page.getByText(/it stays queued for them/).waitFor()
  await page.getByText(/credits reserved for your request will be released/).waitFor()
  await page.getByText(/deletes the saved audio/).waitFor()
  await button("Cancel request").click()
  await page.getByRole("link", { name: "Active 0", exact: true }).waitFor()
  await page.reload()
  await button(/Account and credits, 100/).waitFor()
  await page.getByRole("link", { name: "Active 0", exact: true }).waitFor()
  assert.equal(await page.getByText("Two blocks").count(), 0)
  // The second account kept the original job alive. Rejoining restores
  // the same row and reservation, and can still be canceled while queued.
  assert.equal((await importSong()).id, song.id)
  await page.getByRole("link", { name: "Active 1", exact: true }).waitFor()
  await button(/Account and credits, 90/).waitFor()
  await button("Cancel request · Two blocks").click()
  await button("Cancel request").click()
  await page.getByRole("link", { name: "Active 0", exact: true }).waitFor()
  await button(/Account and credits, 100/).waitFor()
  await switchAccount(secondCookies)
  await button(/Account and credits, 90/).waitFor()
  await page.getByRole("link", { name: "Active 1", exact: true }).waitFor()
  await button("Cancel request · Two blocks").click()
  await button("Cancel request").click()
  await page.getByRole("link", { name: "Active 0", exact: true }).waitFor()
  await button(/Account and credits, 100/).waitFor()

  // Both accounts reserve again for a new job. Only the final failure
  // releases their credits, even if a processor repeats the failure report.
  const shared = await importSong()
  await button(/Account and credits, 90/).waitFor()
  await switchAccount(memberCookies)
  await button(/Account and credits, 100/).waitFor()
  assert.equal((await importSong()).id, shared.id)
  await button(/Account and credits, 90/).waitFor()
  for (let i = 0; i < 3; i++) {
    const job = await claim(mf, {}, 200)
    await json(processor(mf, job.id + "/" + job.attempt + "/fail"))
    const balance = await page.evaluate(async () => (await fetch("/api/account/balance")).json())
    assert.equal(balance.reserved, 10)
  }
  const last = await claim(mf, {}, 200)
  // Start a fresh page so the 15-second balance poll cannot hide a stale badge.
  await page.reload()
  await page.getByRole("link", { name: "Active 1", exact: true }).waitFor()
  await button(/Account and credits, 90/).waitFor()
  const failure = last.id + "/" + last.attempt + "/fail"
  await json(processor(mf, failure))
  await json(processor(mf, failure), 409)
  await page.getByText("Processing failed", { exact: true }).waitFor()
  await button(/Account and credits, 100/).waitFor()
  await switchAccount(secondCookies)
  await page.getByText("Processing failed", { exact: true }).waitFor()
  await button(/Account and credits, 100/).waitFor()
  assert.deepEqual(errors, [])
})
