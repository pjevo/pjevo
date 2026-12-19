// Check the already tested artifact before the CLI publishes it. Terraform
// passes only non-secret settings. Never echo the release file or its values.
import { readFileSync } from "node:fs"
import { isAbsolute } from "node:path"
import { services, serviceTokens } from "./provider.ts"

const { PJEVO_PROVIDER_SERVICES: plan, PJEVO_PUBLIC_ORIGIN: origin, PJEVO_APP_SECRETS_FILE: path } = process.env
if (!path || !isAbsolute(path)) throw Error("Set PJEVO_APP_SECRETS_FILE to an absolute path")
const config = JSON.parse(readFileSync(".cloudflare/output/v1/workers/default/worker.config.json", "utf8"))
const { env } = config
if (
  config.workersDev !== false || config.previewUrls !== false ||
  config.assets?.runWorkerFirst !== true ||
  env.PJEVO_REVISION?.value !== (process.env.GITHUB_SHA ?? "local") ||
  config.exports?.Library?.storage !== "sqlite" ||
  config.exports.Library.container ||
  env.LIBRARY?.type !== "r2" ||
  env.LIBRARY.name !== "pjevo-library" ||
  env.ASSETS?.type !== "assets"
)
  throw Error("Build the native Worker with SQLite and the private library bucket")
const expected = services(plan)
const enabled = expected.filter((p) => p.enabled)
if (
  config.name !== "pjevo" ||
  JSON.stringify(expected) !== JSON.stringify(services(env.PJEVO_PROVIDER_SERVICES?.value)) ||
  Object.keys(env).filter((k) => k.startsWith("CATALOG_")).length !== enabled.length ||
  enabled.some(
    ({ binding, worker }) =>
      env[binding]?.type !== "worker" ||
      env[binding].worker !== worker ||
      env[binding].exportName !== "Catalog",
  ) ||
  (enabled.length && env.PJEVO_PROVIDER_TOKENS_JSON?.type !== "secret")
)
  throw Error("Rebuild the gateway with the planned provider services")

let secrets
try {
  secrets = JSON.parse(readFileSync(path, "utf8"))
} catch {
  throw Error("Cannot read app secrets")
}
if (!origin || secrets?.PJEVO_PUBLIC_ORIGIN !== origin)
  throw Error("The release origin must match the Terraform hostname")
for (const [name, binding] of Object.entries(env)) {
  if (binding.type === "secret" && (typeof secrets[name] !== "string" || !secrets[name]))
    throw Error("Missing required app secret: " + name)
}
if (Object.keys(secrets).some((name) => env[name]?.type !== "secret"))
  throw Error("Unexpected app secret. Check the build options and secrets file.")
serviceTokens(expected, secrets.PJEVO_PROVIDER_TOKENS_JSON)

let processors
try {
  processors = JSON.parse(secrets.PROCESSORS)
} catch {
  throw Error("Invalid processor configuration")
}
if (
  !processors ||
  Array.isArray(processors) ||
  typeof processors !== "object" ||
  !Object.keys(processors).length ||
  new Set(Object.values(processors)).size !== Object.keys(processors).length ||
  Object.entries(processors).some(
    ([key, token]) =>
      !/^[a-z0-9_-]{1,48}$/.test(key) || typeof token !== "string" || !/^[a-f0-9]{64}$/.test(token),
  )
)
  throw Error("Configure a different 32-byte token for each processor")
