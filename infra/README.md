# Pjevo on Cloudflare

Pjevo has one production origin, `https://pjevo.com`. Anyone can load the app and its static assets. Pjevo issues guest sessions and uses passkeys for registered accounts. The hosted app runs on Cloudflare Workers, Static Assets, a SQLite-backed Durable Object and a private R2 bucket. A Mac runs one outbound processing agent. No container, Docker registry, public Mac address or shared filesystem is required.

| Component | Responsibility |
| --- | --- |
| [Worker](cloudflare/index.ts) and Static Assets | Serve the built React app, check the exact HTTPS origin, restrict cross-site requests and authenticate processors separately |
| [Library](cloudflare/api.ts) Durable Object named `main` | Own accounts, passkeys, balances, playlists, recording versions, reports, leases and queue order in SQLite |
| [Scheduler](cloudflare/jobs.ts) | Prepare up to three requests concurrently, prioritize repairs, interleave active play queues, manage retries and learn processing rates |
| [Catalog](cloudflare/catalog.ts) | Discover optional services and retrieve authorized recordings, artwork and lyrics over private bindings |
| [R2](cloudflare/objects.ts) | Hold private source audio, artwork and versioned lossless tracks. The Worker serves authorized byte ranges |
| [Mac agent](../workers/native.py) | Decode locally, separate vocals, identify lead parts and doubles, run Whisper, repair songs and verify FLAC recovery and encode Opus audio |

**This starts a fresh cloud library.** The desktop database, existing media directories and older container checkpoints are separate. No startup code imports them. Preserve them and their backups. An existing container installation needs a separate data migration and verified reconciliation before any cutover. The older host and gateway tools are outside this release.

