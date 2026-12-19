import { readFileSync } from "node:fs"
import { setTimeout as pause } from "node:timers/promises"
import { services } from "./provider.ts"

const plugins = services(process.env.PJEVO_PROVIDER_SERVICES).filter((p) => p.enabled)
async function get(path, status = 200, headers = {}) {
  const res = await fetch("https://pjevo.com" + path, {
    headers, redirect: "error", signal: AbortSignal.timeout(10000),
  })
  check(res.status === status && !res.headers.has("WWW-Authenticate"))
  return res
}
function check(ok) {
  if (!ok) throw Error("Production check failed")
}

async function verify() {
  await get("/api/account", 401)
  await get("/processor/v2/events", 401)
  await get("/api/health", 403, { origin: "https://example.org" })
  const health = await (await get("/api/health")).json()
  check(health.ok && health.hosted && health.accounts && health.chunkedImports &&
        health.revision === process.env.GITHUB_SHA && health.modelWorkers.mode === "remote")
  check(health.provider.mode === (plugins.length ? "service" : "disabled"))
  check(plugins.every((p) => health.provider.plugins.some((m) => m.id === p.id)))
  const page = await get("/")
  check(page.headers.get("Content-Security-Policy")?.includes("frame-ancestors 'none'"))
  const html = await page.text()
  check(html === readFileSync("../../web/dist/index.html", "utf8"))
  const asset = html.match(/src="(\/assets\/[\w.-]+\.js)"/)?.[1]
  check(asset)
  const js = await get(asset)
  check(Buffer.from(await js.arrayBuffer()).equals(readFileSync("../../web/dist" + asset)))
}

for (let attempt = 0; ; ++attempt) {
  try {
    await verify()
    break
  } catch {
    if (attempt === 29) throw Error("Production failed to converge")
    await pause(10000)
  }
}
