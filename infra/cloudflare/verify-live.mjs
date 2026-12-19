import { readFileSync } from "node:fs"
import { setTimeout as pause } from "node:timers/promises"
import { services } from "./provider.ts"

const { PREVIEW_PASSWORD } = JSON.parse(readFileSync(process.env.PJEVO_APP_SECRETS_FILE, "utf8"))
const authorization = "Basic " + btoa("pjevo:" + PREVIEW_PASSWORD)
const plugins = services(process.env.PJEVO_PROVIDER_SERVICES).filter((p) => p.enabled)
const get = (path, headers = {}) => fetch("https://pjevo.com" + path, {
  headers, redirect: "error", signal: AbortSignal.timeout(10000),
})
function check(ok) {
  if (!ok) throw Error("Production check failed")
}

async function verify() {
  const anonymous = await get("/")
  check(anonymous.status === 401 && anonymous.headers.get("WWW-Authenticate")?.startsWith("Basic "))
  check((await get("/api/health")).status === 401)
  check((await get("/processor/v2/events", { authorization })).status === 401)
  check((await get("/api/health", { authorization, origin: "https://example.org" })).status === 403)
  const health = await (await get("/api/health", { authorization })).json()
  check(health.ok && health.hosted && health.accounts && health.chunkedImports &&
        health.revision === process.env.GITHUB_SHA && health.modelWorkers.mode === "remote")
  check(health.provider.mode === (plugins.length ? "service" : "disabled"))
  check(plugins.every((p) => health.provider.plugins.some((m) => m.id === p.id)))
  const page = await get("/", { authorization })
  check(page.ok && page.headers.get("Content-Security-Policy")?.includes("frame-ancestors 'none'"))
  const html = await page.text()
  check(html === readFileSync("../../web/dist/index.html", "utf8"))
  const asset = html.match(/src="(\/assets\/[\w.-]+\.js)"/)?.[1]
  check(asset && (await get(asset)).status === 401)
  const js = await get(asset, { authorization })
  check(js.ok && Buffer.from(await js.arrayBuffer()).equals(readFileSync("../../web/dist" + asset)))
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
