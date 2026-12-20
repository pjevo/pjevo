# Pjevo setup and development

The default desktop setup runs on your computer without an account, hosted database, API key or Docker. You can connect independent catalogs using the [provider registry](PROVIDERS.md#local-one-click-setup) for one-click requests. See [Accounts](ACCOUNTS.md) and [Hosted setup](infra/README.md) for shared installations.

- [Install from source](#install-from-source) · [Develop and test](#develop-and-test) · [Configuration](#configuration)
- [Back up and restore](#back-up-and-restore) · [Upgrade](#upgrading-an-existing-library) · [Restart](#restart-during-processing)
- [Local components](#what-runs-locally) · [Connected features](#connected-features) · [Request processing](#request-processing)
- [Playback](#playback-and-recommendations) · [Lyrics](#lyric-alignment) · [Vocal parts](#singer-detection) · [Repairs](#repairs) · [Credits](#sources-and-credits)

## Install from source

On a fresh Mac, install the Xcode command line tools, Node.js 22.12 or later with npm, [uv](https://docs.astral.sh/uv/) and curl. Allow several GB of disk space. Setup needs internet access to obtain dependencies, model files and any requested demo tracks. The script can provision Python 3.13 and Rust locally if needed.

```sh
./setup.sh --demo
./run.sh
```

Use `./setup.sh` without `--demo` for an empty starter library or to rebuild without fetching demos. Setup preserves the existing library. Git ignores the default data, backup and runtime directories. Keep custom libraries, credentials and backups out of source control. If you move an existing installation, rebuild it from source and restore the data archive.

Open [the local app](http://127.0.0.1:4787) and follow the [singing guide](GUIDE.md#start-singing). On subsequent launches, double-click [Pjevo.command](Pjevo.command) or run `./run.sh` from the project directory.

The server listens on the loopback interface. Keep it private, as anyone with local access can use the library.

## Develop and test

See [Monorepo architecture](ARCHITECTURE.md) to run the client, orchestrator and Mac worker as separate processes.

Start `./run.sh` and in a second terminal run `./dev.sh`. Open [Vite](http://127.0.0.1:5173) for live UI updates. It proxies the API and media to the local server on port 4787. Use the same port for the same browser queue and preferences. Run `(cd web && npm run build)` to update the default server's client.

To rebuild the Rust components and run tests, run these commands from the project directory in Bash. Restart the server after rebuilding it.

```bash
source ./env.sh
for component in server separator; do
  cargo test --locked --manifest-path "$component/Cargo.toml"
  cargo build --release --locked --manifest-path "$component/Cargo.toml"
done
cargo build --locked --manifest-path server/Cargo.toml
python tools/pipeline_test.py
python tools/registry_test.py
python -B -m unittest discover -s tools -p '*_test.py'
(cd web && node --experimental-strip-types --test test/*.test.mjs)
./run.sh --check
# With the server running
python tools/check.py
```

To test the play queue, artwork colors, entrances and exits, vocal countdown and media controls in desktop Chromium and mobile WebKit, run the following from the project directory. These optional browser tests serve a local build with synthetic songs, silent audio and simulated API responses. They leave the live library and queue untouched.

```bash
cd web
npm run build
npm install --no-save --package-lock=false playwright@1.62.1
npx playwright install chromium webkit
node e2e/language.mjs
node e2e/music-library.mjs
node e2e/music-metadata.mjs
node e2e/nav-resume.mjs
node e2e/mix-sliders.mjs
# Requires ffmpeg on PATH for synthetic FLAC audio.
node e2e/streaming.mjs
node e2e/search-popularity.mjs
node e2e/catalog-requests.mjs
node e2e/priority.mjs
node e2e/queue-sync.mjs
# Requires the debug server binary. Uses an isolated offline library.
node e2e/playlists.mjs
node e2e/queue-players.mjs
node e2e/queue-history.mjs
node e2e/queue-fades.mjs
node e2e/media-controls.mjs
node e2e/cover-accent.mjs
node e2e/motion.mjs
node e2e/count-in.mjs
node e2e/players.mjs
node e2e/suggestions.mjs
SPARSE=1 node e2e/suggestions.mjs
```

Run `node web/e2e/party.mjs` from the repository root with the debug server and production web build. To also check Samsung TV startup, set `CHROMIUM_63` to a Chromium 63 executable. The test runs that browser against the isolated local server and checks for a pairing QR code and matching characters. Changing the user agent alone does not test the older JavaScript parser or cookie defaults.

## Configuration

| Environment variable | Default | Effect |
| --- | --- | --- |
| `PORT` | `4787` | HTTP port on 127.0.0.1 |
| `PJEVO_DATA` | `data` | Private library directory. Each running server needs its own. |
| `PJEVO_PROVIDERS` | automatic for the default desktop library | Path to the private [registry file](PROVIDERS.md#local-one-click-setup) |
| `PJEVO_PROVIDERS_JSON` | unset | Inline registry as an alternative to the file |
| `PJEVO_PROVIDER_API` | unset | Legacy single-service origin |
| `PJEVO_PROVIDER_TOKEN` | unset | Shared secret for the service, held by the edge in hosted mode |
| `PJEVO_PROVIDER_ORIGIN` | unset | Browser-only discovery with manual audio attachment |
| `PJEVO_PROVIDER_PROFILE` | unset | Path to a private [legacy migration profile](PROVIDERS.md#upgrading-older-libraries) |
| `PJEVO_DOWNLOADS` | `2` | Number of concurrent recording downloads, from 1 to 4 |
| `PJEVO_OFFLINE` | `0` | Set to `1` to turn off connected features |
| `PJEVO_ASTRA` | `codex` | Automatic text review for wrong or missing lyrics. Options are `codex`, `api` and `off`. |
| `PJEVO_TRANSCRIBE` | `1` | Set to `0` to skip automatic lyric drafting |
| `PJEVO_WHISPER_LANGUAGE` | automatic | Set a language such as `hr` for Croatian when transcribing or aligning lyrics |
| `PJEVO_MUSICBRAINZ` | `1` | Set to `0` to disable both automatic and manual online metadata lookup |
| `PJEVO_IMPORT_LYRICS` | `0` | Set to `1` for metadata-based lyric lookup on imports without supplied timings |
| `PJEVO_ACCELERATOR` | `auto` | Use Core ML for separation and Metal for Whisper when supported. Set `cpu` to disable both. |
| `PJEVO_SINGER_DEVICE` | `auto` | Set to `cpu` for CPU singer detection while retaining GPU separation. |
| `PJEVO_OVERLAP` | `1` | Set to `0` to finish each song before starting the next separation. |
| `PJEVO_WORKER_IDLE_SECONDS` | `120` | Keep each model worker available for up to 1,800 idle seconds. Set to `0` to launch a fresh process for every job. |
| `PJEVO_WHISPER_DEVICE` | `auto` | Set `cpu` to run only Whisper on CPU and keep Core ML separation enabled. |
| `PJEVO_THREADS` | up to 10 | CPU threads per separation job, limited to available cores |

## Back up and restore

Run `./backup.sh` while the library is idle. It snapshots SQLite, checks for missing audio and verifies a timestamped ZIP in `backups/`. The command also accepts a new ZIP path outside the library. It refuses to overwrite an existing backup. Store a copy somewhere private on a second disk for protection against disk failure. The archive is unencrypted and includes recordings, lyrics, account data, feedback and learned queue preferences. Browser preferences, model weights and software are excluded.

Try a restore outside the project in a new private directory. Replace the example archive name below with your own.

```sh
restore_dir="$(mktemp -d "$HOME/pjevo-restore.XXXXXXXX")"
unzip backups/pjevo-YYYY-MM-DD-HHMMSS.zip -d "$restore_dir"
PJEVO_DATA="$restore_dir/data" PORT=4790 ./run.sh
```

Open [the restored copy](http://127.0.0.1:4790) and check it before retiring an older copy. In another terminal, `PORT=4790 .runtime/env/bin/python tools/check.py` checks the restored media streams and lyric bounds without changing play counts.

## Upgrading an existing library

Pjevo adds matching tables automatically when it opens the library. Back up the library before updating. There is no separate import step. The first background pass can take time on a large library. It skips unfinished songs and songs without a usable title, artist or duration. Open song details for manual lookup or editing in those cases once the song is ready.

To keep one-click requests when upgrading a connected library, follow the [registry migration guide](PROVIDERS.md#upgrading-older-libraries). Preserve the original recording namespace before restarting with pending requests.

Keep the existing `data/` directory and launch with `Pjevo.command` or `./run.sh`. Open the same local address in your usual browser and refresh any open tabs. The app copies saved preferences, queue history and the current tab’s playback position to its new storage keys once. Existing Pjevo settings take precedence.

Use `PJEVO_*` for configuration. The launcher also reads previous `CHORUS_*` settings when the matching Pjevo variable is unset. Update any custom paths that point into a renamed installation, including the separator executable at `separator/target/release/pjevo-split`.

## Restart during processing

After installing a new build, run `./restart.sh` in this directory with the same environment settings, including any custom `PORT` or `PJEVO_DATA`. It checks the installation before stopping the old server, then runs the new server in the foreground. To pause and start separately, use **Control-C** or `./stop.sh`, then `./run.sh` when ready.

Pjevo stops taking new jobs and lets active downloads finish within their existing four-minute timeout. A completed download, decoded recording, saved lyric sheet and request priority survive a restart. On startup Pjevo resumes the pending requests and requeues interrupted repairs. It checks the saved audio before reusing a completed vocal pass or set of separated tracks. A pass that was still running starts again. The first-pass checkpoint temporarily uses about 21 MB per minute of the recording. Keep the data directory intact through the update. A forced shutdown during an unfinished download can still require an explicit retry.

## What runs locally

| Component | Implementation |
| --- | --- |
| Browser | React 19, TypeScript, Vite, Web Audio and bundled fonts. A shared audio clock keeps the mixer and lyrics in sync. A silent, local audio loop helps browsers expose system controls during playback. It contains no recording or microphone input. |
| Server | Rust, Axum and SQLite in [server](server/src). A durable queue shares one separation worker across concurrent downloads, decoding and timed lyric lookups. |
| Audio | FFmpeg decodes the source to 44.1 kHz stereo. The [Rust separator](separator/README.md) runs both MDX-Net models through ONNX Runtime. On Apple silicon it uses Core ML with GPU acceleration when available and falls back to CPU. The server stores losslessly encoded FLAC stems with common headroom. |
| Lead parts | [WeSpeaker ResNet34-LM](https://github.com/wenet-e2e/wespeaker/blob/master/docs/pretrained.md) runs locally via ONNX Runtime with Kaldi filterbanks. [sherpa-onnx](https://github.com/k2-fsa/sherpa-onnx/releases/tag/speaker-recongition-models) distributes the [VoxCeleb](https://mm.kaist.ac.kr/datasets/voxceleb/) model. |
| Lyrics | Imported LRC takes precedence. Whisper large-v3 turbo runs locally through faster-whisper to align existing synced lines or draft missing lyrics from the lead and some backing vocals. |
| Storage | `data/library.sqlite3` holds requests, metadata, lyrics, edits, likes, play history, reports, repair versions and queue choices. `data/songs/` holds recordings, artwork when available and separated tracks. The browser remembers its own upcoming and played songs, chart cache and mixer settings. |

Separation estimates which parts are lead and backing vocals. Doubled voices, choirs, reverb and harmonies can leak into other tracks. Singing recognition can miss or mistime words. Check draft lyrics in the player. A timed lyric sheet generally gives more predictable results.

### Connected features

[MusicBrainz](https://musicbrainz.org/doc/MusicBrainz_API) matching is enabled by default, including for previously imported music. Eligible searches can send a song title, artist name and duration range. Release and recording lookups use MusicBrainz IDs. No audio, lyrics, account identifiers, file paths or provider IDs are needed. To disable these lookups independently of recording providers, set `PJEVO_MUSICBRAINZ=0` before starting Pjevo. Existing metadata, local search and manual edits still work. The public service limits clients to one request a second. Check [commercial access](https://musicbrainz.org/doc/MusicBrainz_API#General_FAQ) before using it commercially.

With [recording providers](PROVIDERS.md) enabled, Pjevo can look up charts, titles, artwork, recording details and related songs. Compatible plugins can receive search terms, their own recording IDs, titles, artists, albums and durations. Only a resolver advertising the exact hostname receives a pasted link. Search terms appear in local URLs and browser history. Home caches chart results in the browser for 24 hours. Choose **Library** to limit search to local songs. Lyric lookup for local imports is opt-in. Plugins receive no queue history, votes, microphone audio or local recordings.

For **Wrong words** and **Missing lyrics** reports on an unedited machine draft, Pjevo looks for a timed catalog replacement first. When a new verified sheet is available, Pjevo preserves the catalog wording. Otherwise GPT-6.3 Astra can check the local proposal against transcribed words and any matching reference text. The check sends lyric text, restricted to nearby lines when you include a timestamp. Audio, microphone input and the report note remain local. The app checks returned edits against the original word count and spelling or transcription evidence. Rate limits defer the full repair. Other online review failures allow the local proposal to proceed.

Automatic text review uses the existing [Codex sign-in](https://developers.openai.com/codex/auth/) by default and can consume your allowance. Set `PJEVO_ASTRA=off` to disable automatic online checks. Set `PJEVO_ASTRA=api` and provide `OPENAI_API_KEY` in the server environment to opt into the separately billed [OpenAI Responses API](https://developers.openai.com/api/docs/quickstart). Keep keys outside the project. Changing this setting requires restarting Pjevo.

**Songs → … → Review with Codex** sends the numbered lyric lines to GPT-6.3 Astra using the [Codex CLI](https://learn.chatgpt.com/docs/non-interactive-mode) and your existing ChatGPT sign-in. Audio stays on the computer. This is a manual review of spelling case, apostrophes and punctuation. The tool checks the words and retains their timing. Preview and accept or discard the suggestions. A review can consume your Codex allowance. Pjevo does not read or store your sign-in token. This manual review requires ChatGPT sign-in even when automatic review uses the API. [ChatGPT and API billing are separate.](https://help.openai.com/en/articles/9039756-managing-billing-for-chatgpt-and-the-api-platform)

To disable **all** connected features, stop the server and run the following. Reload any open app tabs when changing modes.

```sh
PJEVO_OFFLINE=1 ./run.sh
```

In this mode, the server blocks MusicBrainz lookups, online search, remote suggestions, artwork lookups, downloads, plugin lyric lookups and Codex calls. It still accepts song IDs as offline requests. You can import files, separate vocals, generate draft timings, edit lyrics and play songs. Restart with `./run.sh` to re-enable connected features.

## Request processing

After the current song finishes, repairs have first priority. **Process next** gives a waiting import priority over other imports without changing playback order. Then Pjevo takes one eligible song at a time from each active **Up next** queue, starting with the queue served least recently. For example, two lists containing A1, A2 and B1, B2 respectively run as A1, B1, A2, B2. When two queues have the same song next, one preparation serves both. Songs outside active queues follow in request order. Downloads, decoding and lyric lookups can overlap. Changes to the queue affect the next available slot and leave work in progress intact.

Open tabs in the same browser profile share one queue. Each browser with pending tracks sends a local update about once a minute. After 15 minutes without an update that queue stops influencing processing order. Reopening Pjevo restores it. Queue updates alone never count as recommendation votes.

Pjevo honors a service's `Retry-After` delay when available. Without one it waits 30 seconds, then doubles the wait for repeated limits up to 30 minutes. Jobs share the wait for each service. Only one audio download retries when that wait ends. A different catalog can still supply verified synced lyrics. If neither source can supply them during a limit, the lookup stays pending until Pjevo can check again. A completed search with no match still allows local transcription. A delayed repair keeps the current recording playable. Cover art retries separately after the song is ready.

### Downloads and preparation

- By default two downloads run at a time. Each free slot takes another approved request. Saved links stay pending until you choose to retrieve them. A cached source is reused.
- The **Download** percentage measures that transfer. It accounts for the first 5% of the overall bar. Decode brings the bar to 7%. The remaining work is vocal separation, transcription if needed, saving the mix and analyzing the voices.
- While one track is being separated, another can decode and a third can look up lyrics. Early decoding uses one FFmpeg process at a time, stops adding temporary WAV files once they occupy about 1 GiB or free disk falls below 3 GiB, and resumes as files are consumed. These limits apply only to work done in advance.
- Once the exact duration is available, Pjevo checks for timed lyrics. The foreground job reuses any early lookup, including one still running, before it decides whether to transcribe. The two heavy separation passes run in sequence because the second needs the vocals from the first.
- Once the stems are complete, local transcription can run alongside lossless encoding and vocal analysis. Requests shows the two steps separately. A failed transcription still leaves playable audio.
- After vocal separation, Pjevo can start the next separation while it encodes the previous song and checks its vocal parts. The next separation waits if local transcription is still running. At most one track separates and one finishes. Completed mixes publish in queue order. Pending repairs take priority at the next available slot.
- The Rust separator overlaps CPU audio transforms with GPU inference on Apple silicon. Pjevo also uses Core ML for singer detection and checks doubled vocals concurrently. The original CPU implementation is available as a fallback. Existing vocal timelines and manual corrections remain attached to their recordings.
- The separator, vocal analysis and Whisper start on demand and reuse their models across requests. Transcription and word timing share a single Whisper worker. The workers exit after two idle minutes by default. A stopped or interrupted worker cannot deliver a previous song’s output to a later request. The local `/api/health` response includes each worker’s state, starts, reuses, completions and failures. Manual repair scripts still run in isolated processes.

### Progress and wait estimates

- Each wait estimate follows the same order as the queue. Download slots and early decoding can run ahead. The next separation can start when the previous song releases the GPU. Its mix waits until the previous song has finished saving. If a song needs transcription, the estimate counts the longer of transcription and mixing. While a catalog lookup is pending, Pjevo uses the recent fraction of requests that needed a draft.
- Each progress bar measures the work on that recording. The server times successive audio segments separately from startup, so the first segment loading a model does not inflate the rest of the estimate. A sustained speed change also adjusts the next few songs. Forecasts include model loading when a worker is cold, will expire before its next call, or has reuse disabled. Successful recordings refine the local rates. Restored checkpoints, failed jobs and mixed-device retries are excluded from full-song averages.
- Pjevo keeps local averages in `data/processing-rates-v1-*.json` across restarts. The profile depends on the processor, system and thread settings. Core ML, Metal and CPU rates stay separate. The file contains no song IDs, lyrics or audio. A missing or unreadable profile starts with default estimates.

## Playback and recommendations

Playback time is measured from the audio clock across repeats. Pauses, jumps and the position restored on reload add no time. Every ten seconds and at playback boundaries the browser reports cumulative milliseconds for this recording and page session to the local library. Repeated or late reports cannot double-count time. Past play counts stay intact and are never converted into estimated listening time.

- The player streams short sections of the stored tracks. Playback can begin with 1.5 seconds of audio and the player buffers up to about 10 seconds ahead. The player skips muted parts and cancels their pending requests. When you turn a part back up, buffered audio plays immediately. A part that needs audio joins at the current position as soon as its first section arrives. The other parts keep playing. In Sing and Solo modes, the player prepares upcoming vocal cues within the same window. Pausing or skipping cancels pending audio requests. Seeking outside the buffer loads the section around the new position.
- On a repeat play, the browser can reuse saved audio ranges after checking with the server. Cache availability depends on the browser and its storage settings. The [audio delivery study](infra/audio-delivery.md) compares options for reducing first-play traffic.

Each browser remembers its own play queue. The library stores ordered queue events with random session IDs in SQLite. Everyone using this library contributes to the same recommendations. See [how recommendations work](GUIDE.md#how-recommendations-work) for ranking rules.

## Lyric alignment

Pjevo first uses a supplied LRC file. For catalog requests, the provider can supply matched lyrics with line or word timings. Pjevo checks the timing against the recording's duration. For local imports, enable `PJEVO_IMPORT_LYRICS=1` with a plugin that supports metadata-based lyric lookup.

Setup installs and verifies the Whisper large-v3 turbo weights (about 1.5 GB) for local transcription, alignment and repairs. On supported Apple silicon Macs, Pjevo uses the [CTranslate2 Metal backend](https://github.com/OpenNMT/CTranslate2/releases) in FP16. If Metal is unavailable or model inference raises an error, the same large model runs on the CPU in INT8. Stored word timings stay intact. For a draft transcript, Pjevo can retry up to two long, vocal-heavy gaps separately before saving the result. To reinstall missing weights, run `./tools/transcribe-setup.sh`.

The local [Whisper large-v3 turbo](https://huggingface.co/mobiuslabsgmbh/faster-whisper-large-v3-turbo) model matches the supplied words against the isolated lead and some backing vocals using forced alignment. It preserves the wording, punctuation and line order. Pjevo skips existing word timings, drafts, manual edits and songs with a separate timing comparison. The original lyrics stay in the library. The backup includes the derived `alignment-*.json` files alongside the audio. For aligned songs, `GET /api/songs/{id}` returns the enhanced `lyrics`, the original `catalogLyrics`, `alignmentModel` and `alignmentVersion`.

When comparing older alignments in **Mix**, check their source before reuse. Experimental alignments produced with [TorchAudio MMS_FA](https://docs.pytorch.org/audio/2.9.0/generated/torchaudio.pipelines.MMS_FA.html) used CC BY-NC 4.0 weights for noncommercial evaluation. Those weights are excluded from the app. Replace experimental timings before commercial use.

## Singer detection

The local analyzer compares overlapping three-second windows from the isolated lead and groups recurring sounds into up to six numbered parts. At a change between established parts, two strong matches can link a short phrase to the same part across a pause or ambiguous samples. A clear competing voice blocks that link. The analyzer can still miss quick exchanges, group two singers together or split a singer whose voice changes. Pjevo also checks whether the same distinct backing voices join the lead prominently at least twice and carry a separate passage on their own. When the evidence is strong, this ensemble gets a numbered part, marked with `ensemble: true` on its segments. Sing and Solo control the backing layer during those passages, including the doubles if present. Overlapping voices on one layer cannot be individually muted. Part numbers reflect the order of appearance, so a newly detected part can change a later part number. Scoring is still future work.

The server checks existing recordings in the background when idle. New songs wait up to 25 seconds for this optional step before preparation can finish without it. The original stems remain available. The optional `vocalSplit` pair and `singers` timeline in `GET /api/songs/{id}` are cached with a `vocalVersion` alongside the stems. The app stores the part numbers and time ranges and discards voice embeddings.

See [sharing a song](GUIDE.md#sharing-a-song) for pitch matching and how detected parts map to players.

## Repairs

To request a lead vocal fix without casting a vote, run `./server/target/release/pjevo repair-lead SONG_ID SECONDS` from the project directory. This uses the same automatic repair process. Use the same library as the running server.

Pjevo checks the isolated lead locally at quarter-second intervals. It first tries to correct a handoff between known parts. If the reported passage sounds consistently different from the other leads, Pjevo can add a new part even when it originally found just one singer. It compares separate snippets of the phrase, checks for a transition to or from a known voice, and uses breaths and timed words to place the boundaries. A new turn must last at least four seconds and fit within 15 seconds either side of the mark. A check can add one new numbered part, up to six in total. Existing part numbers and ensemble cues stay intact. Brief interjections, overlapping vocals and uncertain matches can go undetected.

Repair progress follows the checks requested. It measures the work in each pass, including voice samples, transcribed segments and audio blocks where available. During steps such as external text review the bar waits for a result. The overall percentage reserves 5% for preparation and 5% for verification, with the remaining 90% divided equally among the requested passes. A restarted repair starts its progress over.

Timing checks compare the vocal recording with the lyrics to estimate offsets and drift. Word checks look for supported corrections and missing phrases. Mix checks use stereo placement or another separation pass to address vocal leakage, backing vocals and distortion. A timestamp generally focuses the mix repair on the ten seconds either side of the report. When **Lead still audible** is the only mix issue, Pjevo also checks for sustained stereo doubles near the report. It compares syllable timing, spectral overlap, relative level and stereo width. A matching phrase can extend beyond ten seconds and include an adjacent phrase across a short break. The repair transfers up to 90% of the backing signal to the lead control during those phrases. The instrumental stays intact. A harmony that follows the same rhythm may be intentional. The test does not identify individual singers. Automated checks may leave a version unchanged when the evidence is weak.

## Sources and credits

Music metadata comes from the [MusicBrainz core database](https://musicbrainz.org/doc/MusicBrainz_Database), available under [CC0](https://musicbrainz.org/doc/About/Data_License). Pjevo uses the library’s existing artwork. The integration does not import user tags, reviews or ratings.

The seven demo recordings, artwork and timing data come from [JamendoLyrics](https://huggingface.co/datasets/jamendolyrics/jamendolyrics). **Song details → Recording credits** includes each artist, source and recording license. The seed script accepts only recordings tagged CC BY or CC BY-SA. Stems retain each recording's license. Review upstream rights for recordings, lyrics, model weights and software before any commercial release.

The recording credits use local site icons from Musixmatch, LyricFind, LRCLIB, Jamendo and Ultimate Vocal Remover, plus the OpenAI and Creative Commons marks from [Simple Icons](https://simpleicons.org/) and [Lucide](https://lucide.dev/) symbols. The icons identify sources, licenses and models used for each recording.

See [Artwork](ARTWORK.md) for the original banner and generation prompt.
