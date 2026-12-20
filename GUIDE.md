# Singing with Pjevo

Open [Pjevo](https://pjevo.com) in your browser or [set up a library on your Mac](DEVELOPMENT.md#install-from-source).

- [Start singing](#start-singing) · [Duets and groups](#sharing-a-song) · [Phone and TV](#sing-together-on-a-phone-and-tv)
- [Add a song](#add-a-song) · [Track a request](#track-a-request) · [Artists and albums](#artists-albums-and-musicbrainz)
- [Lyrics](#finding-lyrics-and-timing-words) · [Vocal parts](#vocal-doubles-and-lead-parts) · [Report a problem](#feedback-and-repairs)
- [Playlists](#playlists) · [Queue and suggestions](#queue-and-suggestions)

## Start singing

1. Choose a song in **Songs** or select **Import music** to add your first recording. If you installed the optional demos, choose **Sing now**.
2. Open **Mix** beside **Queue** at the bottom right of the expanded player. The four preset icons from left to right are **Original**, **Guide**, **Karaoke** and **Instrumental**. **Karaoke** mutes the lead and keeps the harmonies. **Guide** adds the lead back at 25%. **Instrumental** mutes all vocals. **Original** restores all layers at equal gain. Drag across a slider to set its level. Tap its channel icon to hear that channel alone. Tap the highlighted headphones to restore the previous mix. When the analyzer finds a sustained vocal double, it adds a **Doubled vocals** slider beside **Backing vocals**.
3. Click a lyric to jump to it. Adjust timing in **Mix**. Open **Report a problem → Edit lyrics** to edit timestamped LRC text without rating the song. Edited lines use line timing. Unchanged lines keep their word timings.

### Playback controls

- Use **⌘ K** or **Ctrl K** for search. In the expanded player, the left and right arrows skip five seconds, up and down adjust volume, and Escape first closes the open panel, then minimizes the player.
- Use the **Play**, **Pause**, **Play/Pause**, **Next**, **Previous** and **Stop** media keys in either player view. Pause holds your place. Stop pauses and rewinds the current song, keeping the queue intact. Previous restarts the current song after three seconds. Press it again near the start to go back one turn. Headset and system controls depend on [browser and device support](https://developer.mozilla.org/en-US/docs/Web/API/MediaSession/setActionHandler). Start playback in the app first so your device can select Pjevo as the active player.
- In the player, open **Mix** and select **Audio devices** in the header to choose and test the microphone and speakers. The microphone stays off until you test or enable it. A test shows input level silently. For monitoring, wear headphones and switch on **Use mic while singing**. Leaving the player or switching tabs stops the mic. Speaker selection depends on [browser support](https://developer.mozilla.org/en-US/docs/Web/API/AudioContext/setSinkId). Use the system output settings if the browser lacks a picker.
- Click **Recording credits** at the bottom right of the stage to see the song, artist, lyric providers, local models and available license details. On small screens, tap the row of icons. Icons are bundled with Pjevo so viewing credits works offline.

On mobile, tap once to reveal faded playback controls, then tap again to use them. The expanded player asks supported mobile browsers to keep the screen on while the tab is visible. You can turn this off under **Mix → Audio devices → Keep screen on**. The browser remembers your choice on this device.

In both the full and mini players, the seek bar uses the song’s accent color for playback progress. Light gray shows sections ready to play in the current mix. The rest of the bar stays dim.

### Language and navigation

Under **App language** (**Jezik aplikacije**) in the sidebar, choose **English**, **Hrvatski**, or **Automatic** (**Automatski**). On a phone, open the menu first. Automatic uses the first supported language in your browser’s preference list and falls back to English. A manual choice is saved in this browser and applies across its open Pjevo tabs. You can switch while music plays. Song titles, lyrics, and playlist names stay as written.

Pjevo gives each page, search, artist selection, song, queue tab and player panel its own local URL. Use Back and Forward to navigate. For example, [Explore Queen](http://127.0.0.1:4787/explore?artist=Queen) keeps the selection and [Requests](http://127.0.0.1:4787/requests) goes directly to job progress. Song links use the recording ID in this library. A new tab opens without automatically starting music.

Refresh the same tab to return to the saved playback position. A paused track stays paused. If the browser allows audio, a playing track continues after its audio loads. Otherwise, press **Play** to continue. Only the current tab stores the playback position. Refreshing never enables a microphone.

The mini player, karaoke controls and queue take their accent from the current cover. During playback the same color marks the current recording on the home shelf, in library lists and in search results. The highlight disappears on pause. Pjevo samples the thumbnail locally and adjusts the brightness for contrast. Artwork and accents fade between tracks unless your device requests reduced motion. Monochrome covers use silver. Missing or unreadable covers use Pjevo lime. Singer colors stay consistent across tracks.

## Sing together on a phone and TV

Open the same Pjevo library on both devices. Use [Pjevo](https://pjevo.com) or a shared HTTPS installation for separate devices. A `localhost` or `127.0.0.1` address only works on the computer running Pjevo.

1. Choose **Party** at the top of the library or player. Name the device, then select **Start a party**. The first device keeps playing and brings its current **Up next** list.
2. Open [pjevo.com/tv](https://pjevo.com/tv) on the TV or choose **Party → Pair this TV**. Recognized smart TVs show the QR code automatically when opening Pjevo without an active party.
3. Scan the TV screen with your phone’s camera. Check the four matching characters on both screens and tap **Make TV the main stage** on your phone. The TV takes over the current song once its audio is ready. If prompted, select **Enable TV sound** with the remote. You can return to the original phone tab or select **Open party controls**.
4. To hear just the lead on your phone, connect headphones and choose **Mix → This device**. Tap the microphone beside **Lead vocals**. Turn **Personal sound** off to silence the phone. Choose **Main stage** to change the TV’s mix and volume independently.

When a TV becomes the main stage, it opens a fullscreen lyrics view. Use your phone for playback, the queue and the mix. If the TV browser still shows its address bar, press **OK** or **Enter** on the remote to request fullscreen. Press **Escape** or click the lyrics to show local controls, then choose **Fullscreen** to hide them again. Transferring the stage away brings back the regular player.

On your phone, open **Mix → Main stage** to adjust the TV without leaving fullscreen. Drag **Lyric delay** left if the words appear late or right if they appear early. The TV remembers the adjustment for that song. If the TV sounds late compared with your headphones, drag **Sound timing** left. That adjustment stays with the TV across songs. Both sliders move in 10 ms steps, up to 1,500 ms in either direction. Tap the clock beside a slider to reset it.

To match your phone to the TV automatically, pause the song and tap **Check sound** in **Mix** on your phone. Allow microphone access and keep the phone where you normally listen. Both devices play short tones, even if personal sound is off. The microphone needs to hear both outputs. If you use headphones, hold one earpiece near the microphone. The check takes about seven seconds and uses no credits. Audio is analyzed on the phone and discarded.

The result updates only this phone’s **Party → Sound timing**. Tap **Undo** to restore the previous value. If the tones are unclear, the old setting stays in place. Use HTTPS for microphone access, or adjust timing manually if your browser or headphones prevent a reliable check.

**Party → Timing profile** defaults to **Automatic**. Check sound once for each combination of phone output and main stage output. For example, your phone speaker and Bluetooth headphones can each have a different delay for the same TV. Pjevo remembers both manual adjustments and sound checks in this browser, across songs, refreshes and new parties. Switching back restores the saved timing without opening the microphone. A new combination starts at zero. Your previous browser-wide setting carries over to the first combination you use.

If the browser always reports the same system output, choose **Built-in speaker** or **Bluetooth headphones** under **Timing profile** when you switch. This selects the saved timing only. Use **Audio devices → Speakers** or your system settings to route the sound. Clearing site data removes saved profiles.

The TV’s QR code expires after three minutes and works once. If the camera opens a browser outside your party, enter the party invite code on the phone first. The TV never needs a login or credits.

To join as a regular device, scan the QR code on a party member’s screen, open their copied link or enter the eight-character code at [pjevo.com/join](https://pjevo.com/join). Choose **Join party** to confirm. Up to 12 devices can join, change the queue, control playback and choose **Make main** beside a device to move the stage.

The main stage plays continuously on its own audio clock. Other devices stream their own mixes and follow the stage. They adjust gradually for small clock differences and can catch up automatically after sleep or a connection interruption. If a TV or Bluetooth device has a fixed delay the browser cannot measure, open **Party → Sound timing** on that device. Drag left to play sound earlier or right to play it later, up to 1.5 seconds either way. The slider shows the adjustment in milliseconds. Tap the clock on the left to reset it to zero. The browser remembers that adjustment across songs. Microphones and speaker selection stay local.

Only the person who starts the party pays for playback. The usual [credit rules](ACCOUNTS.md#credit-rules) apply once per performance, even if a guest chooses the song or takes over the main stage. Guests can queue library songs. Ask the host to prepare new recordings.

Once the TV is the main stage, you can lock your phone, switch apps or close the tab. The TV keeps playing the queue on the host’s credits. Reopen Pjevo in the same browser or refresh the page to rejoin with your device name and personal mix. Pjevo picks up the current song and leaves the TV in control. If the browser blocks audio after a reload, tap **Play** to enable sound on that device.

Use **Leave party** to return to your personal queue. Hosts can choose **End party → End for everyone** to stop playback and invalidate the code. The party also ends if the last host device explicitly leaves or loses its account session, all devices disconnect for two minutes, or the server restarts. A device that loses contact for 30 seconds drops out of the list. If it was the main stage, another connected device takes over.

## Add a song

- **Import music** accepts a local audio file and optional UTF-8 `.lrc` file. Press **Create karaoke mix**, then follow progress under **Requests**. Recordings must be 150 MiB or smaller and at most 20 minutes long. Try a short MP3, M4A, FLAC or WAV first.
- **Explore** and search use the connected catalogs. Choose **Videos** when a plugin supports video search. You can also paste a supported link into the main or queue search. **Request** adds one song when audio is available. Preparation starts without leaving the list. You can request several tracks in succession. Pjevo keeps the order of your clicks even if responses arrive out of order. Use **Save request only** to defer a download. If the recording is already in your library, choose **Sing**.
- If the provider reports a recording as unavailable, Pjevo can try up to two alternate recordings within the same request. After a successful download, both links open the same song and the queue position stays intact. The request shows **Alternate recording**. Rate limits and network errors do not trigger this search.
- **Requests → Attach audio** associates a local recording with an existing request. Use the same version of the recording as the lyric sheet for the best synchronization.
- Only request recordings you have permission to retrieve, store and process. Check the provider’s terms and the rights for the recording. Availability varies by provider. If retrieval fails, retry or attach your own recording.

Catalog results display rounded **plays** or **views** when available. The browser can reuse counts for an exact recording ID for 24 hours. Search and queue search default to **Popularity**. Each section shows the largest public counts first, then songs without counts ordered by local playback time. Ties keep their original order. Switch to **Relevance** to see the source order.

### Track a request

**Requests → Active** shows your requests, imports and repairs in processing order. Each card shows the current step, overall progress, milestones and any available wait estimate. Hover over a milestone to see its status. On a shared installation, counts and positions include only your requests. Wait estimates include all work ahead of you.

When several people request the same recording, Pjevo processes it once and everyone can follow its progress. Each account reserves 10 credits when it starts or joins processing. Repeat requests and automatic retries keep the same reservation. Pjevo charges each account when the song is ready. If processing fails, Pjevo releases every requester’s reservation. A manual retry reserves credits only for the person who starts it.

Choose **Cancel request** on a saved or queued song and confirm its title. This releases any credits reserved for your request. If someone else requested the same recording, it stays in their requests and remains queued for processing. Canceling the last request removes the song and any attached audio. Once the processor starts, cancellation is unavailable, even if progress still reads 0%.

Each active percentage moves between worker updates using recent progress and the estimated speed of that step. Estimates ease near the end and stop at 99% or earlier if the worker stops reporting. A completed step briefly shows 100% before the check mark takes over. A finished request shows 100% before leaving **Active**. You can play the song as soon as the server confirms it is ready.

If a service reports a rate limit, **Active** shows the paused step and automatic retry countdown. Pjevo continues with other eligible requests. When the wait ends, the job is eligible again at its original priority. A running vocal separation can finish first. The same request, saved recording and feedback survive an app restart.

**Requests → Completed** opens directly at `/requests/completed`. Each recording you requested or reported appears once with your latest repair outcome, if any. Completed requests are ordered by completion time when available, with request time as the fallback for older records. Everyone can still browse and play ready recordings in **Songs**.

Reviewers see all requests and the full processing order. Each row identifies the requester or repair reporter by display name and a short account ID. Open song details for full IDs. Older entries without a reliable account link show an unknown requester.

See [how Pjevo schedules requests](DEVELOPMENT.md#request-processing) for queue priority, retries and wait estimates.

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

Pjevo first uses a supplied LRC file. For catalog requests, the provider can supply matched lyrics with line or word timings. Pjevo checks the timing against the recording's duration. For local imports, you can [enable lyric lookup](DEVELOPMENT.md#lyric-alignment).

Verified synced lyrics take priority over any generated draft, including a large-model transcription. When connected and idle, Pjevo checks catalog recordings with missing or generated lyrics up to once a day. It checks again even if plain lyrics are cached. It skips manually edited lyrics, existing synced versions and songs whose previous version you restored. A different recording or an uncertain match leaves the current version in place.

When a timed sheet is unavailable, Pjevo can use matched plain lyrics to suggest vocabulary to the local model and recover spelling within recognized phrases. It caches the reference privately with the recording for later checks. If no source matches, it transcribes the vocals directly. A draft can have missing words or incorrect timings and remains editable.

When a matching sheet provides timed lines, Pjevo keeps the exact text and matches each word to the saved vocals. The song is playable while this runs. New requests take priority over the background pass through the library. Opening a song moves it ahead of other songs waiting for word timing. The pass runs locally without another download or a paid API call.

The player highlights words as they arrive. During pauses within a line, Pjevo checks the vocal track for separate phrases. It stops the fill after the last sung word and resumes on the following vocal onset. The catalog text and original line timing remain available.

For intros and breaks of at least two seconds, **Vocals in** counts down to the first line after the pause. The badge starts filling as soon as the space above that line scrolls into view, even while you’re singing an earlier line. It keeps filling as the line moves into focus and disappears when the vocals start. Pjevo shows one such countdown at a time. The fill follows playback, pauses, seeks and lyric delay. For breaks longer than five seconds, a glow pulses around the badge during each of the last three seconds. Reduced motion keeps the fill and skips the pulses. The badge uses the upcoming singer’s color when available and the player accent otherwise.

Musical note placeholders stay in the source and are hidden on stage. If the alignment is uncertain, that line keeps its catalog timing. To compare during playback, open **Mix** and switch between **Aligned** and **Catalog**. Recording credits identify the timing model.

In **Mix**, drag **Lyric delay** left to show lyrics earlier or right to show them later. The slider moves in 10 ms steps, up to 1,500 ms in either direction. Pjevo remembers the delay for each song. Tap the clock to reset it to zero.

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

Pjevo can miss quick exchanges or mistake a change in one voice for a new singer. If that happens, [report a missed change](#feedback-and-repairs) at the point where the next singer should come in.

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

- Each browser remembers its own play queue. Everyone using this library contributes to the same recommendations.
- **Often queued next** ranks songs by how often they followed this track, breaking ties by the most recent choice. Explicit adds, requests and reorders count. Automatic playback and repeated event deliveries do not increase the count. Reordering does not erase prior choices.
- After locally learned matches, **From the music catalog** offers suggestions from compatible plugins. The server caches successful lookups for 24 hours. Remaining ready library songs follow. They are also available offline. The current song and songs already queued are excluded.

## Feedback and repairs

In the player, thumbs up saves a **Good** rating immediately. Thumbs down opens **Feedback** with an icon and label for each issue. Select one or more issues, add an optional note and choose **Send report**. Once the report is saved, the panel closes and **Report sent** appears briefly under the song title. Playback continues while the repair runs in the background. Song details stay open if you have unsaved edits. If saving fails, the report stays open for a retry.

**Instrumental** marks a recording with no detected singing. When no lyrics are available, Pjevo checks both isolated vocal tracks against the full recording. If both stay nearly silent, it skips transcription and singer analysis. Short or uncertain recordings continue through normal processing. If you hear singing on a track marked **Instrumental**, choose **Feedback → This song has vocals** to request a lyric repair.

For a missed singer change, tap thumbs down at the handoff and choose **Wrong vocal part**. Pjevo keeps the time you opened the panel, even as the song continues. Choose **Use current time** to move the mark. When reporting from **Songs → …** without a playback position, enter the time as minutes and seconds (for example, `1:44`) or whole seconds.

Lyric and mix repairs take priority over new imports. Pjevo finishes the current song, checks reported songs in order, then resumes the import queue. **Process next** still chooses the next import. Downloads, decoding and lyric lookups can continue during a repair.

On the hosted service, the first report for a song starts preparing a private copy of the unmodified recording. Reviewers can choose **Open preview** and listen to available mixes while the recording is being prepared. The preview updates automatically. Choose **Recording** and press play to hear the unmodified audio. Once the recording is ready, **Play at** opens a report at the marked time.

All open reports for a song share the same copy. Closing the last report ends reviewer access immediately. Pjevo keeps the copy for an hour in case another report arrives, then removes it after verifying the original source and playback files. Reporting a song never interrupts karaoke playback.

A part-only check can run while other songs are being prepared. Updated singer colors, turns and mixer controls appear without reloading the audio. A new part uses the existing vocal track. The check does not create an additional audio stem.

Pjevo applies a successful repair automatically once it verifies the result and confirms the song has not changed during processing. Updated lyrics can appear during playback. An open lyric edit stays intact. A repaired mix loads on pause or replay so the current performance can continue.

Choose **Try fix** under **Requests → Completed** or **Try fixed song** in song details to sing the result. **Restore previous version** in the song details undoes the repair while it is still current. If Pjevo cannot verify a correction, it keeps the current version.

See [how repairs work](DEVELOPMENT.md#repairs) and [what online checks share](DEVELOPMENT.md#connected-features).
