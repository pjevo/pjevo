# Smaller audio transfers for Pjevo

## Hosted playback

Pjevo keeps the source recording and any lossless parts that the processor cannot reproduce exactly. The Mac processor creates two indexed packs per published version. Both use stereo 48 kHz Opus with constrained variable bitrate. Original, Guide, Karaoke and Instrumental use 96 or 128 kbps. Individual vocal streams use 48 or 64 kbps. Original is the sum of the published parts so approved repairs are audible. Guide adds lead at 25% to Karaoke. Recordings without stems use the original alone.

The player requests just the first 1.5 seconds, then up to four seconds per refill within its ten-second window. Each range contains an independently decodable Ogg stream. The encoder reuses packets from a continuous encode and the player blends a 20 ms overlap after up to 80 ms of decoder history. A seek can start directly in the target section. All parts use a shared clock, including on 44.1 kHz output devices.

With all other parts at 100%, lead levels of 0%, 25% and 100% use the single Karaoke, Guide and Original renders respectively. Other lead levels use Karaoke plus the isolated Lead stream. Karaoke already includes backing vocals, doubles and instruments. Moving between custom lead levels only changes gain. Independent adjustments and singer cues use separate parts on the same timeline.

While playing a custom lead mix, focusing, pressing or dwelling over another fader can prepare its current section. Touch starts this work on finger-down. Save-Data disables speculative preparation. The old mix keeps playing until the new parts are ready, then the player crossfades on the same clock. A direct tap on an uncached part still needs a network round trip.

When switching to individual parts within 1.5 seconds of a boundary, the player checks whether the next section can wait for normal refill. It requires at least half a second and more than twice the estimated time to fetch and decode the missing high-quality ranges. It checks again after decoding the current section. With insufficient time or an unknown transfer rate, it prepares both sections before switching. The ten-second buffer limit and quality policy stay the same.

The player uses actual pack sizes to favor a preset under 5 MB and respects Save-Data. Custom lead levels keep the same initial quality choice as the three independent streams so the bandwidth saving comes from fewer streams. The network estimate counts only the bytes still needed. A slow refill lowers the quality for the audible mix together. An upgrade requires three timely refills and enough headroom. The player reuses decoded sections when possible. A failed section can retry once at the other quality. Access denials and rate limits do not trigger this retry.

## Lossless recovery and browser fallback

The Mac verifies each retained source and reruns the original decode and separation offline. Only identical 8 MiB chunk hashes qualify a FLAC for removal. Audio repairs keep their corrected stems. A future repair or pack rebuild fetches the source and retained tracks and checks rebuilt lossless inputs against the recorded hashes. A different model or encoder can invalidate this check. Preserve the processor build and model versions when upgrading.

The player starts a small local Web Audio probe without waiting for it at play time. It uses native Ogg Opus decoding when supported. If the probe fails, it warms the self-hosted WebAssembly decoder in a dedicated worker. A real section that fails native decoding or has unexpected sample counts can use this decoder with the same bytes. Only the decoder worker has permission to compile WebAssembly. Both paths use the same timeline and byte ranges.

A reviewer streams the high-quality Opus mixes. The first pending report also queues a private 128 kbps copy of the unmodified recording. A separate processor task reads a verified original FLAC or reconstructs it from the retained source. It needs no separation model and can run alongside the repair. It checks the recovered audio and reads back the upload before publishing. Opening a preview never triggers encoding. If the processor is offline or busy, the preview shows the recording's status and lets the reviewer choose an available mix.

Pending reports across all versions of a song share this copy. Review media requires a pending report and reviewer credentials, and responses disable caching. Resolving the last report ends access immediately. A new report within an hour reuses the copy. After that grace period the service rechecks reports, ownership, recovery proofs and both playback qualities before retiring the review file. The retained source and protected masters remain available for future reviews and repairs.

Run `node web/e2e/compact.mjs` with the processor Python environment and Playwright installed after building the web app. It exercises bounded loads, seeks and reviewer playback with native decoding, forced WebAssembly and legacy data.

A custom mix requests only audible channels, including upcoming automatic vocal cues. Harmony and doubles share the combined backing render while their gains match. A change of source keeps the old mix playing until the replacement is ready, then fades between aligned samples over 30 ms. Moving an already active fader adjusts gain directly. The play grant, listening counter and song clock stay in place.

