variable "provider_services" {
  description = "Private Catalog Workers keyed by plugin ID. Only non-secret routing settings belong here."
  type = map(object({
    worker    = string
    priority  = optional(number, 100)
    enabled   = optional(bool, true)
    legacyIds = optional(bool, false)
    namespace = optional(string)
  }))
  default = {}
  validation {
    condition = length(var.provider_services) <= 16 && alltrue([for id, plugin in var.provider_services :
      can(regex("^[a-z][a-z0-9-]{0,47}$", id)) && !endswith(id, "-") &&
      (plugin.namespace == null || try(can(regex("^[a-z][a-z0-9-]{0,47}$", plugin.namespace)) && !endswith(plugin.namespace, "-"), false)) &&
      plugin.worker != "pjevo" && can(regex("^[a-z][a-z0-9-]{0,61}[a-z0-9]$", plugin.worker)) &&
      plugin.priority >= 1 && plugin.priority <= 65535 && floor(plugin.priority) == plugin.priority
    ])
    error_message = "Use up to 16 valid plugin IDs, separate Worker names and integer priorities from 1 to 65535."
  }
  validation {
    condition     = length(distinct([for plugin in var.provider_services : plugin.worker])) == length(var.provider_services) && length([for plugin in var.provider_services : plugin if plugin.legacyIds]) <= 1
    error_message = "Use a different Worker for each plugin and at most one owner of legacy IDs."
  }
}

data "cloudflare_workers_script_subdomain" "provider" {
  for_each    = { for id, plugin in var.provider_services : id => plugin if plugin.enabled }
  account_id  = var.account_id
  script_name = each.value.worker
  lifecycle {
    postcondition {
      condition     = self.enabled == false && self.previews_enabled == false
      error_message = "Disable workers.dev and preview URLs on the private service before binding."
    }
  }
}

variable "app_release" {
  description = "Optional non-secret release ID for a tested prebuilt Worker and static assets. Null leaves publishing to the CLI."
  type        = string
  default     = null
  validation {
    condition     = var.app_release == null || try(length(trimspace(var.app_release)) > 0, false)
    error_message = "Supply a non-empty app release ID or leave it unset."
  }
}

# One writer for version, assets, service bindings, migrations and Durable Object.
# Use the pinned CLI for this release unit until the provider supports it.
resource "terraform_data" "release" {
  count            = var.app_release == null ? 0 : 1
  depends_on       = [cloudflare_r2_bucket_lifecycle.staging, data.cloudflare_workers_script_subdomain.provider]
  triggers_replace = [var.account_id, var.app_release, var.hostname, var.provider_services]

  provisioner "local-exec" {
    working_dir = path.module
    environment = {
      CLOUDFLARE_ACCOUNT_ID   = var.account_id
      PJEVO_PUBLIC_ORIGIN     = "https://${var.hostname}"
      PJEVO_PROVIDER_SERVICES = jsonencode(var.provider_services)
    }
    command = "node verify-release.mjs && npm run deploy -- --message \"$GITHUB_SHA\" --secrets-file \"$PJEVO_APP_SECRETS_FILE\""
  }
}
