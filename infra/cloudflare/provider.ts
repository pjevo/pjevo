// Match the HTTPS origin rules in server/src/origin.rs before using a value in CSP.
function providerOrigin(value?: string, app?: string): string | undefined {
  if (value === undefined) return
  const url = URL.parse(value)
  if (!/^[a-zA-Z0-9.:/\[\]-]+$/.test(value) || url?.protocol !== "https:" ||
      url.port === "0" || url.origin !== value || value === app)
    throw new Error("The provider must use a separate canonical HTTPS origin")
  return value
}

export function providerSettings(browser?: string, api?: string, app?: string) {
  if (browser !== undefined && api !== undefined)
    throw new Error("Configure only one of PJEVO_PROVIDER_ORIGIN and PJEVO_PROVIDER_API")
  return {browser: providerOrigin(browser, app), api: providerOrigin(api, app)}
}

const validId = /^[a-z][a-z0-9-]{0,47}$/

export function services(raw?: string) {
  const config = raw === undefined ? {} : JSON.parse(raw)
  if (!config || Array.isArray(config) || typeof config !== "object")
    throw new Error("PJEVO_PROVIDER_SERVICES must be an object keyed by plugin ID")
  if (Object.keys(config).length > 16) throw new Error("The app supports up to 16 providers")
  const used = new Set<string>()
  let legacyOwner = false
  return Object.keys(config).sort().map((id, index) => {
    const item = config[id]
    if (!validId.test(id) || id.endsWith("-") || !item ||
        Object.keys(item).some(k => !["worker", "priority", "enabled", "legacyIds", "namespace"].includes(k)) ||
        typeof item.worker !== "string" || item.worker === "pjevo" || used.has(item.worker) ||
        !/^[a-z][a-z0-9-]{0,61}[a-z0-9]$/.test(item.worker) ||
        item.enabled !== undefined && typeof item.enabled !== "boolean" ||
        item.legacyIds !== undefined && (typeof item.legacyIds !== "boolean" || item.legacyIds && legacyOwner) ||
        item.namespace != null && (typeof item.namespace !== "string" ||
          !validId.test(item.namespace) || item.namespace.endsWith("-")) ||
        item.priority !== undefined && (!Number.isInteger(item.priority) || item.priority < 1 || item.priority > 65535))
      throw new Error("Invalid or duplicate private catalog configuration")
    used.add(item.worker)
    if (item.legacyIds) legacyOwner = true
    return {
      id, worker: item.worker as string, priority: (item.priority ?? 100) as number,
      legacyIds: (item.legacyIds ?? false) as boolean, namespace: (item.namespace ?? undefined) as string | undefined,
      enabled: (item.enabled ?? true) as boolean, binding: "CATALOG_" + index,
    }
  })
}

export function serviceTokens(plugins: ReturnType<typeof services>, raw?: string) {
  let tokens: Record<string, string>
  try { tokens = JSON.parse(raw ?? "{}") } catch { throw new Error("Invalid service credentials") }
  const enabled = plugins.filter(p => p.enabled)
  if (!tokens || Array.isArray(tokens) || typeof tokens !== "object" ||
      Object.keys(tokens).length !== enabled.length ||
      new Set(Object.values(tokens)).size !== enabled.length ||
      enabled.some(({id}) => !Object.hasOwn(tokens, id) || typeof tokens[id] !== "string" ||
        !/^[A-Za-z0-9_-]{32,128}$/.test(tokens[id])))
    throw new Error("Supply one distinct private service credential per enabled plugin")
  return tokens
}
