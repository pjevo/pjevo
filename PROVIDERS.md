# Recording providers

Pjevo handles accounts, credits, the durable queue, audio storage and karaoke processing. An optional provider can supply search results, artwork, audio and synced lyrics. The app builds and runs without a provider. The browser never receives an acquisition credential.

| Configuration | Mode in GET /api/health | User flow |
| --- | --- | --- |
| `PJEVO_PROVIDER_API` and a private token | `service` | Search or paste a link, then select **Request** once |
| `PJEVO_PROVIDER_ORIGIN` only | `remote` | Search a compatible browser catalog and attach your own audio |
| Neither setting, or `PJEVO_OFFLINE=1` | `disabled` | Browse the library, use local recommendations and import recordings |

The two provider settings are mutually exclusive. The optional public app address `PJEVO_PUBLIC_ORIGIN` and any HTTPS provider addresses must be canonical origins on separate hosts, with no trailing slash, path or credentials. The server validates configuration before opening the library. Existing songs, audio and lyrics stay in the same library. Before upgrading a connected desktop, configure the service below or let pending acquisitions finish first.

## Local one-click setup

Build [Pjevo](README.md#install-from-source) and install a service implementing the [private provider protocol](#private-provider-v1). The provider runs independently and is not included in this repository. For a local setup, create a shared secret once and keep it outside both checkouts.

```sh
mkdir -p "$HOME/.config/pjevo"
(umask 077; set -C; python3 -c 'import secrets; print(secrets.token_urlsafe(32))' > "$HOME/.config/pjevo/provider.token")
```

In a separate terminal, configure the service to accept the token as a bearer credential. Start the service using its own launcher on `127.0.0.1:4792` or substitute its actual port below. A Python provider with a `tools/service.py` entry point might use the following commands in its own checkout.

```sh
export PJEVO_PROVIDER_TOKEN="$(cat "$HOME/.config/pjevo/provider.token")"
.venv/bin/python -B tools/service.py
```

In the Pjevo checkout, start the app with the same token. If the service supports public recording links, configure [catalog links](#catalog-links) before starting Pjevo.

```sh
curl -fsS http://127.0.0.1:4792/health
export PJEVO_PROVIDER_API=http://127.0.0.1:4792
export PJEVO_PROVIDER_TOKEN="$(cat "$HOME/.config/pjevo/provider.token")"
./run.sh
```

### Catalog links

Set `PJEVO_PROVIDER_PROFILE` to the path of a JSON file outside the repository. The profile describes the public hosts for song links. Keep the provider API address and credentials separate. The following example uses reserved domain names for testing.

```json
{"domain":"catalog.example","shortDomain":"short.example"}
```

```sh
export PJEVO_PROVIDER_PROFILE="$HOME/.config/pjevo/profile.json"
```

Use lowercase domain names without a scheme, port or path. The short domain is optional. Pjevo uses the example domains when there is no profile. The app shares link settings with the browser through `GET /api/health`. The catalog cannot override the hosts in its search results.

For example, `https://music.catalog.example/watch?v=example0001` selects a song and `https://www.catalog.example/watch?v=example0001` selects a video. Both identify the same recording. The server validates links and sends only the recording ID and surface to the private provider.

### Persistent desktop configuration

When the default desktop library has a local provider configured, `./run.sh` reads `$HOME/.config/pjevo/profile.json` if present, even in offline mode. An explicit `PJEVO_PROVIDER_PROFILE` path or `PJEVO_PROVIDER_PROFILE_JSON` value takes precedence. Set only one. Direct server invocations need an explicit setting.

An older provider can supply a `wire` object alongside the domains. This maps its recording fields and surface names to the public API. The following example illustrates the expected keys with a fictional provider.

```json
{
  "domain": "catalog.example",
  "wire": {
    "idField": "clipId",
    "requestedField": "requestedClipId",
    "sourceField": "clipSource",
    "limitedField": "clipLimited",
    "videoSurface": "clips",
    "musicSurface": "tracks",
    "musicLimit": "tracks",
    "musicLabel": "Example Music",
    "videoLabel": "Example Video"
  }
}
```

Back up an older library before upgrading. Use the profile from its original provider on first startup. Pjevo checks each linked recording against its indexed ID and migrates metadata, request aliases, credits and retry state in a transaction. Missing or conflicting mappings stop the migration. Keep the profile for subsequent requests and cache compatibility. Restore the backup before returning to an older binary.

For the default local library, the launcher can read the endpoint from `.runtime/provider/api` and the shared token from `.runtime/provider/token`. Keep that directory private (0700) and both files owner-only (0600). If you install a trusted executable at `.runtime/provider/ensure`, the launcher runs it before the app to start or verify the independent service. It must exit successfully for the app to start. The executable receives the two provider environment variables. The service runs independently and can stay up through app restarts.

An explicit provider API or browser origin, a different library path, hosted mode or offline mode bypasses this desktop configuration. `./run.sh --check` checks the installation without starting the provider.

### Requesting a song

Use a recording you have permission to retrieve and process. In Explore or Search, press **Request**. The song joins the play queue immediately. The server can finish the job after the browser closes. The service streams download progress and the original audio-only bytes. Pjevo checks the identity, type and length before saving the recording. It decodes the recording and checks its duration, then looks up timed lyrics while preparing the vocals. Matched catalog and LRCLIB timings take precedence over a generated draft. A supplied LRC or a manual edit stays protected. Without a verified match the existing local transcription setting applies. The idle catalog pass can upgrade drafts later.

With accounts enabled, one transaction reserves 10 credits when the server schedules a new acquisition. Repeating the request for the same recording reuses the job. A successful job spends the reservation, a rate limit keeps it pending, and a terminal failure releases it. Pjevo can reuse an existing source on retry. If the recording is unavailable, the user can attach a local file instead.

For hosted use, run the provider independently behind HTTPS and follow [the private Cloudflare connection instructions](infra/README.md#one-click-requests). The Worker supplies the token. The app container has a private relay and no general internet access. Leave `PJEVO_PROVIDER_ORIGIN` unset for this setup. No token belongs in frontend variables, Terraform or model worker configuration.

## Private provider v1

The example setup uses an unauthenticated `GET /health` for a readiness check. Pjevo calls the endpoints below with bearer authentication and JSON POST bodies up to 16 KiB. It sends a search query or recording identifiers and lookup metadata. The provider receives no Pjevo cookies, account identifiers, uploaded audio, report notes or callback URLs. `surface` selects `music` or `video`.

| Endpoint | Input | Result |
| --- | --- | --- |
| `/v1/search` | `q`, `surface` | Up to 150 query characters, or `__pjevo_global_top__` for charts. Returns recording rows |
| `/v1/resolve` | `externalId`, `surface` | Matching recording row in an array |
| `/v1/suggestions` | `externalId` if known, `title`, `artist` | Array of related recordings |
| `/v1/alternates` | `externalId`, `catalogSource`, `title`, `artist`, `duration`, `cooldowns` | Object with a `candidates` array of matching alternatives |
| `/v1/artwork` | `externalId` | Image bytes served through the app origin |
| `/v1/audio` | `externalId`, `surface`, `alternate` | Progress frames followed by a metadata frame and up to 150 MiB of audio |
| `/v1/lyrics` | `externalId`, `title`, `album`, `artist`, `duration`, `cooldowns` | Synced lines and credit, optional plain context or a no-match result |

Search and resolution return arrays of recording rows. A row contains an 11-character `externalId` using letters, digits, underscores or hyphens, plus `title` and `artist`. Optional fields include `duration` in seconds, `viewCount` and `countKind` (`plays` or `views`). Set `catalogSource` to `video` for video alternatives and omit it for songs. When an alternate succeeds, Pjevo retains the original ID as `requestedExternalId` for future lookups.

The audio response consists of LF-terminated JSON frames. After zero or more `{"progress":42}` frames the service sends a single `{"externalId":"abcdefghijk","size":12345,"meta":{"vcodec":"none","ext":"webm"}}` frame followed by exactly that many raw bytes. A terminal error frame contains `error` with `unavailable`, `rate_limited` or `failed` and no audio. HTTP 429 or a rate limit frame can carry a retry delay. A busy service, network error or invalid transfer never triggers an alternate recording search.

For a matched lyric sheet, return `lyrics` as an ordered array of lines with `start`, `end` and `text`, plus a `credit` identifying the source. Times are in seconds and cannot exceed the recording duration. For example, a short timed result could be

```json
{"lyrics":[{"start":1.5,"end":3.0,"text":"First line"}],"credit":"Music catalog · Source: Example"}
```

See the [pipeline tests](tools/pipeline_test.py) for working examples of metadata, rate limits and audio transfer.

A browser-only catalog has a different protocol. It cannot provide automatic audio acquisition.

## Browser catalog v1

The browser catalog supports music and video discovery without a private API token. The browser sends no Pjevo credentials, referrer or provider key. Serve JSON and artwork with CORS enabled for the Pjevo origin. Do not redirect API calls. Keep upstream secrets inside the provider.

`GET /v1/manifest` advertises supported operations and surfaces. A minimal example is

```json
{
  "protocolVersion": 1,
  "id": "example",
  "name": "Example catalog",
  "capabilities": ["search", "resolve", "charts"],
  "surfaces": ["music", "video"]
}
```

| Request | Input |
| --- | --- |
| `GET /v1/search` | `q` and `surface` |
| `GET /v1/resolve` | `url` containing a single canonical video link |
| `GET /v1/charts` | `surface=music` |

Return an array or an object containing `items`. Resolution can also return one item. The browser checks that a resolved item matches the requested video ID. Example response

```json
{
  "items": [{
    "externalId": "example0001",
    "surface": "music",
    "title": "Sample song",
    "artist": "Sample artist",
    "duration": 215,
    "viewCount": 12000,
    "countKind": "plays"
  }]
}
```

The current ID format is an 11-character video ID. Duration is in seconds. Optional `cover` URLs must use the catalog's HTTPS origin. Each JSON response is limited to 512 KiB after decompression. One 15-second deadline covers manifest and lookup. The browser retains up to 100 distinct results. Unsupported capabilities and lookup errors never trigger a desktop search.

**Attach audio** opens a file picker. Cancelling leaves the library and wallet unchanged. The browser submits a recording to Pjevo through `POST /api/import` with `file`, `title`, `artist` and either `catalogLink` or an existing `requestId`. The catalog receives no audio. The server checks for a concurrent import and reserves request credits in the same transaction that queues the recording. The catalog cannot supply an audio URL. Other identifier systems would need a separate identity adapter.

When processing fails, **Retry** uses the stored recording if it is still available. **Attach audio** lets you replace it or supply a missing recording. A failed job releases its credit hold. A retry reserves credits when the server queues it.

## Internal app contract

- Rust listens on loopback. The trusted proxy sets the exact public Host and `X-Forwarded-Proto: https`. It preserves the browser Origin, Fetch Metadata, cookies, `X-Pjevo-Account`, `X-Pjevo-Play` and Range headers. Writes require the configured Origin. Forward Set-Cookie without caching account or media responses.
- The edge replaces inbound `X-Pjevo-Client-IP` with the verified client address. Hosted account throttling uses it only on a loopback connection. Missing or invalid values fall back to the socket peer.
- `/processor/v1/*` belongs to the gateway. Use `PJEVO_PROCESSOR_MODE=attached` for external processors. The Rust app does not expose worker endpoints.
- With `PJEVO_DATA=/data`, use a consistent SQLite backup of `/data/library.sqlite3`, the durable contents of `/data/songs` and the optional `processing-rates-v1-*.json` files. A fresh container can re-decode from the stored source. Scratch checkpoints depend on local file identities.
- `PJEVO_BLOB_ORIGIN=http://127.0.0.1:4791` enables private restoration. Leave file placeholders at their final paths with original length and FLAC fingerprint headers. The helper receives `POST /hydrate` with JSON such as `{"song":"abc","file":"lead.flac"}`. Only `source` and simple FLAC basenames are eligible. Return 2xx once the file is fully readable, including when already resident. The app waits up to 120 seconds and never follows redirects. The gateway restores persisted FLAC inputs for attached model work.
- Authorized FLAC playback waits for restoration before opening the requested range. A helper failure returns HTTP 503. Keep cover art, metadata and legacy media formats resident.

## Local verification

The pipeline suite runs against a simulated HTTP service. It uses a temporary library, synthetic audio and loopback. Run from Pjevo with a debug server build and FFmpeg on the path.

```sh
source ./env.sh
python -B tools/pipeline_test.py
python -B tools/hosted_test.py
```

Set `PJEVO_TEST_SERVER` to use an isolated binary. The hosted tests use temporary libraries and a loopback storage fixture. The browser test in `web/e2e/hosted-catalog.mjs` uses Playwright, a built web bundle and simulated responses for both origins.

The optional [provider integration test](tools/provider_integration_test.py) expects a Python service with the interfaces used by its test doubles. It exercises the real service handler while replacing upstream calls. Set `PJEVO_TEST_PROVIDER` to the absolute path of that checkout. If the service uses custom field names, point `PJEVO_TEST_PROFILE` at a test profile using the example domains.

```sh
export PJEVO_TEST_PROVIDER=/absolute/path/to/provider
"$PJEVO_TEST_PROVIDER/.venv/bin/python" -B tools/provider_integration_test.py
```