Audio URLs include the source version and pack generation. Browsers can store byte ranges privately. Each reuse must revalidate with a current play grant before the server may return a 304. Browser eviction and support for partial-response caching vary.

## Pre-rollout measurements

I tested [Bad Side by Rxbyn](https://www.jamendo.com/track/1556580/bad-side), a 216.56-second [CC BY 3.0](https://creativecommons.org/licenses/by/3.0/) demo from [JamendoLyrics](https://huggingface.co/datasets/jamendolyrics/jamendolyrics). The source was an MP3. I separated it locally with Pjevo, applied the processor’s 0.70 gain, encoded 24-bit FLAC and rendered the Karaoke mix at unity gain. The separator produced a lead, backing and instrumental track. The doubles detector found no additional track.

These are decimal MB of audio for one uninterrupted listen with an empty cache. They include container overhead and exclude HTTP headers, artwork, seeks and mid-song mix changes. The stored original and three FLAC stems together took 162.13 MB. A normal Karaoke play uses only two of those stems.

| Playback | Audio sent | MB |
| --- | --- | ---: |
| Legacy Karaoke | FLAC instruments and backing | 79.88 |
| Legacy full mix | Three FLAC stems | 117.90 |
| Karaoke, lower data use | Stereo Opus at 96 kbps | 2.73 |
| Karaoke, recommended | Stereo Opus at 128 kbps | 3.63 |
| Karaoke, higher quality setting | Stereo Opus at 160 kbps | 4.53 |
| Adjustable Karaoke | Instruments at 96 and backing at 48 kbps | 4.01 |
| Adjustable Karaoke | Instruments at 128 and backing at 48 kbps | 4.92 |
| Three independent faders | Instruments at 96, backing and lead at 48 kbps each | 5.26 |
| Three independent faders | Instruments at 128, backing and lead at 64 kbps each | 7.29 |

I used FFmpeg 4.4 with stereo 48 kHz PCM and `-c:a libopus -vbr constrained -b:a 128k -f ogg`, varying the bitrate as indicated. The first section covers 1.5 seconds and subsequent sections cover up to four seconds. Each includes up to 80 ms of preceding audio for decoder history and 20 ms of trailing audio for a short crossfade. At 128 kbps the first section was 25,383 bytes and the first 9.5 seconds totaled 159,635 bytes.

In Playwright Chromium 151 and WebKit 26.5, all 55 sections decoded to the expected lengths. Trimming the extra samples yielded 10,394,652 stereo frames in each browser. A separate four-second AAC/M4A test decoded in Chromium and failed in this WebKit build. This test measures size and timing. It cannot establish perceived quality, seamless live transitions or compatibility on every phone.

## Limits and checks

Five minutes at 128 kbps already takes 4.80 MB before packaging. Long songs, repeated seeks, mix changes and several simultaneous parts can exceed 5 MB. File sizes measure bandwidth. They do not establish perceived quality.

Run `node web/e2e/opus-mix.mjs` after building the web app with the processor Python environment active and Playwright installed. It creates separated test tones, runs the production encoder and measures output in Chromium, WebKit and Firefox through preset changes, unmuting, split vocals, seek and fallback. The browser decodes complete Ogg sections as required by [Web Audio](https://developer.mozilla.org/en-US/docs/Web/API/BaseAudioContext/decodeAudioData). The [Ogg Opus specification](https://www.rfc-editor.org/rfc/rfc7845.html#section-4.6) describes decoder history for seeks.

## Industry references

[Spotify](https://support.spotify.com/us/article/audio-quality/) lists 128 and 256 kbps AAC for its web player and automatic quality on native clients. [YouTube Music](https://support.google.com/youtubemusic/answer/9076559?hl=en) lists 48, 128 and 256 kbps AAC and Opus tiers. These rates are for a complete song mix. [Apple’s HLS guidance](https://developer.apple.com/streaming/hls-authoring-specification-for-apple-devices.html) supports multiple audio bitrates and recommends aligned segment boundaries. [Moises](https://help.moises.ai/hc/en-us/articles/8583454469276-How-to-Upload-and-Edit-your-track-using-Moises) documents independent track controls. Its guide does not specify how it delivers those tracks.
