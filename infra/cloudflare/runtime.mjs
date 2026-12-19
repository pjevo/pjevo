import { Miniflare, convertV4MiniflareOptions } from "miniflare"

export const origin = "https://app.example.org"
export const credentials = "Basic " + btoa("pjevo:preview-password")

export async function preview(t, provider, reviewer, service = {}, outboundService, serviceBindings) {
  const options = async () =>
    convertV4MiniflareOptions({
      cf: false,
      modules: [
        {
          type: "ESModule",
          path: "test.js",
          contents: `
          import app, { Library, Provider } from "./edge.js"
          export { Library, Provider }
          export default {
            fetch(req, env, ctx) {
              if (new URL(req.url).hostname === 'provider.internal')
                return ctx.exports.Provider({props: {}}).fetch(req)
              return app.fetch(req, {...env, ASSETS: {
                fetch: () => new Response("app", {headers: {"ETag": '"abc"'}}),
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
        PREVIEW_PASSWORD: "preview-password",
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
