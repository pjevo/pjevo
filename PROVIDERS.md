# Recording provider registry

Pjevo owns the library, account credits, processing queue and audio pipeline. Plugins run as independent services. The registry lists the services an operator trusts. Each plugin describes what it can do, interprets its own links and translates its upstream data into [the v1 protocol](#private-provider-v1).

| Configuration | Mode in `GET /api/health` | User flow |
| --- | --- | --- |
| `PJEVO_PROVIDERS` file or `PJEVO_PROVIDERS_JSON` | `service` when enabled | Search across catalogs, paste a link or request audio when available |
| `PJEVO_PROVIDER_API` with `PJEVO_PROVIDER_TOKEN` | `service` | Compatibility with a single service using recording IDs |
| `PJEVO_PROVIDER_ORIGIN` | `remote` | Search a browser catalog and attach your own audio |
| No provider or `PJEVO_OFFLINE=1` | `disabled` | Use local songs, recommendations and file imports |

Choose one configuration. The app rejects conflicting settings before opening the library. Offline mode suppresses discovery and requests.

## Local one-click setup

1. Build [Pjevo](README.md#install-from-source). Install the plugin separately and start its service. Give each service a unique random token with 32–128 ASCII letters, digits, underscores or hyphens. For example, create an owner-only file once with the following commands.

   ```sh
   mkdir -p "$HOME/.config/pjevo"
   (umask 077; set -C; python3 -c 'import secrets; print(secrets.token_urlsafe(32))' > "$HOME/.config/pjevo/studio.token")
   ```

2. Save the registry in `~/.config/pjevo/providers.json`. Use the plugin's exact manifest ID, its origin and an absolute token path. The second entry shows how to add a separate lyrics service later. Change its settings and enable it when ready.

   ```json
   {
     "providers": [
       {
         "id": "studio",
         "endpoint": "http://127.0.0.1:4792",
         "priority": 1,
         "tokenFile": "/absolute/path/to/studio.token"
       },
       {
         "id": "songbook",
         "endpoint": "https://lyrics.example.org",
         "enabled": false,
         "tokenEnv": "SONGBOOK_TOKEN"
       }
     ]
   }
   ```

3. Run `./run.sh --check` to validate the installed files and configuration without starting services. Run `./run.sh` and inspect `provider.plugins` in [app health](http://localhost:4787/api/health). Only successfully discovered plugins appear. Pjevo also supports an operator-installed executable at `~/.config/pjevo/ensure-providers` to start or check local services before launch. The registry cannot specify commands.

The launcher automatically uses this file and optional executable for the default desktop library. An explicit provider setting, a different library, hosted mode or offline mode bypasses that lookup. For another installation, point `PJEVO_PROVIDERS` at a file or set `PJEVO_PROVIDERS_JSON` to its JSON contents. The server also supports `pjevo check-providers` with explicit settings.

## Registry rules

- A registry can contain up to 16 entries in 64 KiB. Each ID must be unique. IDs, namespaces and playlist references start with a lowercase ASCII letter, use lowercase letters, digits and internal hyphens and have at most 48 characters.
- Entries default to enabled with priority 100. Lower numbers run first, with file order breaking ties. Valid priorities are 1–65535. Disabled plugins require no credential and receive no traffic.
- Use a separate canonical HTTPS origin without a path, credentials or trailing slash, or `http://127.0.0.1:<port>`. Set exactly one of `tokenFile` or `tokenEnv` on each enabled service. Keep tokens out of source, browser configuration and Terraform. A [hosted gateway](infra/README.md#optional-provider) using private bindings can supply the registry and apply each credential at the edge.
- Restart Pjevo after changing settings or an active manifest. Discovery runs concurrently with a four-second deadline per service. The server retries missing or invalid manifests every 60 seconds. Other plugins and local playback remain available.
- Each plugin owns a namespace, by default its ID. Pjevo stores `namespace~rawId` and sends only the raw ID back to the owner. Set the same `namespace` on trusted mirrors only when they use identical recording IDs. Keep this identity stable across upgrades.
- When migrating a catalog whose existing IDs have no prefix, set `"legacyIds": true` on its entry **before** the first registry launch. Only one entry can designate the unprefixed namespace. Its mirrors inherit that setting. Existing recordings and saved requests keep their IDs.

Search and suggestions query eligible plugins in parallel. Pjevo combines results by priority and removes duplicate recording IDs within a namespace. Audio and artwork stay in the recording's namespace. A compatible mirror can supply audio if the primary fails. A plugin that advertises both `lyrics` and `metadataLyrics` can match other catalogs by title, artist, album and duration without receiving their recording IDs. Set `PJEVO_IMPORT_LYRICS=1` to allow that lookup for local imports without supplied timings.

## Catalog links

Pjevo sends a pasted HTTPS link only to resolvers that advertise its exact hostname. The resolver must return one recording and reject ambiguous input. Pjevo never uses the pasted link as a network destination. To link back to a source, advertise a public HTTPS template per surface with one `{id}` placeholder on an advertised host.

Optional `recordings` map up to 256 curated playlist references to exact raw IDs. Each entry contains `externalId` and an optional `catalogSource` of `music` or `video`. These mappings, names, IDs, capabilities, namespaces, surfaces and public links are visible to clients through app health. The private endpoint, token and token location stay on the server. Without a mapping, the playlist can match a unique local artist and title or offer search or file import.

### Upgrading older libraries

Back up the library and install the new provider before switching the app. Preserve the old catalog's identity with `legacyIds`. A registry-native installation gets its public link settings from the manifest.

An older library may also need a private profile to translate stored fields, credits, aliases and retry data. The default launcher reads `~/.config/pjevo/profile.json` even offline. Direct launches can use `PJEVO_PROVIDER_PROFILE` for the path or `PJEVO_PROVIDER_PROFILE_JSON` for its contents. Use the original provider's profile. Missing or conflicting mappings stop migration. Keep the profile for cache compatibility, and restore the backup before returning to an older binary.

Without a registry, the default desktop launcher can still read the old `.runtime/provider/api` and `.runtime/provider/token` files and run `.runtime/provider/ensure`. Use the registry for link resolution and multiple catalogs.

### Requesting a song

Choose **Request** in Explore or Search for a recording you have permission to retrieve and process. Pjevo adds it to the queue, validates the incoming audio stream and looks for synced lyrics. The job continues after the browser closes. A supplied LRC or a manual edit stays protected. Local transcription can supply a draft if no match exists.

A new billable request reserves 10 credits in the same transaction that schedules acquisition. Repeated submissions reuse the job. Success spends the reservation, a rate limit keeps it pending and a terminal failure releases it. Cooldowns are scoped to a plugin and its operation or reported limit. The user can retry a saved source or attach a local file.

## Private provider v1

Serve `GET /v1/manifest` as JSON with a maximum size of 32 KiB. The desktop client sends no token for discovery. A private gateway can authenticate its internal binding. A music catalog might advertise the following manifest.

```json
{
  "protocolVersion": 1,
  "id": "studio",
  "name": "Studio",
  "transport": "private-post",
  "capabilities": ["search", "resolve", "audio", "lyrics", "artwork"],
  "surfaces": ["music"],
  "domains": ["catalog.example"],
  "links": {"music": "https://catalog.example/tracks/{id}"},
  "recordings": {"sample-1": {"externalId": "track123"}}
}
```

A hosted manifest can add `"audioDelivery": "processor"` alongside the `audio` capability to delegate acquisition of the exact selected recording to an [outbound processor](infra/README.md#processor-audio-providers). Leave it absent for the usual private audio POST. Discovery, artwork, matching and lyrics stay on the service binding. The browser continues to submit a single recording request.

Every operation below uses a bearer-authenticated JSON POST of at most 16 KiB including `"protocolVersion": 1`. Advertise only supported capabilities. The provider receives no Pjevo cookies, account identifiers, uploaded audio, report notes or callback URLs. A surface is either `music` or `video`.

| Endpoint | Input | Result |
| --- | --- | --- |
| `/v1/search` | `q`, `surface` | Up to 150 query characters, or `__pjevo_global_top__` for charts. Returns recording rows |
| `/v1/resolve` | `url` | A single matching recording row in an array |
| `/v1/suggestions` | `externalId` if known, `title`, `artist` | Array of related recordings |
| `/v1/alternates` | `externalId`, `catalogSource`, `title`, `artist`, `duration`, `cooldowns` | Object with a `candidates` array of matching alternatives |
| `/v1/artwork` | `externalId` | Image bytes served through the app origin |
| `/v1/audio` | `externalId`, `surface`, `alternate` | Progress frames followed by a metadata frame and up to 150 MiB of audio |
| `/v1/lyrics` | `externalId` when known, `title`, `album`, `artist`, `duration`, `cooldowns` | Synced lines and credit, optional plain context or a no-match result |

Search and resolution return arrays of recording rows. A row contains an `externalId` of 1–96 ASCII letters, digits, underscores or hyphens, plus `title` and `artist`. Optional fields include `duration` in seconds, `viewCount` and `countKind` (`plays` or `views`). Set `catalogSource` to `video` for video alternatives and omit it for songs. When an alternate succeeds, Pjevo retains the original ID as `requestedExternalId` for future lookups.

Private and browser catalog rows may include `album` (title) and `artists` (an ordered array of up to 16 credited names). Keep `artist` as the display credit for all clients. Use one string per performer or band, including any punctuation within the name. These hints can be supplied independently. Missing or malformed optional fields leave the recording usable.

The audio response consists of LF-terminated JSON frames. After zero or more `{"progress":42}` frames the service sends a single `{"externalId":"abcdefghijk","size":12345,"meta":{"vcodec":"none","ext":"webm"}}` frame followed by exactly that many raw bytes. A terminal error frame contains `error` with `unavailable`, `rate_limited` or `failed` and no audio. HTTP 429 or a rate limit frame can carry a retry delay. A busy service, network error or invalid transfer never triggers an alternate recording search.

For a matched lyric sheet, return `lyrics` as an ordered array of lines with `start`, `end` and `text`, plus a `credit` identifying the source. Times are in seconds and cannot exceed the recording duration. For example, a short timed result could be

```json
{"lyrics":[{"start":1.5,"end":3.0,"text":"First line"}],"credit":"Example"}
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
  "domains": ["catalog.example"],
  "surfaces": ["music", "video"]
}
```

| Request | Input |
| --- | --- |
| `GET /v1/search` | `q` and `surface` |
| `GET /v1/resolve` | `url` containing a single recording link on an advertised domain |
| `GET /v1/charts` | `surface=music` |

Return an array or an object containing `items`. Resolution must return a single item. A sample result follows.

```json
{
  "items": [{
    "externalId": "example0001",
    "surface": "music",
    "title": "Sample song",
    "artist": "Sample artist feat. Guest",
    "artists": ["Sample artist", "Guest"],
    "album": "Sample album",
    "duration": 215,
    "viewCount": 12000,
    "countKind": "plays"
  }]
}
```

Use the same raw ID format as a private catalog. Duration is in seconds. Optional `cover` URLs must use the catalog's HTTPS origin. Each JSON response is limited to 512 KiB after decompression. One 15-second deadline covers manifest and lookup. The browser retains up to 100 distinct results. Unsupported capabilities and lookup errors never trigger a desktop search.

**Attach audio** opens a file picker. Cancelling leaves the library and wallet unchanged. The browser submits a recording to Pjevo through `POST /api/import` with `file`, `title`, `artist` and either `catalogId` with optional `catalogSource` or an existing `requestId`. The catalog receives no audio. The server checks for a concurrent import and reserves request credits in the same transaction that queues the recording. The catalog cannot supply an audio URL.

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
python -B tools/registry_test.py
python -B tools/provider_integration_test.py
python -B tools/pipeline_test.py
python -B tools/hosted_test.py
```

Set `PJEVO_TEST_SERVER` to use an isolated binary. The hosted tests use temporary libraries and a loopback storage fixture. The browser test in `web/e2e/hosted-catalog.mjs` uses Playwright, a built web bundle and simulated responses for both origins.

The [registry tests](tools/registry_test.py) cover routing, priority, namespaces, failure isolation and credential handling. The [hosted request contract](tools/provider_integration_test.py) covers search, resolution, synced lyrics, streamed audio, duplicate requests and wallet accounting. An independent plugin can subclass its `HostedProvider` fixture to run the same checks against a real HTTP handler with simulated upstream calls. Keep that adapter in the plugin repository.
