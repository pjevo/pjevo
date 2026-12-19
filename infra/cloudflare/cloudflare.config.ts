import { bindings, defineConfig, defineContainer, exports } from "cf/config"
import { env } from "node:process"
import { providerSettings } from "./provider.ts"
import * as entrypoint from "./index.ts" with { type: "cf-worker" }

const provider = providerSettings(env.PJEVO_PROVIDER_ORIGIN, env.PJEVO_PROVIDER_API, env.PJEVO_PUBLIC_ORIGIN)
const reviewer = env.PJEVO_REVIEWER_ID
if (reviewer !== undefined && !/^[0-9a-f]{32}$/.test(reviewer))
  throw new Error("PJEVO_REVIEWER_ID must be the 32-character ID from Account → Profile")
const service = defineContainer({
  name: "pjevo-core",
  schedulingPolicy: "durable-object",
  images: { base: { dockerfile: "../host/Dockerfile", buildContext: "../.." } },
})

export default defineConfig({
  worker: {
    name: "pjevo",
    compatibilityDate: "2026-12-18",
    entrypoint,
    assets: { runWorkerFirst: true, notFoundHandling: "single-page-application" },
    env: {
      ASSETS: bindings.assets(),
      LIBRARY: bindings.r2({ name: "pjevo-library" }),
      PJEVO_PUBLIC_ORIGIN: bindings.secret(),
      PJEVO_PROVIDER_ORIGIN: provider.browser ? bindings.text(provider.browser) : undefined,
      PJEVO_PROVIDER_API: provider.api ? bindings.text(provider.api) : undefined,
      PJEVO_PROVIDER_TOKEN: provider.api ? bindings.secret() : undefined,
      PJEVO_PROVIDER_PROFILE_JSON: env.PJEVO_USE_PROVIDER_PROFILE === "1" ? bindings.secret() : undefined,
      PJEVO_REVIEWER_ID: reviewer ? bindings.text(reviewer) : undefined,
      PREVIEW_PASSWORD: bindings.secret(),
      PROCESSORS: bindings.secret(),
    },
    exports: {
      Library: exports.durableObject({ storage: "sqlite", container: service }),
      Storage: exports.worker(),
      Provider: exports.worker(),
    },
    observability: { enabled: true, traces: { enabled: true, headSamplingRate: 0.01 } },
  },
  containers: [service],
})
