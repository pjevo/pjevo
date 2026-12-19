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

# Separate credentials and buckets keep service releases out of the app state.
resource "cloudflare_r2_bucket" "state" {
  for_each      = toset(["pjevo-core-state", "pjevo-services-state"])
  account_id    = var.account_id
  name          = each.key
  location      = "weur"
  storage_class = "Standard"
  force_destroy = false
  lifecycle {
    prevent_destroy = true
  }
}