Check [Workers limits](https://developers.cloudflare.com/workers/platform/limits/), [Durable Objects usage](https://developers.cloudflare.com/durable-objects/platform/pricing/) and [R2 rates](https://developers.cloudflare.com/r2/pricing/) against actual traffic. The design removes the container dependency. Local tests cannot establish the production CPU, request, database or storage budget. The Worker runs on every asset request. Multiple FLACs per song, repeated polling, processor progress and the optional services all contribute to usage.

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

The Terraform tests use a mock provider. The cloud tests use the bundled Worker with Miniflare, test credentials, temporary SQLite and R2, simulated private catalogs, and a CLI dry run. For an integrated Mac test, run `./setup.sh` once on a fresh machine, install the local Whisper Turbo model with `tools/transcribe-setup.sh` if needed, then run `make test-native`. This also processes a generated tone with a supplied timed line and checks lossless reconstruction and authenticated playback of both Opus tiers and all four compatibility tracks. It uses CPU and temporary files. No live catalog or desktop database is required.

For an optional Chromium check, install Playwright separately with its browser, set `PLAYWRIGHT` to its absolute module path and run `(cd infra/cloudflare && node --test ui-smoke.mjs)` after building. It uses the web bundle, a virtual passkey and local API dispatch to verify registration and chunked import. Static page requests stay local.

### Track Library usage

After `make cloud-build`, run `(cd infra/cloudflare && node --test readCosts.test.mjs listCache.test.mjs)` for SQLite read counts and cache invalidation checks. The local fixture counts rows on consumed SQL cursors, including rows filtered out by SQLite. It covers warm queue polls and a processor waking the object after a restart. Run `node --test web/test/{libraryPoll,accountSync,songDetails}.test.mjs` to check the hosted polling cadence, browser reuse and account isolation.

In Cloudflare Analytics, filter both `durableObjectsPeriodicGroups` and `durableObjectsInvocationsAdaptiveGroups` to the `pjevo_Library` namespace. Compare sums of rows read, rows written and requests over the same complete UTC intervals. Separate deployments, active backfills, idle periods and outages. Worker log counts can identify frequent routes but do not attribute individual SQLite reads.

SQLite is authoritative. Use `DB.put` and `DB.del` for cached scopes and invalidate affected lists after any bulk SQL change. Publish new recording versions through `publishVersion` to invalidate the drained Opus backlog marker immediately. The marker also expires after 15 minutes and is ignored across revisions. Checks for live sessions and playback grants run on each protected media request, including conditional requests.

Hosted clients opt in when health advertises `snapshotVersion: 1`. The first `GET /api/library` returns the projected song list, request history, health and a revision. Subsequent requests send `X-Pjevo-Library`. The server compares only against that authenticated session’s last two revisions. A patch includes whole changed songs and, on membership or sort changes, their new ID order. A miss returns a complete list and history. Each browser requests health again every 12 seconds while polling. Same-session tabs may reuse a matching poll less than 350 ms old. The separate `GET /api/account/sync` reads current balance, preferences and playlists every 15 seconds while visible. Existing routes stay available for older clients.

The Library retains up to eight session projections and four million serialized characters combined. Invalidate those projections when adding new sources of song or request data. Queue and worker deadlines also expire the projection without a write. Provider caches expire after 60 seconds and exclude pasted links and personalized results. Media caches hold file descriptors and section indexes only. Never include a grant, balance or session decision in a reusable response.

## Production settings

Only [Production](../.github/workflows/production.yml) releases the application. Each push to main checks out the triggering SHA, runs the mock Terraform plans and tests the actual production bundle before reading deployment credentials. The job checks that main is still current. Production runs serialize without interrupting an apply. A manual run on main also releases the latest commit, for example after a credential change. Re-run a failed job to retry the same release. Revert on main to roll back code. Database and bucket contents are independent of code rollback.

The GitHub environment `production` must allow only the main branch. Keep these environment settings out of source and out of pull request jobs.

| Setting | Purpose |
| --- | --- |
| Variables `CLOUDFLARE_ACCOUNT_ID`, `CLOUDFLARE_ZONE_ID` | Exact owner and zone of pjevo.com |
| Secret `CLOUDFLARE_API_TOKEN` | Workers Scripts write and R2 Storage Metadata read on the target account, DNS and Workers Routes read on the target zone |
| Secrets `STATE_ACCESS_KEY_ID`, `STATE_SECRET_ACCESS_KEY` | R2 object read and write confined to the core state bucket |
| Secret `PROCESSORS` | JSON map of processor IDs to distinct lowercase hex tokens |
| Secret `PROVIDER_SERVICES` | External non-secret routing JSON, kept private even in build logs. Use an explicit empty object for uploads only |
| Secret `PROVIDER_TOKENS` | JSON map with one separate 32–128 character URL-safe bearer credential per enabled service. Omit for uploads only |

For a fresh installation generate credentials once outside the checkout with `python3 infra/cloudflare/credentials.py https://pjevo.com "$HOME/.config/pjevo/core"`. Transfer individual fields to GitHub over stdin and give the Mac only its token. Retain the protected originals. The exact origin is fixed. The default grants no reviewer permissions.

## MusicBrainz metadata

The hosted library checks existing and newly prepared songs in the background. The Durable Object sends only titles, artists, an optional duration range and recording or release IDs to MusicBrainz. Its scheduler shares a rate limit between automatic matching and reviewer searches. The Worker never forwards session data or provider credentials to MusicBrainz.

Set the optional production variable `PJEVO_MUSICBRAINZ=0` before building to disable external metadata lookups. Local browsing, stored matches and reviewer edits remain available. On the first authenticated visit after enabling lookups the Worker queues ready songs from the existing library.

The optional production secret `PJEVO_REVIEWER_ID` identifies the registered reviewer by the 32-character ID in Account → Profile. Only that account may correct shared metadata. This is the existing full reviewer role, including library administration and unlimited credits. Leave it unset to grant no reviewer privileges.

## Terraform release

For the initial installation the core release token also needs R2 Storage write to create the buckets and lifecycle policy. Replace that permission with R2 Storage Metadata read after provisioning. Keep the bucket-specific S3 keys separate from the release token.

On the first push only, set the environment variable `BOOTSTRAP_STATE=true` in GitHub after checking DNS, Workers, subscriptions and storage. The runner creates the two private state buckets with [Terraform](state/main.tf), migrates the infrastructure state to R2, then initializes the app state under a separate key. Clear the variable after initialization. Both roots use S3 native lock files. Service credentials have their own bucket. Never discard an existing state file or force-unlock while a job is active. If bootstrap is interrupted before migration, inspect both buckets and reconcile ownership via a reviewed recovery workflow before retrying.

[Production checks](production.py) reject unexpected changes to existing storage and domains. Terraform applies a saved plan, invoking the pinned CLI for the tested Worker, Static Assets, service bindings and SQLite Durable Object. The custom domain depends on a successful release. Each root must produce an empty follow-up plan. [HTTPS checks](cloudflare/verify-live.mjs) verify public access to the app and health endpoint, the exact revision, catalog discovery and matching asset bytes. They also check that the account and processor endpoints reject anonymous requests without a browser password prompt. Plans, provider output, runtime secrets and generated configuration stay on the ephemeral runner. Do not upload them as artifacts.

## Private catalog services

Deploy and verify each service independently before enabling its binding. Disable workers.dev, version URLs, custom domains and public routes. Use the named `Catalog` entrypoint in the same account. See the [provider contract](../PROVIDERS.md#private-provider-v1). Supply the routing map from `~/.config/pjevo/registry.json` through the protected environment. Keep its IDs, names and operator configuration outside this repository. A registry change requires a new release. No external HTTP fallback is enabled.

## Connect the Mac

Run from the repo root after installing the models. Allow outbound HTTPS and WebSocket traffic to the production hostname on port 443. Provide at least 3 GiB of free temporary space and additional space for long jobs.

```sh
export PJEVO_WORKER_URL=https://pjevo.com
export PJEVO_WORKER_ID=mac
export PJEVO_WORKER_TOKEN_FILE="$HOME/.config/pjevo/core/mac.token"
make remote-worker
```

The agent connects to `/processor/v2/events` for wakeups, also checks once per minute and claims one job at a time. Every download, progress report and output checks the worker ID and current attempt. The lease lasts two minutes and renews every 25 seconds. Each extra machine needs its own ID and independent random token in `PROCESSORS`. Rotate or revoke credentials by releasing the updated secret. The earlier `/processor/v1` gateway remains available separately with `make legacy-remote-worker`.

Install `workers/scratch.py` and `workers/rollout.py` alongside `workers/native.py` and `workers/remote.py`. Each attempt holds an exclusive file lock in its private temporary directory. Processing releases the local source and intermediate audio as their consumers finish, then removes the workspace on completion, failure or cancellation. Before claiming work, the agent and Opus backfill reclaim interrupted attempts with a valid marker and no live lock. This runs before the 3 GiB agent and 6 GiB backfill free-space checks. Keep `TMPDIR` stable across restarts. Unmarked directories from older installations, compiled model caches and active jobs are left alone.

### Standalone Mac updates

The agent in `~/Library/Application Support/Pjevo Processor` retires rollback copies after the service accepts its first completed job. For each update, create a private (0700) `backups/before-<target>` directory, where `<target>` is the first 12 hex digits of the new commit. Copy the old `REVISION` and replaced Python files under `workers/` and `tools/` into it, preserving their relative paths. Install the new code, write its full commit hash to `REVISION` and restart the idle agent. A failed or deferred job leaves the rollback chain intact.

Provider updates have an independent check. Keep each version under `providers/<id>/<full commit hash>/` and save the old command configuration as `backups/before-provider-<target>/acquisition.json` before switching one provider. After a successful job using that provider, the agent records its revision in `.last-good` and removes proven predecessors and their command backups. A staged version with no record of use is left alone. Another active agent or a changed revision or configuration defers cleanup. Source checkouts never run this cleanup.

Keep `tools/instrumental.py` with the other model helpers when updating a standalone Mac processor. The agent checks recordings without lyric evidence after separation. When the request queue is empty, updated agents can also classify older recordings that have no lyrics. These checks read only the original, lead and backing FLACs under a short lease. They preserve the audio, version IDs, credit balances and play history. A concurrent edit invalidates the check.

### Adaptive Opus delivery

Install `workers/opus.py` with `workers/native.py`. Use the locked Python environment and FFmpeg with `libopus`. An updated processor advertises `opus: 1` when claiming work. It automatically encodes published recordings, including older songs and new repairs, when foreground work is unavailable. The processor uses retained masters or reproduces them from verified source checksums. Publication checks the lease, version, both pack indexes, sizes and Opus headers together. A failed job leaves the FLAC version playable and stops retrying after three attempts on that version.

For a large migration, run `nice -n 10 python -B -m workers.backfill` in the same configured processor environment. It claims only Opus work, allows foreground imports to continue and exits when no more jobs are available. The service limits the machine to two simultaneous Opus leases. Rerunning skips published packs.

The authenticated processor endpoint `GET /processor/v2/opus/status` gives aggregate counts. Include `X-Pjevo-Since` with a Unix timestamp in milliseconds to check Opus coverage for recently completed songs and see how many foreground jobs are queued or processing. `remaining` includes in-flight and exhausted attempts. `bytes` counts all published low and high packs for active versions. The nested `karaoke` sums compare one full listen to each encoded preset with the same recordings’ backing and instrumental FLACs. See [audio delivery](audio-delivery.md) for quality selection and limitations.

### Opus publication, verification and retirement

Deploy the Worker and player before upgrading the standalone processor. Install `workers/native.py`, `workers/opus.py`, `workers/compact.py` and `workers/backfill.py` together with the existing models, FFmpeg and locked environment. The processor advertises `compact: 3`, `cpuRecovery: 1` and `opusRecovery: 1`. Each new pair of Opus packs queues a check of the source and masters. Normal preparation produces neither an MP3 fallback nor a reviewer recording.

1. For an existing library, finish the active backfill and run `python -B -m workers.backfill --historical` for inactive versions. Submit `{"compact":3}` to the authenticated processor endpoint `POST /processor/v2/compact/seed`. The normal agent handles this queue after foreground work. Optionally run `nice -n 10 python -B -m workers.backfill --opus-only` for two more consumers.
2. Check `GET /processor/v2/compact/status`. Verify that `opusOnly` matches `versions` and the queue has drained without failures. A version with missing checksums or a failed verification must keep its old files. Reseed after concurrent edits if needed. The `compact` count tracks versions still holding MP3s. The legacy `compact/retire` operation requires an existing verified reviewer copy. Complete any older MP3 migration before retiring reviewer files.
3. Exercise playback and review with the deployed assets, including both qualities, a forced native decoder failure, the unmodified recording, a corrected mix and a seek. Test an offline restoration. Before removing stored media, verify that all recovery and playback objects exist.

For an individual damaged or missing pack, run `python -B -m workers.backfill --rebuild VERSION` in the configured processor environment with the 32-character version ID. Recovery uses the saved CPU separator setting for legacy masters. Preserve the model weights, codec versions and processor build. Changed output hashes stop recovery before publication. Corrected or irreproducible tracks remain stored losslessly.

### Temporary reviewer recordings

A first pending report schedules one separate job per song. The agent calls `POST /processor/v2/recording/claim` with `{"recording":1}` and can prepare a reference during an import or repair. The Worker verifies the original checksums, duration, Opus layout and readback. The job publishes only while a report still needs the file. A reviewer already listening to a mix can continue as the recording becomes available.

- Use the authenticated `GET /processor/v2/recording/status` to check the number of pending songs, verified references, jobs and scheduled removals. When preparation is complete, `ready` should equal `pending`. A failure leaves the retained audio unchanged. After resolving the cause, submit `{"recording":1}` to `POST /processor/v2/recording/seed` to requeue missing or exhausted jobs for pending reports.
- To regenerate one damaged reference for an open report, run `python -B -m workers.backfill --rebuild-recording VERSION`. The prior generation remains available until the replacement passes verification. Songs with no pending reports do not qualify for this command.
- For libraries that previously stored a reference for every song, check pending coverage and recovery before submitting `{"recording":1,"retire":"unused"}` to `POST /processor/v2/recording/retire`. Each page checks up to eight songs. Pass the returned `after` value in the next request until `done` is true. Investigate unsafe or busy entries separately. Repeating a sweep preserves files that are in use or already scheduled.
- New reviews need no sweep. The last decision schedules release after one hour. Reopening cancels it. The scheduler rechecks the pending reports and the generation at expiry. Verify the resulting R2 inventory, the source and master checksums, and the remaining pending references.

### Lossless Opus pack migration

Deploy the Worker and player first. Install the matching `workers/opus.py`, `workers/native.py` and `workers/repack.py` in the standalone processor. New encodes use the compact Ogg layout. Existing packs remain playable and require an explicit migration.

Run `nice -n 10 python -B -m workers.repack --limit 1` in the configured processor environment. Verify both qualities, an authorized old range and a new range, then use `nice -n 10 python -B -m workers.repack --jobs 2` to finish. Reruns skip completed generations. Review busy or skipped counts and rerun after competing work finishes. A failed transfer or comparison leaves the published generation intact. Temporary uploads expire automatically.

The processor compares encoded packets and sample timing, then reads each new upload back and verifies the hashes. Historical versions can share a current pack only when the same song's recovery records, retained inputs and both tiers agree. A transaction checks the lease, ownership, active version and generation again. Each version retains its own URL. Superseded URLs retain the usual access checks for one hour, after which the garbage queue can remove the old objects. Output byte savings count only published replacements and exclude temporary storage during this grace period.

### Hardware acceleration for a background Mac processor

On Apple silicon, keep the LaunchAgent's `ProcessType` set to `Background` and set `PJEVO_ACCELERATOR`, `PJEVO_SINGER_DEVICE` and `PJEVO_WHISPER_DEVICE` to `auto`. This lets the separator and singer models use Core ML and Whisper use Metal, with CPU fallback. The explicit CPU settings in the integration tests are for those tests only.

For an existing `com.pjevo.processor` background LaunchAgent, run the following from the repository root. The [configuration helper](mac_acceleration.py) updates only those three environment settings. Wait for the processor to finish its current job before reloading it. Interrupting a job can make it start over after its lease expires.

```sh
python3 infra/mac_acceleration.py
domain="gui/$(id -u)"
launchctl bootout "$domain/com.pjevo.processor"
launchctl bootstrap "$domain" "$HOME/Library/LaunchAgents/com.pjevo.processor.plist"
launchctl print "$domain/com.pjevo.processor" | grep -E 'PJEVO_(ACCELERATOR|SINGER_DEVICE|WHISPER_DEVICE) =>'
```

Check for three `auto` values. During a recording, the separator can cache both compiled models under `$PJEVO_MODELS/.pjevo-coreml`. The processor's standard error log reports `pjevo-device parts coreml` and `pjevo-device whisper mps` when those models run. Check for any subsequent CPU fallback messages.

### Processor audio providers

Install the provider on a trusted processor before enabling processor delivery in its hosted manifest. The agent reads `~/.config/pjevo/acquisition.json` or `PJEVO_ACQUISITION_CONFIG` at startup. Keep this regular file owner-only (mode 0600) outside both source control and the hosted registry. Each key is a provider ID and each value is a fixed local argument list. For example, an operator might install the following configuration.

```json
{"studio": ["/opt/studio/bin/acquire", "/etc/studio/approved.json"]}
```

Only install trusted commands. They run as the processor user with a temporary working directory, a limited environment and no shell. No commands or paths are accepted from the service. The helper receives a single JSON object on stdin with `protocolVersion` 1, an unscoped `externalId` and a `surface` of `music` or `video`. It must check local permission for that exact ID. Return [audio frames](../PROVIDERS.md#private-provider-v1) on stdout with integer progress, matching ID, `meta.vcodec` set to `none`, and exactly the declared bytes. Return a single error frame for a refusal. Exit cleanly after the response. The agent enforces 16 KiB per frame, 128 frames, 150 MiB and a four-minute helper timeout.

Processors advertise installed IDs on claim. A matching processor downloads and decodes once, uploads the verified source to private R2 under its lease, then processes the local copy. Subsequent attempts can use the stored source on any processor. A missing processor leaves the job queued. The `denied` and `unavailable` errors release the hold without substituting a different recording. The `rate_limited` error defers acquisition for the provider. Other failures use the normal retry budget. Existing upload, repair and service-streamed jobs need no helper.

### Text searches on a paired processor

The hosted build selects a trusted processor ID with `PJEVO_SEARCH_PROCESSOR`.
On that machine, `~/.config/pjevo/search.json` or `PJEVO_SEARCH_CONFIG`
uses the owner-only file and fixed argument format above. Install a separate
metadata command per provider. The processor advertises up to nine IDs on
its existing outbound connection. Only registered processor-delivered catalogs
can use it. It receives the query and surface without any account information.
Links, suggestions and chart requests stay on the service.

The command reads one JSON line with `protocolVersion` 1, `q` and `surface`.
Return one JSON line up to 64 KiB with `items` (up to 18 recording objects)
or `retryAfter` in seconds. Up to four commands run concurrently with a 4.5 second
deadline. The service handles disconnected processors, invalid replies and
timeouts. Rate limits pause both paths. Diagnostics omit queries and results.

### Wrong-language reports

Install the matching `workers/native.py`, `workers/acquisition.py` and
`tools/repair.py` together. Only agents advertising `languageRepair: 1` claim
language corrections. These re-transcribe the stored vocals in the requested
language and keep the result marked as a draft. Verified and edited words
are protected. To retry an unchanged legacy word report once, an authenticated
processor may POST only its `job` ID to `/processor/v2/repair/retry-language`.
The original report must still be pending against the current draft and
explicitly name the intended language. The retry leaves review and credits alone.

## Storage and recovery

- Source audio is limited to 150 MiB and recordings to 20 minutes. Browser uploads and agent outputs use checksummed chunks up to 8 MiB each. Catalog sources stream directly to R2. Private object names are opaque under `audio/`. The database tracks pending chunks for cleanup after a day. Active files are removed from that cleanup set during publication.
- The scheduler keeps a single credit hold per accepted recording. Rate limits defer the affected operation. An expired model lease starts a fresh attempt with saved source audio. Terminal failure releases the hold. A stale attempt cannot publish a mix. The Mac can sleep while the cloud continues to serve published recordings.
- The Durable Object holds metadata and version references. R2 holds media bytes. Keep independent backups of both before changing storage, identity or retention. Keep the Worker name, class, object name and bucket stable across updates. A bucket alone cannot restore the account database or queue.
