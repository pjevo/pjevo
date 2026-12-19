mock_provider "cloudflare" {
  mock_data "cloudflare_workers_script_subdomain" {
    defaults = {
      enabled          = false
      previews_enabled = false
    }
  }
}
variables {
  account_id = "00000000000000000000000000000000"
  zone_id    = "00000000000000000000000000000000"
}

run "default_storage_only" {
  command = plan
  assert {
    condition     = length(terraform_data.release) == 0 && length(data.cloudflare_workers_script_subdomain.provider) == 0
    error_message = "The existing storage-only workflow must remain the default."
  }
}
run "native_origin" {
  command = plan
  assert {
    condition     = output.origin == "https://pjevo.com" && output.worker_url == output.origin && length(cloudflare_workers_custom_domain.app) == 0
    error_message = "Use one HTTPS origin without activating its domain by default."
  }
}
run "bind_private_service" {
  command = plan
  variables {
    provider_services = { tracks = { worker = "test-catalog" }, disabled = { worker = "test-disabled", enabled = false } }
    app_release       = "test"
  }
  assert {
    condition     = length(data.cloudflare_workers_script_subdomain.provider) == 1 && terraform_data.release[0].triggers_replace[3].tracks.worker == data.cloudflare_workers_script_subdomain.provider["tracks"].script_name
    error_message = "The release must target the verified service."
  }
}
run "reject_self_binding" {
  command = plan
  variables { provider_services = { tracks = { worker = "pjevo" } } }
  expect_failures = [var.provider_services]
}
run "reject_public_endpoint" {
  command = plan
  variables { provider_services = { tracks = { worker = "test-public" } } }
  override_data {
    target = data.cloudflare_workers_script_subdomain.provider["tracks"]
    values = { enabled = true, previews_enabled = false }
  }
  expect_failures = [data.cloudflare_workers_script_subdomain.provider["tracks"]]
}
run "reject_two_legacy_owners" {
  command = plan
  variables {
    provider_services = { first = { worker = "first", legacyIds = true }, second = { worker = "second", legacyIds = true } }
  }
  expect_failures = [var.provider_services]
}
