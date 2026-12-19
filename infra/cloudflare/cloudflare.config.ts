import { bindings, defineConfig, exports } from "cf/config"
import { env } from "node:process"
import { providerSettings, services } from "./provider.ts"
import * as entrypoint from "./index.ts" with { type: "cf-worker" }

const provider = providerSettings(env.PJEVO_PROVIDER_ORIGIN, env.PJEVO_PROVIDER_API, env.PJEVO_PUBLIC_ORIGIN)
const plugins = services(env.PJEVO_PROVIDER_SERVICES)
if (plugins.length && (provider.browser || provider.api))
  throw new Error("Choose either the private registry or a standalone catalog")
const enabled = plugins.filter(p => p.enabled)
const reviewer = env.PJEVO_REVIEWER_ID || undefined
if (reviewer !== undefined && !/^[0-9a-f]{32}$/.test(reviewer))
  throw new Error("PJEVO_REVIEWER_ID must be the 32-character ID from Account → Profile")
export default defineConfig({
  worker: {
    name: "pjevo",
    compatibilityDate: "2026-12-18",
    entrypoint,
    workersDev: false,
    previewUrls: false,
    assets: { runWorkerFirst: true, notFoundHandling: "single-page-application" },
    env: {
      PJEVO_REVISION: bindings.text(env.GITHUB_SHA ?? "local"),
      PJEVO_MIGRATION_WINDOW: env.PJEVO_MIGRATION_WINDOW ? bindings.text(env.PJEVO_MIGRATION_WINDOW) : undefined,
      ASSETS: bindings.assets(),
      LIBRARY: bindings.r2({ name: "pjevo-library" }),
      PJEVO_PUBLIC_ORIGIN: bindings.secret(),
      PJEVO_MUSICBRAINZ: bindings.text(env.PJEVO_MUSICBRAINZ === "0" ? "0" : "1"),
      PJEVO_PROVIDER_ORIGIN: provider.browser ? bindings.text(provider.browser) : undefined,
      PJEVO_PROVIDER_API: provider.api ? bindings.text(provider.api) : undefined,
      ...Object.fromEntries(enabled.map(({worker, binding}) =>
        [binding, bindings.worker({worker, exportName: "Catalog"})])),
      PJEVO_PROVIDER_SERVICES: plugins.length ? bindings.text(env.PJEVO_PROVIDER_SERVICES!) : undefined,
      PJEVO_PROVIDER_TOKENS_JSON: enabled.length ? bindings.secret() : undefined,
      PJEVO_PROVIDER_TOKEN: provider.api ? bindings.secret() : undefined,
      PJEVO_IMPORT_LYRICS: env.PJEVO_IMPORT_LYRICS === "1" ? bindings.text("1") : undefined,
      PJEVO_REVIEWER_ID: reviewer ? bindings.text(reviewer) : undefined,
      PROCESSORS: bindings.secret(),
    },
    exports: {
      Library: exports.durableObject({ storage: "sqlite" }),
      Provider: exports.worker(),
    },
    observability: { enabled: true, traces: { enabled: true, headSamplingRate: 0.01 } },
  },
})
