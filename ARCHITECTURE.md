# Pjevo monorepo

The browser talks to a single orchestrator. Each processor connects to the orchestrator and takes work when a model is needed.

| Component | Owner | Run locally |
| --- | --- | --- |
| [Web](web/) | React, Vite, Web Audio mixing, lyrics and microphone controls in the browser | `make web` |
| [Orchestrator](server/) | Rust/Axum, API, library, priority, retries, downloads, FFmpeg, validation and publishing | `make orchestrator` |
| [Mac processor](workers/processor.py) | Runs the [Rust separator](separator/) and [Python models](tools/model_worker.py) for separation, vocal parts, transcription, alignment and repairs | `make worker` |

The orchestrator uses an optional [plugin registry](PROVIDERS.md) to discover independent recording services. Operators control endpoints, priority, namespaces and credentials. Manifests advertise capabilities, public link hosts and optional curated playlist mappings. Search runs across eligible catalogs. Each catalog owns its recording IDs, and only trusted mirrors share a namespace. A lyrics plugin can match metadata without seeing another service’s IDs. The orchestrator validates streams and owns the audio, timed lyrics, account holds and retry state. Model workers can process a supplied catalog sheet offline. File imports work without plugins.

An alternative browser catalog supports discovery and artwork only. In this mode the browser queries the configured catalog directly and sends a user-selected audio file to Pjevo for processing.

## Run on one Mac

Run `./setup.sh` once for a fresh checkout. The three targets above run in separate terminals at the repository root. Start the orchestrator and worker in either order. The worker waits for the orchestrator and reconnects after a restart. Start Vite for live editing at [127.0.0.1:5173](http://127.0.0.1:5173). Its proxy expects the default API port 4787.

The orchestrator also serves the static client from `web/dist` at [127.0.0.1:4787](http://127.0.0.1:4787). Rebuild that client with `make build-web`. The client uses same-origin `/api` and `/media` paths. It requires no server-side rendering or worker credentials.

The usual `./run.sh` and desktop launcher still start the embedded model pool. Only one orchestrator may open a library. To run the separate processes alongside an existing installation, use a different data directory and port, then open the static client on that port.

```sh
# Terminal 1
PJEVO_DATA=.runtime/sandbox PORT=4788 make orchestrator

# Terminal 2
PJEVO_DATA=.runtime/sandbox make worker
```

Set the same model paths, language and offline settings for both terminals. Use a short private data path because macOS limits Unix socket path lengths. Keep `PJEVO_WORKER_IDLE_SECONDS` positive in attached mode.

## Local processing contract

- Only the orchestrator opens SQLite, chooses the next job, validates results and commits library changes. Both processes run under the same trusted macOS account and can access the same recording files.
- One connection per capability uses private Unix sockets under `$PJEVO_DATA/.processor/`. The agent connects outbound. The orchestrator sends a versioned greeting when work exists and waits for `pjevo-ready`. Each connection accepts one job at a time using the existing [split](separator/src/protocol.rs) or [model](tools/model_worker.py) protocol. Progress and the final reply travel on that connection.
- A disconnected idle session is replaced before the next dispatch. Losing an active worker can fail the current operation. Retry a failed song from Requests. Stop the orchestrator first for a planned update so its normal checkpoint handling runs.
- `GET /api/health` includes `modelWorkers.mode` and per-role status and counters. A waiting role has a job but no processor session. No model job deadline runs while waiting for the initial separation worker.
- `make test-worker` runs the real separator on generated audio with a temporary library and loopback port. It exercises delayed connection, model reuse, singer analysis, repair and worker reconnection. It uses CPU and disables remote providers.

## Run across machines

The [Cloudflare deployment guide](infra/README.md) covers the hosted web client, orchestrator and private storage. Use `make remote-worker` on the Mac after enrollment. Desktop mode and single-host attached mode remain available.

- The Cloudflare Worker serves the compiled client and authenticates a private preview. A single named Durable Object directs API, media and model traffic to one Linux container. Rust owns scheduling, SQLite, accounts and access checks. The browser never receives a model credential.
- The [gateway](server/gateway.py) bridges the existing Unix sockets to four authenticated outbound WebSockets. The [Mac client](workers/remote.py) runs fixed model commands on disposable files. Neither side sends filesystem paths or arbitrary commands. Each transfer has a new attempt ID, a role-specific file list, bounded chunks and checksums. Only fully received results are submitted to Rust.
- The [storage service](infra/host/storage.py) uses a private R2 binding through the container's outbound HTTP handler. It stores source recordings and FLACs in immutable chunks with an atomic SQLite and metadata checkpoint. Cold audio is restored before playback, local decoding or inference. Only the container's own processes can request hydration.
- `make test-remote` exercises authentication, transport validation, interrupted transfers and an isolated CPU run. `make test-cloud` builds the actual deployment, runs the local edge and storage tests and checks account recovery in a network-isolated Linux container.
