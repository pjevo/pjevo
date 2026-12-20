import assert from "node:assert/strict"
import { setTimeout as delay } from "node:timers/promises"
import { Miniflare, convertV4MiniflareOptions } from "miniflare"

export const origin = "https://app.example.org"

export const processorKey = "a".repeat(64)
export const worker = { Authorization: "Bearer mac." + processorKey }
export const processorEnv = { PROCESSORS: JSON.stringify({ mac: processorKey }) }

export async function json(response, status = 200) {
  const res = await response,
    raw = await res.text()
  assert.equal(res.status, status, raw.slice(0, 250))
  return JSON.parse(raw)
}
export function processor(mf, path, body = {}, headers = worker) {
  return mf.dispatchFetch(origin + "/processor/v2/" + path, {
    method: "POST",
    headers: { ...headers, "Content-Type": "application/json" },
    body: JSON.stringify(body),
  })
}
export async function claim(mf, capabilities = {}, intervalMs = 50) {
  for (let n = 0; n < 80; n++) {
    const job = await json(processor(mf, "claim", capabilities))
    if (!job.idle) return job
    await delay(intervalMs)
  }
  assert.fail("No job became available")
}

export async function preview(t, provider, reviewer, service = {}, outboundService, serviceBindings) {
  const options = async () =>
    convertV4MiniflareOptions({
      cf: false,
      modules: [
        {
          type: "ESModule",
          path: "test.js",
          contents: `
          import app, { Library as Core, Provider } from "./edge.js"
          export { Provider }
          ${service.TEST_CLOCK ? `
          // Test-only clock for device idle and session expiry boundaries.
          export class Library extends Core {
            async fetch(req) {
              const time = req.headers.get("X-Test-Time")
              if (time) Date.now = () => Number(time)
              if (req.headers.get("X-Test-Alarm")) await super.alarm()
              return super.fetch(req)
            }
          }` : "export { Core as Library }"}
          export default {
            fetch(req, env, ctx) {
              if (new URL(req.url).hostname === 'provider.internal')
                return ctx.exports.Provider({props: {}}).fetch(req)
              return app.fetch(req, {...env, ASSETS: {
                fetch: (asset) => new Response("app", {headers: {"ETag": '"abc"',
                  "Content-Type": new URL(asset.url).pathname.endsWith(".js") ? "text/javascript" : "text/html"}}),
              }}, ctx)
            }
          }`,
        },
        {
          type: "ESModule",
          path: "edge.js",
          contents: await (
            await import("node:fs/promises")
          ).readFile(".cloudflare/output/v1/workers/default/bundle/index.js", "utf8"),
        },
      ],
      compatibilityDate: "2026-12-18",
      outboundService,
      serviceBindings,
      bindings: {
        PJEVO_PUBLIC_ORIGIN: origin,
        PROCESSORS: "{}",
        ...(provider === undefined ? {} : { PJEVO_PROVIDER_ORIGIN: provider }),
        ...(reviewer === undefined ? {} : { PJEVO_REVIEWER_ID: reviewer }),
        ...service,
      },
      durableObjects: { LIBRARY_DO: { className: "Library", useSQLite: true } },
      r2Buckets: ["LIBRARY"],
    })
  const mf = new Miniflare(await options())
  // Restart the same fixture with new bindings, keeping SQLite and R2.
  mf.reconfigure = async (overrides) => {
    service = { ...service, ...overrides }
    await mf.setOptions(await options())
  }
  t.after(() => mf.dispose())
  return mf
}
