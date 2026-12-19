# Pjevo on Cloudflare

Pjevo has one production origin, `https://pjevo.com`. The private access gate stays enabled. The hosted app runs on Cloudflare Workers, Static Assets, a SQLite-backed Durable Object and a private R2 bucket. A Mac runs one outbound processing agent. No container, Docker registry, public Mac address or shared filesystem is required.

| Component | Responsibility |
| --- | --- |
| [Worker](cloudflare/index.ts) and Static Assets | Serve the built React app, check the exact HTTPS origin, gate browser access and authenticate processors separately |
| [Library](cloudflare/api.ts) Durable Object named `main` | Own accounts, passkeys, balances, playlists, recording versions, reports, leases and queue order in SQLite |
| [Scheduler](cloudflare/jobs.ts) | Prepare up to three requests concurrently, prioritize repairs, interleave active play queues, manage retries and learn processing rates |
| [Catalog](cloudflare/catalog.ts) | Discover optional services and retrieve authorized recordings, artwork and lyrics over private bindings |
| [R2](cloudflare/objects.ts) | Hold private source audio, artwork and versioned lossless tracks. The Worker serves authorized byte ranges |
| [Mac agent](../workers/native.py) | Decode locally, separate vocals, identify lead parts and doubles, run Whisper, repair songs and encode FLACs |

**This starts a fresh cloud library.** The desktop database, existing media directories and older container checkpoints are separate. No startup code imports them. Preserve them and their backups. An existing container installation needs a separate data migration and verified reconciliation before any cutover. The older host and gateway tools are outside this release.

