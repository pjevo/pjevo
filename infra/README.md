# Pjevo on Cloudflare

This is a private, single-library deployment. The only required process outside Cloudflare is the model worker. The Mac opens outbound TLS connections to port 443. It needs no public IP, shared filesystem, inbound port, Cloudflare token or direct access to the database.

| Component | Responsibility |
| --- | --- |
| Workers Static Assets | Built React app on the same origin as the API |
| Cloudflare Worker | Private preview password, route selection and trusted client IP |
| Durable Object named `main` | One active Linux container for the library |
| Cloudflare Container | Rust API, scheduling, accounts and FFmpeg. Private Python storage proxy and processor gateway |
| Private R2 bucket | SQLite checkpoint, lyrics, versions, timing data and lossless media |
| Mac | Separation, singer analysis, transcription, alignment and repairs |
| Optional standalone provider | Catalog, audio acquisition and synced lyric lookup for authorized recordings |

This needs [Workers Paid and Containers](https://developers.cloudflare.com/containers/platform/pricing/). The container requests one vCPU, 3 GiB memory and 20 GB temporary disk. Budget for continuous operation with a connected Mac. Storage and operations can also exceed [R2's free allowance](https://developers.cloudflare.com/r2/pricing/). Desktop playback and local workers remain independent.

## Verify locally

Run from the repository root with Node 24 or newer, npm, Docker, Terraform 1.10+ and the local model installation from `./setup.sh`. Leave room for Linux builds in addition to the app's 5 GiB free-space threshold. The build targets linux/amd64, including on Apple Silicon.

```sh
npm ci --prefix web
npm ci --prefix infra/cloudflare
terraform -chdir=infra/cloudflare init -backend=false
terraform -chdir=infra/cloudflare validate
make test-remote
make test-cloud
```

The audio test uses generated tones and throwaway data directories. The cloud test runs the Worker bundle in Miniflare, checks conditional writes, runs a deployment dry run, and boots the Linux image twice with a private test bucket in memory. It never uses the desktop library. These checks do not establish live DNS, container networking or real R2 availability.

## Provision a private instance

Use a Cloudflare zone you control. The default hostname is `beta.pjevo.com`. This setup uses the fixed names `pjevo`, `pjevo-core` and `pjevo-library`. Use a separate account or change all names together before creating a second environment. Verify those names and the DNS record are unused before first apply.

1. Supply a scoped Cloudflare API token through the environment and set `TF_VAR_account_id`, `TF_VAR_zone_id` and `TF_VAR_hostname`. Terraform needs R2 and Worker custom domain permissions. The Cloudflare CLI also needs Worker, Durable Object and Container deployment access. Keep the token and Terraform state outside version control. The default backend is local, so retain the state securely between runs.
2. Keep `TF_VAR_activate_domain` unset for the first apply. Terraform allocates the private R2 bucket and a one-day expiry for abandoned `staging/` objects. No bucket public access or browser CORS is required.
3. Generate credentials once in a new private directory. The preview login is `pjevo` with the generated `PREVIEW_PASSWORD`. Import it into your password manager. Ordinary users still have separate cookie sessions inside the app. The Mac only needs `mac.token`.

```sh
export TF_VAR_hostname=beta.pjevo.com
export CLOUDFLARE_ACCOUNT_ID="$TF_VAR_account_id"
terraform -chdir=infra/cloudflare init
terraform -chdir=infra/cloudflare plan -out=storage.tfplan
terraform -chdir=infra/cloudflare apply storage.tfplan
python3 infra/cloudflare/credentials.py "https://$TF_VAR_hostname" "$HOME/.config/pjevo-beta"
```

4. Deploy the build produced by `make test-cloud` via the pinned Cloudflare CLI. Build output links the Worker, static files, container image, R2 binding and Durable Object class. Terraform owns the durable bucket and host mapping. The CLI owns release artifacts and the container application. `--no-provision` prevents automatic creation of an unexpected storage binding. Secrets go to the CLI directly and stay out of Terraform state.
5. After the Worker exists, enable the custom domain. **Keep the activation setting true on subsequent plans** to keep the mapping in place.

```sh
npm --prefix infra/cloudflare run deploy -- --secrets-file "$HOME/.config/pjevo-beta/secrets.json"
export TF_VAR_activate_domain=true
terraform -chdir=infra/cloudflare plan -out=domain.tfplan
terraform -chdir=infra/cloudflare apply domain.tfplan
```

## Optional provider

For custom recording links or an existing library with provider-specific recording fields, follow [the catalog profile guide](../PROVIDERS.md). Add the contents of the profile as a **JSON string** under `PJEVO_PROVIDER_PROFILE_JSON` in the private Worker deployment secrets file. Set `PJEVO_USE_PROVIDER_PROFILE=1` when building the Worker. Only the link hosts are shared with browsers. Keep the profile in place for offline access during a library upgrade. Adding, changing or removing the binding renews the container at the next startup. Do not put a local file path, token or API address in the profile.

Leave both provider settings unset for uploads only. Choose one mode before running `make test-cloud`. The two origin settings are mutually exclusive. Use a canonical HTTPS origin on a separate host, without credentials, path, query or trailing slash.

### One-click requests

1. Run the standalone provider separately. Configure a random bearer token using 32–128 ASCII letters, digits, underscores or hyphens. Python's `secrets.token_urlsafe(32)` produces a suitable value.
2. Add the same token under `PJEVO_PROVIDER_TOKEN` in the private Worker deployment file `$HOME/.config/pjevo-beta/secrets.json` generated above. Keep the token out of the build environment, Terraform, the browser, and the Mac model worker.
3. Set `PJEVO_PROVIDER_API=https://provider.example.org` in the build environment, substituting the provider's actual origin. Leave `PJEVO_PROVIDER_ORIGIN` unset. Deploy the tested build with the secrets file as above. If the running Worker lacks a valid token, it leaves acquisition disabled.

Rust receives only `PJEVO_PROVIDER_API=http://provider.internal` inside the isolated container. A private Worker intercept adds the bearer token for the configured HTTPS host. It accepts JSON objects up to 16 KiB via POST on `/v1/search`, `/v1/resolve`, `/v1/suggestions`, `/v1/alternates`, `/v1/artwork`, `/v1/lyrics` and `/v1/audio`. It discards caller credentials, refuses redirects, forwards retry hints and streams progress and audio without caching. No public relay route or change to browser permissions is needed.

Verify a permitted request from the app through playback, including synced lyrics when available. Rotate the key on both the service and Worker together. To disable the connection, remove the secret and rebuild and deploy with the API setting unset. On the next Durable Object startup a provider configuration change triggers graceful container replacement even when the image stays the same.

### Browser discovery only

Set `PJEVO_PROVIDER_ORIGIN` in the build environment, for example `https://catalog.example.org`. Leave `PJEVO_PROVIDER_API` and the token unset. The catalog origin is public and the provider must allow the exact app origin.

The Worker allows this origin only for browser connections and images. Rust receives the same value at container startup and returns it in `/api/health`. The container keeps external Internet access disabled. To change or remove a catalog, rebuild and redeploy with the new setting or with it unset. On startup the Durable Object checks for changed settings even if the image is unchanged. Check the health response and the web page’s Content Security Policy together.

## Optional library reviewer

By default there is no hosted reviewer. After registering a trusted account, copy its 32-character ID from **Account → Profile**. Set `PJEVO_REVIEWER_ID` in the build environment for `make test-cloud` and deploy that release. This is a server-side text binding visible to deployment administrators. Keep it out of the web build and use synthetic IDs in tests. Rust checks the registered account session. See [account permissions](../ACCOUNTS.md) before granting this role, which includes deletion, manual review and processing priority.

To revoke access, unset `PJEVO_REVIEWER_ID`, rebuild and deploy. A change to the server environment causes a graceful container replacement on the next Durable Object startup. Verify the previous account loses administrative access. Avoid rolling back to a build that grants an obsolete role.

## Connect the Mac

```sh
export PJEVO_WORKER_URL=wss://beta.pjevo.com
export PJEVO_WORKER_TOKEN_FILE="$HOME/.config/pjevo-beta/mac.token"
make remote-worker
```

The four roles should each log a connection. The worker reconnects after sleep and reuses local models between jobs. Keep it running for new requests. The cloud host continues serving completed songs without the Mac. Browser uploads still pass through `/api/import` and are subject to [Cloudflare's request body limit](https://developers.cloudflare.com/workers/platform/limits/#request-limits), including multipart overhead. The 150 MiB local limit exceeds the 100 MB limit of Free and Pro zones. Direct browser staging is future work.

For a second machine, give it a unique lowercase `PJEVO_WORKER_ID` and an independent 32-byte random token encoded as 64 lowercase hex characters. Add the pair to the JSON string in `PROCESSORS`, update the secret and confirm the container picks up the new key set. Remove a compromised key and restart to close prior sessions. The gateway rotates among available machines. The scheduler still runs at most one job per role at a time. Each job attempt uses a new identifier. A disconnected transfer restarts on a connected worker within the existing Rust job deadline. An explicit model failure or an expired deadline can still require a retry from Requests.

## Storage and recovery

- The container's outbound `storage.internal` hostname goes to a private R2 Worker binding. Outbound Internet access is disabled. Rust only listens on loopback. The internal proxy preserves the configured HTTPS host, origin, cookies, account and playback headers, byte ranges and no-store responses. Only `/processor/v1/{role}` accepts a processor token.
- The host saves source files and FLACs in immutable 16 MiB chunks under `v1/chunks/`. It publishes a single conditional `v1/current` object containing a live SQLite backup, file manifest, smaller files and learned rates. Only a complete upload can advance the checkpoint. One bucket belongs to one active host. A stale writer fails its conditional update. A missing checkpoint starts an empty library. A corrupt checkpoint fails startup.
- The proxy checkpoints successful mutating API calls before returning success. If a checkpoint fails after the local transaction, refresh and check the result before retrying. Background processing is checkpointed every ten seconds and on graceful shutdown. Sudden termination can lose changes since the last checkpoint. The original source can be decoded again. In-flight scratch audio and model weights are excluded.
- Startup restores metadata and small files. The temporary source and stem files initially contain their header and original length. Rust and the processor gateway call the private hydration service before reading audio. A checksum mismatch fails the read. Resident audio is eligible for eviction after five minutes. Do not copy the temporary filesystem as a backup.
- This is a pilot. Keep independent backups. The compressed checkpoint is capped at 96 MiB. Old chunks are retained, including after deletion. Garbage collection, migration of an existing local library, regional failover and a production retention policy are separate work. Do not point the deployment at a personal library automatically.
- For updates, rebuild and retest, then deploy the new release. The Durable Object signals an older image to stop before starting the new one. Check that the same account, a previously completed recording, its lyric timing and a queued request survive a restart. Test a new import and playback with the Mac disconnected after processing.
