# Pjevo

[Pjevo](https://pjevo.com) is a local karaoke app. Import a recording, adjust the lead and backing vocals independently, and sing along with timed lyrics. For duets and groups, assign vocal parts to players and follow each singer’s color.

The default desktop setup runs on your computer without an account, hosted database, API key or Docker. You can connect independent catalogs using the [provider registry](PROVIDERS.md#local-one-click-setup) for one-click requests. See [Accounts](ACCOUNTS.md) and [Hosted setup](infra/README.md) for shared installations.

## Start singing

On a fresh Mac, follow [Install from source](#install-from-source) first. After setup, double-click [Pjevo.command](Pjevo.command) or run this command from the project directory.

```sh
./run.sh
```

1. Open [the local app](http://127.0.0.1:4787). Choose **Import music** to add your first song, or click **Sing now** if you installed the optional demos.
2. Open **Mix** beside **Queue** at the bottom right of the expanded player. The four preset icons from left to right are **Original**, **Guide**, **Karaoke** and **Instrumental**. **Karaoke** mutes the lead and keeps the harmonies. **Guide** adds the lead back at 25%. **Instrumental** mutes all vocals. **Original** restores all layers at equal gain. Drag across a slider to set its level. Tap its channel icon to hear that channel alone. Tap the highlighted headphones to restore the previous mix. When the analyzer finds a sustained vocal double, it adds a **Doubled vocals** slider beside **Backing vocals**.
3. Click a lyric to jump to it. Adjust timing in **Mix**. Open **Report a problem → Edit lyrics** to edit timestamped LRC text without rating the song. Edited lines use line timing. Unchanged lines keep their word timings.
4. Use **⌘ K** or **Ctrl K** for search. In the expanded player, the left and right arrows skip five seconds, up and down adjust volume, and Escape first closes the open panel, then minimizes the player.
5. Use the **Play**, **Pause**, **Play/Pause**, **Next**, **Previous** and **Stop** media keys in either player view. Pause holds your place. Stop pauses and rewinds the current song, keeping the queue intact. Previous restarts the current song after three seconds. Press it again near the start to go back one turn. Headset and system controls depend on [browser and device support](https://developer.mozilla.org/en-US/docs/Web/API/MediaSession/setActionHandler). Start playback in the app first so your device can select Pjevo as the active player.
6. In the player, open **Mix** and select **Audio devices** in the header to choose and test the microphone and speakers. The microphone stays off until you test or enable it. A test shows input level silently. For monitoring, wear headphones and switch on **Use mic while singing**. Leaving the player or switching tabs stops the mic. Speaker selection depends on [browser support](https://developer.mozilla.org/en-US/docs/Web/API/AudioContext/setSinkId). Use the system output settings if the browser lacks a picker.
7. Click **Recording credits** at the bottom right of the stage to see the song, artist, lyric providers, local models and available license details. On small screens, tap the row of icons. Icons are bundled with Pjevo so viewing credits works offline.

On mobile, tap once to reveal faded playback controls, then tap again to use them. The expanded player asks supported mobile browsers to keep the screen on while the tab is visible. You can turn this off under **Mix → Audio devices → Keep screen on**. The browser remembers your choice on this device.

Under **App language** (**Jezik aplikacije**) in the sidebar, choose **English**, **Hrvatski**, or **Automatic** (**Automatski**). On a phone, open the menu first. Automatic uses the first supported language in your browser’s preference list and falls back to English. A manual choice is saved in this browser and applies across its open Pjevo tabs. You can switch while music plays. Song titles, lyrics, and playlist names stay as written.

Pjevo gives each page, search, artist selection, song, queue tab and player panel its own local URL. Use Back and Forward to navigate. For example, [Explore Queen](http://127.0.0.1:4787/explore?artist=Queen) keeps the selection and [Requests](http://127.0.0.1:4787/requests) goes directly to job progress. Song links use the recording ID in this library. A new tab opens without automatically starting music.

Refresh the same tab to return to the saved playback position. A paused track stays paused. If the browser allows audio, a playing track continues after its audio loads. Otherwise, press **Play** to continue. Only the current tab stores the playback position. Refreshing never enables a microphone.

The mini player, karaoke controls and queue take their accent from the current cover. During playback the same color marks the current recording on the home shelf, in library lists and in search results. The highlight disappears on pause. Pjevo samples the thumbnail locally and adjusts the brightness for contrast. Artwork and accents fade between tracks unless your device requests reduced motion. Monochrome covers use silver. Missing or unreadable covers use Pjevo lime. Singer colors stay consistent across tracks.

The server listens on the loopback interface. Keep it private, as anyone with local access can use the library.

## Sing together on a phone and TV

Open the same Pjevo library on both devices. Use [Pjevo](https://pjevo.com) or a shared HTTPS installation for separate devices. A `localhost` or `127.0.0.1` address only works on the computer running Pjevo.

1. Choose **Party** at the top of the library or player. Name the device, then select **Start a party**. The first device keeps playing and brings its current **Up next** list.
2. Open [pjevo.com/tv](https://pjevo.com/tv) on the TV or choose **Party → Pair this TV**. Recognized smart TVs show the QR code automatically when opening Pjevo without an active party.
3. Scan the TV screen with your phone’s camera. Check the four matching characters on both screens and tap **Make TV the main stage** on your phone. The TV takes over the current song once its audio is ready. If prompted, select **Enable TV sound** with the remote. You can return to the original phone tab or select **Open party controls**.
4. To hear just the lead on your phone, connect headphones and choose **Mix → This device**. Tap the microphone beside **Lead vocals**. Turn **Personal sound** off to silence the phone. Choose **Main stage** to change the TV’s mix and volume independently.

The TV’s QR code expires after three minutes and works once. If the camera opens a browser outside your party, enter the party invite code on the phone first. The TV never needs a login or credits.

To join as a regular device, scan the QR code on a party member’s screen, open their copied link or enter the eight-character code at [pjevo.com/join](https://pjevo.com/join). Choose **Join party** to confirm. Up to 12 devices can join, change the queue, control playback and choose **Make main** beside a device to move the stage.

The main stage plays continuously on its own audio clock. Other devices stream their own mixes and follow the stage. They adjust gradually for small clock differences and can catch up automatically after sleep or a connection interruption. If a TV or Bluetooth device has a fixed delay the browser cannot measure, use **Party → Sound timing on this device** once and move the slower speaker toward **Earlier**. You can adjust the sound by up to 1.5 seconds in either direction. The browser remembers that adjustment across songs. Microphones and speaker selection stay local.

Only the person who starts the party pays for playback. The usual [credit rules](ACCOUNTS.md#credit-rules) apply once per performance, even if a guest chooses the song or takes over the main stage. Guests can queue library songs. Ask the host to prepare new recordings.

Once the TV is the main stage, you can lock your phone, switch apps or close the tab. The TV keeps playing the queue on the host’s credits. Reopen Pjevo in the same browser or refresh the page to rejoin with your device name and personal mix. Pjevo picks up the current song and leaves the TV in control. If the browser blocks audio after a reload, tap **Play** to enable sound on that device.

Use **Leave party** to return to your personal queue. Hosts can choose **End party → End for everyone** to stop playback and invalidate the code. The party also ends if the last host device explicitly leaves or loses its account session, all devices disconnect for two minutes, or the server restarts. A device that loses contact for 30 seconds drops out of the list. If it was the main stage, another connected device takes over.

## Restart during processing

After installing a new build, run `./restart.sh` in this directory with the same environment settings, including any custom `PORT` or `PJEVO_DATA`. It checks the installation before stopping the old server, then runs the new server in the foreground. To pause and start separately, use **Control-C** or `./stop.sh`, then `./run.sh` when ready.

Pjevo stops taking new jobs and lets active downloads finish within their existing four-minute timeout. A completed download, decoded recording, saved lyric sheet and request priority survive a restart. On startup Pjevo resumes the pending requests and requeues interrupted repairs. It checks the saved audio before reusing a completed vocal pass or set of separated tracks. A pass that was still running starts again. The first-pass checkpoint temporarily uses about 21 MB per minute of the recording. Keep the data directory intact through the update. A forced shutdown during an unfinished download can still require an explicit retry.

## Add a song

- **Import music** accepts a local audio file and optional UTF-8 `.lrc` file. Press **Create karaoke mix**, then follow progress under **Requests**. Recordings must be 150 MiB or smaller and at most 20 minutes long. Try a short MP3, M4A, FLAC or WAV first.
- **Explore** and search use the connected catalogs. Choose **Videos** when a plugin supports video search. You can also paste a supported link into the main or queue search. **Request** adds one song when audio is available. Preparation starts without leaving the list. You can request several tracks in succession. Pjevo keeps the order of your clicks even if responses arrive out of order. Use **Save request only** to defer a download. If the recording is already in your library, choose **Sing**.
- If the provider reports a recording as unavailable, Pjevo can try up to two alternate recordings within the same request. After a successful download, both links open the same song and the queue position stays intact. The request shows **Alternate recording**. Rate limits and network errors do not trigger this search.
- **Requests → Attach audio** associates a local recording with an existing request. Use the same version of the recording as the lyric sheet for the best synchronization.
- Only request recordings you have permission to retrieve, store and process. Check the provider’s terms and the rights for the recording. Availability varies by provider. If retrieval fails, retry or attach your own recording.

Catalog results display rounded **plays** or **views** when available. The browser can reuse counts for an exact recording ID for 24 hours. Search and queue search default to **Popularity**. Each section shows the largest public counts first, then songs without counts ordered by local playback time. Ties keep their original order. Switch to **Relevance** to see the source order.

Playback time is measured from the audio clock across repeats. Pauses, jumps and the position restored on reload add no time. Every ten seconds and at playback boundaries the browser reports cumulative milliseconds for this recording and page session to the local library. Repeated or late reports cannot double-count time. Past play counts stay intact and are never converted into estimated listening time.

**Requests → Active** shows your requests, imports and repairs in processing order. Each card shows the current step, overall progress, milestones and any available wait estimate. Hover over a milestone to see its status. On a shared installation, counts and positions include only your requests. Wait estimates include all work ahead of you.

When several people request the same recording, Pjevo processes it once and everyone can follow its progress. Each account reserves 10 credits when it starts or joins processing. Repeat requests and automatic retries keep the same reservation. Pjevo charges each account when the song is ready. If processing fails, Pjevo releases every requester’s reservation. A manual retry reserves credits only for the person who starts it.

Choose **Cancel request** on a saved or queued song and confirm its title. This releases any credits reserved for your request. If someone else requested the same recording, it stays in their requests and remains queued for processing. Canceling the last request removes the song and any attached audio. Once the processor starts, cancellation is unavailable, even if progress still reads 0%.

Each active percentage moves between worker updates using recent progress and the estimated speed of that step. Estimates ease near the end and stop at 99% or earlier if the worker stops reporting. A completed step briefly shows 100% before the check mark takes over. A finished request shows 100% before leaving **Active**. You can play the song as soon as the server confirms it is ready.

After the current song finishes, repairs have first priority. **Process next** gives a waiting import priority over other imports without changing playback order. Then Pjevo takes one eligible song at a time from each active **Up next** queue, starting with the queue served least recently. For example, two lists containing A1, A2 and B1, B2 respectively run as A1, B1, A2, B2. When two queues have the same song next, one preparation serves both. Songs outside active queues follow in request order. Downloads, decoding and lyric lookups can overlap. Changes to the queue affect the next available slot and leave work in progress intact.

Open tabs in the same browser profile share one queue. Each browser with pending tracks sends a local update about once a minute. After 15 minutes without an update that queue stops influencing processing order. Reopening Pjevo restores it. Queue updates alone never count as recommendation votes.

If a service reports a rate limit, **Active** shows the paused step and automatic retry countdown. Pjevo continues with other eligible requests. When the wait ends, the job is eligible again at its original priority. A running vocal separation can finish first. The same request, saved recording and feedback survive an app restart.

Pjevo honors a service's `Retry-After` delay when available. Without one it waits 30 seconds, then doubles the wait for repeated limits up to 30 minutes. Jobs share the wait for each service. Only one audio download retries when that wait ends. A different catalog can still supply verified synced lyrics. If neither source can supply them during a limit, the lookup stays pending until Pjevo can check again. A completed search with no match still allows local transcription. A delayed repair keeps the current recording playable. Cover art retries separately after the song is ready.

**Requests → Completed** opens directly at `/requests/completed`. Each recording you requested or reported appears once with your latest repair outcome, if any. Completed requests are ordered by completion time when available, with request time as the fallback for older records. Everyone can still browse and play ready recordings in **Songs**.

Reviewers see all requests and the full processing order. Each row identifies the requester or repair reporter by display name and a short account ID. Open song details for full IDs. Older entries without a reliable account link show an unknown requester.

- By default two downloads run at a time. Each free slot takes another approved request. Saved links stay pending until you choose to retrieve them. A cached source is reused.
- The **Download** percentage measures that transfer. It accounts for the first 5% of the overall bar. Decode brings the bar to 7%. The remaining work is vocal separation, transcription if needed, saving the mix and analyzing the voices.
- While one track is being separated, another can decode and a third can look up lyrics. Early decoding uses one FFmpeg process at a time, stops adding temporary WAV files once they occupy about 1 GiB or free disk falls below 3 GiB, and resumes as files are consumed. These limits apply only to work done in advance.
- Once the exact duration is available, Pjevo checks for timed lyrics. The foreground job reuses any early lookup, including one still running, before it decides whether to transcribe. The two heavy separation passes run in sequence because the second needs the vocals from the first.
- Once the stems are complete, local transcription can run alongside lossless encoding and vocal analysis. Requests shows the two steps separately. A failed transcription still leaves playable audio.
- After vocal separation, Pjevo can start the next separation while it encodes the previous song and checks its vocal parts. The next separation waits if local transcription is still running. At most one track separates and one finishes. Completed mixes publish in queue order. Pending repairs take priority at the next available slot.
- The Rust separator overlaps CPU audio transforms with GPU inference on Apple silicon. Pjevo also uses Core ML for singer detection and checks doubled vocals concurrently. The original CPU implementation is available as a fallback. Existing vocal timelines and manual corrections remain attached to their recordings.
- The separator, vocal analysis and Whisper start on demand and reuse their models across requests. Transcription and word timing share a single Whisper worker. The workers exit after two idle minutes by default. A stopped or interrupted worker cannot deliver a previous song’s output to a later request. The local `/api/health` response includes each worker’s state, starts, reuses, completions and failures. Manual repair scripts still run in isolated processes.
- Each wait estimate follows the same order as the queue. Download slots and early decoding can run ahead. The next separation can start when the previous song releases the GPU. Its mix waits until the previous song has finished saving. If a song needs transcription, the estimate counts the longer of transcription and mixing. While a catalog lookup is pending, Pjevo uses the recent fraction of requests that needed a draft.
- Each progress bar measures the work on that recording. The server times successive audio segments separately from startup, so the first segment loading a model does not inflate the rest of the estimate. A sustained speed change also adjusts the next few songs. Forecasts include model loading when a worker is cold, will expire before its next call, or has reuse disabled. Successful recordings refine the local rates. Restored checkpoints, failed jobs and mixed-device retries are excluded from full-song averages.
- Pjevo keeps local averages in `data/processing-rates-v1-*.json` across restarts. The profile depends on the processor, system and thread settings. Core ML, Metal and CPU rates stay separate. The file contains no song IDs, lyrics or audio. A missing or unreadable profile starts with default estimates.
- The player streams short sections of the stored tracks. Playback can begin with 1.5 seconds of audio and the player buffers up to about 10 seconds ahead. The player skips muted parts and cancels their pending requests. When you turn a part back up, buffered audio plays immediately. A part that needs audio joins at the current position as soon as its first section arrives. The other parts keep playing. In Sing and Solo modes, the player prepares upcoming vocal cues within the same window. Pausing or skipping cancels pending audio requests. Seeking outside the buffer loads the section around the new position.
- In both the full and mini players, the seek bar uses the song’s accent color for playback progress. Light gray shows sections ready to play in the current mix. The rest of the bar stays dim.
- On a repeat play, the browser can reuse saved audio ranges after checking with the server. Cache availability depends on the browser and its storage settings. The [audio delivery study](infra/audio-delivery.md) compares options for reducing first-play traffic.

## Artists, albums and MusicBrainz

Open **Artists** or **Albums** in the sidebar, or click a credit in the song list. The library groups collaborations under each credited artist. Search supports aliases, album names and Croatian text without diacritics. Try `prljavo kazaliste`. Artist and album pages can play or queue the available songs. On an album, tracks follow disc and track order. Use **Search** beside a missing track to look for it in your connected catalog or **Import audio** if no search service is connected.

Pjevo starts with the artist and album already in the library. New requests can carry individual credits and album names from the provider. Local imports can supply album artist, year, disc and track numbers from embedded tags. These details also work offline.

With MusicBrainz enabled, the server checks existing ready songs on startup and picks up new songs as they become ready. This runs independently of the audio queue. It looks for a matching title and artist credit, with a duration within two seconds. A clear artist match can be saved even if the recording is ambiguous. A recording can be linked without assigning an uncertain album. Pjevo stores the results in SQLite and retries service failures. A completed search with no match leaves the original information available. The same verified recording can appear on multiple albums in your library without duplicating the audio.

### Correct a match

1. Open **Songs** and choose **More** beside a ready song. In a shared library, only an administrator can edit these details.
2. Edit the title, artist or album to guide a search. Choose **Search MusicBrainz** and check the version, album, year and length before selecting **Use match**.
3. To enter your own data instead, edit the fields and choose **Save details**. Give related songs the same album and album artist to group them together. Use **Individual artists** to separate collaborators, for example `Ana; Ivan`. Leave a band's name intact, including any commas.

Manual edits and selected matches are protected. **Restore original details** removes the match and keeps automatic matching paused for this song. **Resume automatic matching** discards your override and makes the original details eligible again. These changes leave the song ID, audio, timings, lyrics, credits for the source recording, playback history and playlists intact.

## Finding lyrics and timing words

Pjevo first uses a supplied LRC file. For catalog requests, the provider can supply matched lyrics with line or word timings. Pjevo checks the timing against the recording's duration. For local imports, enable `PJEVO_IMPORT_LYRICS=1` with a plugin that supports metadata-based lyric lookup.

Verified synced lyrics take priority over any generated draft, including a large-model transcription. When connected and idle, Pjevo checks catalog recordings with missing or generated lyrics up to once a day. It checks again even if plain lyrics are cached. It skips manually edited lyrics, existing synced versions and songs whose previous version you restored. A different recording or an uncertain match leaves the current version in place.

When a timed sheet is unavailable, Pjevo can use matched plain lyrics to suggest vocabulary to the local model and recover spelling within recognized phrases. It caches the reference privately with the recording for later checks. If no source matches, it transcribes the vocals directly. A draft can have missing words or incorrect timings and remains editable.

When a matching sheet provides timed lines, Pjevo keeps the exact text and matches each word to the saved vocals. The song is playable while this runs. New requests take priority over the background pass through the library. Opening a song moves it ahead of other songs waiting for word timing. The pass runs locally without another download or a paid API call.

The player highlights words as they arrive. During pauses within a line, Pjevo checks the vocal track for separate phrases. It stops the fill after the last sung word and resumes on the following vocal onset. The catalog text and original line timing remain available.

For intros and breaks of at least two seconds, **Vocals in** counts down to the first line after the pause. The badge starts filling as soon as the space above that line scrolls into view, even while you’re singing an earlier line. It keeps filling as the line moves into focus and disappears when the vocals start. Pjevo shows one such countdown at a time. The fill follows playback, pauses, seeks and lyric delay. For breaks longer than five seconds, a glow pulses around the badge during each of the last three seconds. Reduced motion keeps the fill and skips the pulses. The badge uses the upcoming singer’s color when available and the player accent otherwise.

Musical note placeholders stay in the source and are hidden on stage. If the alignment is uncertain, that line keeps its catalog timing. To compare during playback, open **Mix** and switch between **Aligned** and **Catalog**. Recording credits identify the timing model.

In **Mix**, drag the slider beside the clock left to show lyrics earlier or right to show them later. The slider shows the delay in seconds and remembers up to 1.5 seconds in either direction for each song. Tap the clock to reset it to zero.

The local [Whisper large-v3 turbo](https://huggingface.co/mobiuslabsgmbh/faster-whisper-large-v3-turbo) model matches the supplied words against the isolated lead and some backing vocals using forced alignment. It preserves the wording, punctuation and line order. Pjevo skips existing word timings, drafts, manual edits and songs with a separate timing comparison. The original lyrics stay in the library. The backup includes the derived `alignment-*.json` files alongside the audio. For aligned songs, `GET /api/songs/{id}` returns the enhanced `lyrics`, the original `catalogLyrics`, `alignmentModel` and `alignmentVersion`.

## Vocal doubles and lead parts

**Doubled vocals** controls likely copies of the lead in the backing track. Lower it while leaving **Backing vocals** up to keep the harmonies. The first time you use the new slider it inherits your saved backing level. At equal levels the two layers sum to the original backing signal. This separation is an estimate based on timing, stereo width and spectral overlap. Some harmonies can follow the same melody. If the evidence is weak or the optional files cannot load, Pjevo uses the existing combined backing track.

Open **Mix → Lead parts** when more than one part is estimated. A colored timeline shows who takes each turn. Select a section to jump there. **Sing** mutes the selected part and plays the other leads. **Solo** plays only that part. Tap again to reset. For a quieter guide during doubled phrases, turn **Doubled vocals** down independently.

### Sharing a song

Open **Mix → Lead parts → By player** to share a song on one screen. Enter names and tap the colored dots to choose colors. Choosing a color already in use exchanges the two colors. The plus and minus buttons adjust the group size. This browser remembers the group, colors, voice preferences and display mode across the queue and after a reload. Songs with fewer parts keep the full group available for the next song.

For a four-part song with two players using **Any voice**, Player 1 starts with parts 1 and 3 and Player 2 with parts 2 and 4. Choose **Lower voice** or **Higher voice** for a player to guide automatic assignments. For a personal reference, pause the music, select a player beside **Check pitch**, tap the button and hum one comfortable note for three seconds. Repeat for the next player. The check uses the selected mic, stops automatically and saves only the estimated pitch in this browser. No microphone audio is recorded or sent. Choose **Any voice** to clear that reference.

Pjevo samples short sections of the appropriate vocal track in a local background worker and caches the median pitch for each detected part. During playback, new pitch estimates use audio already loaded for the mix. If the lead is muted and no estimate is cached, choose **Guide** to include it. The numbers in Hz are estimates. A comfortable note gives a rough match and cannot establish a full singing range or gender. The automatic split balances the number of parts per person and favors closer pitches. When the evidence is weak it falls back to alternating parts.

Tap **Swap parts** above the playback controls to exchange the two players’ parts without opening the mixer. With a larger group it reverses the order of assigned players. You can also change individual parts in the mixer. Swaps and manual assignments are saved only for that recording. Tap **Auto-split** to resume automatic matching on it.

Each player has one color across the timeline, lyrics, header and countdowns. The next-player cue skips changes between parts assigned to the same person. Switch back to **By part** to see the original part numbers and colors. The mix stays the same when you change assignments. **Sing** and **Solo** always operate on individual parts.

In multi-part songs the lyric colors match the timeline. Each line uses the color of the part covering more than half of its sung time. When word timestamps exist, the app counts the words’ durations and excludes the rests between them. Uncertain lines stay neutral.

During the final five seconds before a handoff, the cue fills from left to right in the incoming singer’s color. In **By part**, choose **Sing** for your part to see **Your turn in…** as your line approaches. In **By player**, the cue shows the incoming player's name. The fill continues across lyric changes and short rests. When **Vocals in** is visible for the same entry, it includes the singer cue so there’s only one timer for that line. In short landscape views, the player keeps the colors and header label and hides the handoff cue to leave space for the words.

Colors normally switch at lyric boundaries. Two lead parts can change within a line when each covers at least two seconds and two timed words, and the next word begins close to the detected change. If an ensemble enters mid-line and both parts cover at least 1.5 seconds of sung words, the cue can change within the line. Solo and Sing use the original audio analysis for the switch. Songs with one or no estimated parts keep their usual highlighting.

The local analyzer compares overlapping three-second windows from the isolated lead and groups recurring sounds into up to six numbered parts. At a change between established parts, two strong matches can link a short phrase to the same part across a pause or ambiguous samples. A clear competing voice blocks that link. The analyzer can still miss quick exchanges, group two singers together or split a singer whose voice changes. Pjevo also checks whether the same distinct backing voices join the lead prominently at least twice and carry a separate passage on their own. When the evidence is strong, this ensemble gets a numbered part, marked with `ensemble: true` on its segments. Sing and Solo control the backing layer during those passages, including the doubles if present. Overlapping voices on one layer cannot be individually muted. Part numbers reflect the order of appearance, so a newly detected part can change a later part number. Scoring is still future work.

The server checks existing recordings in the background when idle. New songs wait up to 25 seconds for this optional step before preparation can finish without it. The original stems remain available. The optional `vocalSplit` pair and `singers` timeline in `GET /api/songs/{id}` are cached with a `vocalVersion` alongside the stems. The app stores the part numbers and time ranges and discards voice embeddings.

## Playlists

Pjevo starts with no playlists. Use **+** beside **Playlists** in the sidebar to create one. In **Songs**, use the bookmark beside the heart. In **Sing**, choose **Save** or the bookmark icon on small screens. Toggle a list to add or remove the current song, or create a new list with the song already in it. A checked bookmark means the song belongs to at least one playlist. The picker leaves playback running.

Open a playlist from the sidebar to play it, add it to **Up next**, rename it, or remove songs. Drag the handles to reorder songs or focus a handle and use the arrow keys. **Add to queue** skips the current song and songs already queued. Playlists are shared within the local library. A conflicting edit from a different browser reloads the list so you can check the changes. Deleting a playlist leaves the songs in the library.

## Queue and suggestions

Open **Queue** beside **Mix** in the expanded player or use the queue icon on the bottom player bar. In karaoke mode the queue opens to the right of the lyrics at widths of 1000 pixels and up. On smaller screens it sits below the lyrics. During library browsing it opens above the bottom player.

- **Up next** opens near the current song. Scroll up to **Played**, or down for upcoming songs and suggestions. Click a past song to play that performance in place. Previous and Next move through the existing performances, then playback continues into the queue. Choose **Repeat** to put a played song at the end of the queue without switching tracks. **Clear queue** clears only upcoming songs.
- **Played** remembers turns in this browser, including repeat performances. On the first visit after upgrading, Pjevo can recover only the last known play of each song. Use **Show earlier songs** to reveal 50 more turns at a time.
- **Previous** restarts the current song after three seconds of playback. Press it at the start to go back one turn and put the current song next.
- With **By player** enabled, the current song and upcoming recordings with multiple detected parts show each singer’s name, color and part numbers. Use the two arrows beside a waiting recording to swap its assignments before playback. The swap applies to that song alone.
- **Reorder** upcoming songs using the dotted handle. You can also focus the handle and use the up and down arrow keys. Click a ready song to start it. Waiting songs keep their places while the next ready song plays. Removing a request from the play queue leaves its preparation running.
- **Suggestions** jumps directly to the same list. Both tabs load more suggestions as you scroll until the available results run out. **Refresh** fetches a new set based on the last upcoming song, or the current song if the list is empty. Opening suggestions never downloads audio.
- **Search** accepts a song, artist, album or supported catalog link. **Library only** limits results to the local collection.
- In Suggestions and Search, click a stored song to play it now or choose **Add** to put it at the end of the queue. **Request** starts processing a missing one. You stay on the same tab and can see **Requested**, then **Up next** with the queue position. Use **Retry** if preparation fails.

### How recommendations work

- Each browser remembers its own play queue. The library stores ordered queue events with random session IDs in SQLite. Everyone using this library contributes to the same recommendations.
- **Often queued next** ranks songs by how often they followed this track, breaking ties by the most recent choice. Explicit adds, requests and reorders count. Automatic playback and repeated event deliveries do not increase the count. Reordering does not erase prior choices.
- After locally learned matches, **From the music catalog** offers suggestions from compatible plugins. The server caches successful lookups for 24 hours. Remaining ready library songs follow. They are also available offline. The current song and songs already queued are excluded.

## Feedback and repairs

In the player, thumbs up saves a **Good** rating immediately. Thumbs down opens **Feedback** with an icon and label for each issue. Select one or more issues, add an optional note and choose **Send report**. Once the report is saved, the panel closes and **Report sent** appears briefly under the song title. Playback continues while the repair runs in the background. Song details stay open if you have unsaved edits. If saving fails, the report stays open for a retry.

**Instrumental** marks a recording with no detected singing. When no lyrics are available, Pjevo checks both isolated vocal tracks against the full recording. If both stay nearly silent, it skips transcription and singer analysis. Short or uncertain recordings continue through normal processing. If you hear singing on a track marked **Instrumental**, choose **Feedback → This song has vocals** to request a lyric repair.

For a missed singer change, tap thumbs down at the handoff and choose **Wrong vocal part**. Pjevo keeps the time you opened the panel, even as the song continues. Choose **Use current time** to move the mark. When reporting from **Songs → …** without a playback position, enter the time as minutes and seconds (for example, `1:44`) or whole seconds.

Pjevo checks the isolated lead locally at quarter-second intervals. It first tries to correct a handoff between known parts. If the reported passage sounds consistently different from the other leads, Pjevo can add a new part even when it originally found just one singer. It compares separate snippets of the phrase, checks for a transition to or from a known voice, and uses breaths and timed words to place the boundaries. A new turn must last at least four seconds and fit within 15 seconds either side of the mark. A check can add one new numbered part, up to six in total. Existing part numbers and ensemble cues stay intact. Brief interjections, overlapping vocals and uncertain matches can go undetected.

Lyric and mix repairs take priority over new imports. Pjevo finishes the current song, checks reported songs in order, then resumes the import queue. **Process next** still chooses the next import. Downloads, decoding and lyric lookups can continue during a repair.

Repair progress follows the checks requested. It measures the work in each pass, including voice samples, transcribed segments and audio blocks where available. During steps such as external text review the bar waits for a result. The overall percentage reserves 5% for preparation and 5% for verification, with the remaining 90% divided equally among the requested passes. A restarted repair starts its progress over.

A part-only check can run while other songs are being prepared. Updated singer colors, turns and mixer controls appear without reloading the audio. A new part uses the existing vocal track. The check does not create an additional audio stem.

Timing checks compare the vocal recording with the lyrics to estimate offsets and drift. Word checks look for supported corrections and missing phrases. Mix checks use stereo placement or another separation pass to address vocal leakage, backing vocals and distortion. A timestamp generally focuses the mix repair on the ten seconds either side of the report. When **Lead still audible** is the only mix issue, Pjevo also checks for sustained stereo doubles near the report. It compares syllable timing, spectral overlap, relative level and stereo width. A matching phrase can extend beyond ten seconds and include an adjacent phrase across a short break. The repair transfers up to 90% of the backing signal to the lead control during those phrases. The instrumental stays intact. A harmony that follows the same rhythm may be intentional. The test does not identify individual singers. Automated checks may leave a version unchanged when the evidence is weak.

Pjevo applies a successful repair automatically once it verifies the result and confirms the song has not changed during processing. Updated lyrics can appear during playback. An open lyric edit stays intact. A repaired mix loads on pause or replay so the current performance can continue.

Choose **Try fix** under **Requests → Completed** or **Try fixed song** in song details to sing the result. **Restore previous version** in the song details undoes the repair while it is still current. If Pjevo cannot verify a correction, it keeps the current version.

To request a lead vocal fix without casting a vote, run `./server/target/release/pjevo repair-lead SONG_ID SECONDS` from the project directory. This uses the same automatic repair process. Use the same library as the running server.

Setup installs and verifies the Whisper large-v3 turbo weights (about 1.5 GB) for local transcription, alignment and repairs. On supported Apple silicon Macs, Pjevo uses the [CTranslate2 Metal backend](https://github.com/OpenNMT/CTranslate2/releases) in FP16. If Metal is unavailable or model inference raises an error, the same large model runs on the CPU in INT8. Stored word timings stay intact. For a draft transcript, Pjevo can retry up to two long, vocal-heavy gaps separately before saving the result. To reinstall missing weights, run `./tools/transcribe-setup.sh`.

When comparing older alignments in **Mix**, check their source before reuse. Experimental alignments produced with [TorchAudio MMS_FA](https://docs.pytorch.org/audio/2.9.0/generated/torchaudio.pipelines.MMS_FA.html) used CC BY-NC 4.0 weights for noncommercial evaluation. Those weights are excluded from the app. Replace experimental timings before commercial use.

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

## Back up and restore

Run `./backup.sh` while the library is idle. It snapshots SQLite, checks for missing audio and verifies a timestamped ZIP in `backups/`. The command also accepts a new ZIP path outside the library. It refuses to overwrite an existing backup. Store a copy somewhere private on a second disk for protection against disk failure. The archive is unencrypted and includes recordings, lyrics, account data, feedback and learned queue preferences. Browser preferences, model weights and software are excluded.

Try a restore outside the project in a new private directory. Replace the example archive name below with your own.

```sh
restore_dir="$(mktemp -d "$HOME/pjevo-restore.XXXXXXXX")"
unzip backups/pjevo-YYYY-MM-DD-HHMMSS.zip -d "$restore_dir"
PJEVO_DATA="$restore_dir/data" PORT=4790 ./run.sh
```

Open [the restored copy](http://127.0.0.1:4790) and check it before retiring an older copy. In another terminal, `PORT=4790 .runtime/env/bin/python tools/check.py` checks the restored media streams and lyric bounds without changing play counts.

## Install from source

On a fresh Mac, install the Xcode command line tools, Node.js 22.12 or later with npm, [uv](https://docs.astral.sh/uv/) and curl. Allow several GB of disk space. Setup needs internet access to obtain dependencies, model files and any requested demo tracks. The script can provision Python 3.13 and Rust locally if needed.

```sh
./setup.sh --demo
./run.sh
```

Use `./setup.sh` without `--demo` for an empty starter library or to rebuild without fetching demos. Setup preserves the existing library. Git ignores the default data, backup and runtime directories. Keep custom libraries, credentials and backups out of source control. If you move an existing installation, rebuild it from source and restore the data archive.

## Upgrading an existing library

Pjevo adds matching tables automatically when it opens the library. Back up the library before updating. There is no separate import step. The first background pass can take time on a large library. It skips unfinished songs and songs without a usable title, artist or duration. Open song details for manual lookup or editing in those cases once the song is ready.

To keep one-click requests when upgrading a connected library, follow the [registry migration guide](PROVIDERS.md#upgrading-older-libraries). Preserve the original recording namespace before restarting with pending requests.

Keep the existing `data/` directory and launch with `Pjevo.command` or `./run.sh`. Open the same local address in your usual browser and refresh any open tabs. The app copies saved preferences, queue history and the current tab’s playback position to its new storage keys once. Existing Pjevo settings take precedence.

Use `PJEVO_*` for configuration. The launcher also reads previous `CHORUS_*` settings when the matching Pjevo variable is unset. Update any custom paths that point into a renamed installation, including the separator executable at `separator/target/release/pjevo-split`.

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

To test the play queue, artwork colors, vocal countdown and media controls in desktop Chromium and mobile WebKit, run the following from the project directory. These optional browser tests serve a local build with synthetic songs, silent audio and simulated API responses. They leave the live library and queue untouched.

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
node e2e/count-in.mjs
node e2e/players.mjs
node e2e/suggestions.mjs
SPARSE=1 node e2e/suggestions.mjs
```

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

## Sources and credits

Music metadata comes from the [MusicBrainz core database](https://musicbrainz.org/doc/MusicBrainz_Database), available under [CC0](https://musicbrainz.org/doc/About/Data_License). Pjevo uses the library’s existing artwork. The integration does not import user tags, reviews or ratings.

The seven demo recordings, artwork and timing data come from [JamendoLyrics](https://huggingface.co/datasets/jamendolyrics/jamendolyrics). **Song details → Recording credits** includes each artist, source and recording license. The seed script accepts only recordings tagged CC BY or CC BY-SA. Stems retain each recording's license. Review upstream rights for recordings, lyrics, model weights and software before any commercial release.

The recording credits use local site icons from Musixmatch, LyricFind, LRCLIB, Jamendo and Ultimate Vocal Remover, plus the OpenAI and Creative Commons marks from [Simple Icons](https://simpleicons.org/) and [Lucide](https://lucide.dev/) symbols. The icons identify sources, licenses and models used for each recording.

See [Artwork](ARTWORK.md) for the original banner and generation prompt.