Check [Workers limits](https://developers.cloudflare.com/workers/platform/limits/), [Durable Objects usage](https://developers.cloudflare.com/durable-objects/platform/pricing/) and [R2 rates](https://developers.cloudflare.com/r2/pricing/) against actual traffic. The design removes the container dependency. Local tests cannot establish the production CPU, request, database or storage budget. The browser gate runs even on asset requests. Multiple FLACs per song, repeated polling, processor progress and the optional services all contribute to usage.

## Verify locally

Use Node 24 or newer, npm and Terraform 1.10 or newer. From the repository root in an isolated checkout, run

```sh
npm ci --prefix web
npm ci --prefix infra/cloudflare
terraform -chdir=infra/cloudflare init -backend=false
terraform -chdir=infra/cloudflare fmt -check
terraform -chdir=infra/cloudflare validate
terraform -chdir=infra/cloudflare test
make test-cloud
```

The Terraform tests use a mock provider. The cloud tests use the bundled Worker with Miniflare, test credentials, temporary SQLite and R2, simulated private catalogs, and a CLI dry run. For an integrated Mac test, run `./setup.sh` once on a fresh machine, install the local Whisper Turbo model with `tools/transcribe-setup.sh` if needed, then run `make test-native`. This also processes a generated tone with a supplied timed line and checks authenticated playback of all four main FLACs. It uses CPU and temporary files. No live catalog or desktop database is required.

For an optional Chromium check, install Playwright separately with its browser, set `PLAYWRIGHT` to its absolute module path and run `(cd infra/cloudflare && node --test ui-smoke.mjs)` after building. It uses the web bundle, a virtual passkey and local API dispatch to verify registration and chunked import. Static page requests stay local.

## Production settings

Keep the Cloudflare API token, account ID, zone ID, Terraform state and credentials outside source control. Use an account with R2 enabled, the correct zone and narrowly scoped access for R2, Worker releases, Durable Objects and custom domains. Set `CLOUDFLARE_API_TOKEN`, `TF_VAR_account_id` and `TF_VAR_zone_id` from a private operator environment. Check for existing resources and DNS records before provisioning. Retain the same protected Terraform state across releases.

```sh
export TF_VAR_hostname=pjevo.com
export PJEVO_PUBLIC_ORIGIN="https://$TF_VAR_hostname"
export CLOUDFLARE_ACCOUNT_ID="$TF_VAR_account_id"
export PJEVO_APP_SECRETS_FILE="$HOME/.config/pjevo/core/secrets.json"
# First installation only. The directory must be new.
python3 infra/cloudflare/credentials.py "$PJEVO_PUBLIC_ORIGIN" "$HOME/.config/pjevo/core"
```

The browser gate uses HTTP Basic username `pjevo` and the generated `PREVIEW_PASSWORD`. User accounts have separate secure cookies and passkeys. The secrets file also includes the exact public origin and `PROCESSORS`, a JSON string containing a unique 64-character lowercase hex token for each processor ID. Keep all secret files owner-only. Only the matching token file goes to a processor. Do not copy production credentials into a test.

To appoint a reviewer after registration, set `PJEVO_REVIEWER_ID` in the build environment to their 32-character ID from **Account → Profile**. The default grants no one this role. It includes library administration, priority overrides, unlimited credits and manual review of other users' reports. See [account permissions](../ACCOUNTS.md). Rebuild and release with the setting removed to revoke it. The hosted agent runs its model subprocesses offline. Online text review is disabled.

## Optional provider

File uploads work with all provider variables unset. Choose only one transport before building. The [provider contract](../PROVIDERS.md#private-provider-v1) describes the manifest and allowed operations.

### Private service bindings

Install each provider independently in the same Cloudflare account with a named `Catalog` Worker entrypoint. Disable workers.dev, preview URLs, custom domains and public routes. Terraform checks the first two settings for enabled services. Check the other routes separately. Keep the provider implementation and the operator registry outside this repository.

```sh
unset PJEVO_PROVIDER_ORIGIN PJEVO_PROVIDER_API
export PJEVO_PROVIDER_SERVICES="$(cat "$HOME/.config/pjevo/registry.json")"
export TF_VAR_provider_services="$PJEVO_PROVIDER_SERVICES"
```

The registry is a non-secret JSON map of plugin IDs to entries with a `worker` name. Optional fields are `enabled` (default true), `priority` (1–65535, lower first, default 100), `namespace` (for trusted mirrors) and `legacyIds` (at most one owner of unprefixed IDs). Up to 16 different Workers are supported. Each ID must match its manifest. Keep this identity stable. The build produces a service binding for each enabled entry.

In the private app secrets file, set `PJEVO_PROVIDER_TOKENS_JSON` to a **JSON string** mapping each enabled plugin ID to its own 32–128 character URL-safe bearer token. Match the private service's credential exactly. Omit the field for an empty or entirely disabled registry. The relay rebuilds headers and rejects redirects. It sends neither app cookies nor processor credentials to a provider. Missing bindings have no network fallback. Enable `PJEVO_IMPORT_LYRICS=1` at build time only to allow lyric lookup by metadata for plain uploads.

### Other catalog modes

For an independent HTTPS API set `PJEVO_PROVIDER_API` at build time and add `PJEVO_PROVIDER_TOKEN` to the secrets file. For browser discovery and file attachment set only `PJEVO_PROVIDER_ORIGIN`. Use a separate canonical HTTPS origin without a trailing slash. This browser origin is allowed in the site's image and connection policies. The provider must allow the exact app origin. Unset both registry variables and omit service credentials in these modes.

## Release with Terraform

Terraform owns `pjevo-library`, its staging lifecycle and the optional production domain. The bucket has destroy protection. The `terraform_data.release` action invokes the pinned Cloudflare CLI for the prebuilt `pjevo` Worker, its assets, bindings and SQLite Durable Object. This keeps one publisher for the complete artifact. The CLI reads secrets from the private file. Only routing configuration and a non-secret release ID belong in Terraform.

1. With the production settings above, run these checks and inspect the planned changes. Leave domain activation false on a new installation. For an existing managed domain retain its current setting.

```sh
make test-cloud
(cd infra/cloudflare && node verify-release.mjs)
terraform -chdir=infra/cloudflare init
export TF_VAR_app_release="$(git rev-parse HEAD)-1"
terraform -chdir=infra/cloudflare plan -out=release.tfplan
```

2. After reviewing the exact artifact and account, apply the saved plan with `terraform -chdir=infra/cloudflare apply release.tfplan`. Use the same build directory and secrets file. A null release ID provisions storage only. For code, reviewer or secret changes, repeat verification with a fresh release ID. A hostname or registry change also triggers a release.
3. On the first installation, once the Worker exists and the production DNS change is approved, set `TF_VAR_activate_domain=true`, review a new plan and apply it. Keep activation true on subsequent plans to retain the domain.
4. Verify an anonymous browser receives the gate, an authenticated client gets the intended `/api/health` and catalog capabilities, and a registered test account can import, queue, play, seek, report and resume. Verify the same library after an update. Check a permitted catalog request separately. A dry run only verifies the local artifact.

## Connect the Mac

Run from the repo root after installing the models. Allow outbound HTTPS and WebSocket traffic to the production hostname on port 443. Provide at least 3 GiB of free temporary space and additional space for long jobs.

```sh
export PJEVO_WORKER_URL=https://pjevo.com
export PJEVO_WORKER_ID=mac
export PJEVO_WORKER_TOKEN_FILE="$HOME/.config/pjevo/core/mac.token"
make remote-worker
```

The agent connects to `/processor/v2/events` for wakeups, also checks once per minute and claims one job at a time. Every download, progress report and output checks the worker ID and current attempt. The lease lasts two minutes and renews every 25 seconds. Each extra machine needs its own ID and independent random token in `PROCESSORS`. Rotate or revoke credentials by releasing the updated secret. The earlier `/processor/v1` gateway remains available separately with `make legacy-remote-worker`.

## Storage and recovery

- Source audio is limited to 150 MiB and recordings to 20 minutes. Browser uploads and agent outputs use checksummed chunks up to 8 MiB each. Catalog sources stream directly to R2. Private object names are opaque under `audio/`. The database tracks pending chunks for cleanup after a day. Active files are removed from that cleanup set during publication.
- The scheduler keeps a single credit hold per accepted recording. Rate limits defer the affected operation. An expired model lease starts a fresh attempt with saved source audio. Terminal failure releases the hold. A stale attempt cannot publish a mix. The Mac can sleep while the cloud continues to serve published recordings.
- The Durable Object holds metadata and version references. R2 holds media bytes. Keep independent backups of both before changing storage, identity or retention. Keep the Worker name, class, object name and bucket stable across updates. A bucket alone cannot restore the account database or queue.
