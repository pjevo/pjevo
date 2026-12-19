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
