terraform {
  required_version = ">= 1.10, < 2.0"
  required_providers {
    cloudflare = {
      source  = "cloudflare/cloudflare"
      version = "~> 5.0"
    }
  }
}

provider "cloudflare" {}

variable "account_id" { type = string }
variable "zone_id" { type = string }
variable "hostname" {
  type    = string
  default = "pjevo.com"
  validation {
    condition     = can(regex("^[a-z0-9][a-z0-9.-]+[.][a-z]+$", var.hostname))
    error_message = "Use a lowercase hostname without a scheme, port or path."
  }
}
variable "activate_domain" {
  description = "Set only after deploying the Worker for the first time"
  type        = bool
  default     = false
}

resource "cloudflare_r2_bucket" "library" {
  account_id    = var.account_id
  name          = "pjevo-library"
  location      = "weur"
  storage_class = "Standard"
  force_destroy = false
  lifecycle {
    prevent_destroy = true
  }
}

resource "cloudflare_r2_bucket_lifecycle" "staging" {
  account_id  = var.account_id
  bucket_name = cloudflare_r2_bucket.library.name
  rules = [{
    id         = "expire-incomplete-imports"
    enabled    = true
    conditions = { prefix = "staging/" }
    delete_objects_transition = {
      condition = { type = "Age", max_age = 86400 }
    }
  }]
}

resource "cloudflare_workers_custom_domain" "app" {
  depends_on = [terraform_data.release]
  count      = var.activate_domain ? 1 : 0
  account_id = var.account_id
  zone_id    = var.zone_id
  hostname   = var.hostname
  service    = "pjevo"
  lifecycle {
    prevent_destroy = true
  }
}

output "origin" { value = "https://${var.hostname}" }
output "worker_url" { value = "https://${var.hostname}" }
