# Smaller audio transfers for Pjevo

## Recommendation

Start with **one 128 kbps stereo Opus stream for Karaoke**. Render the instruments and combined backing together when the Mac processor prepares a song. Keep FLAC for repairs, analysis and fallback. The web player can continue to schedule short decoded sections on its shared audio clock.

The browser cache is a separate improvement. Today it can reuse previously requested FLAC ranges after the server authorizes a new play. The compressed renditions below are a proposal for reducing the first transfer.

## Measurements

I tested [Bad Side by Rxbyn](https://www.jamendo.com/track/1556580/bad-side), a 216.56-second [CC BY 3.0](https://creativecommons.org/licenses/by/3.0/) demo from [JamendoLyrics](https://huggingface.co/datasets/jamendolyrics/jamendolyrics). The source was an MP3. I separated it locally with Pjevo, applied the processor’s 0.70 gain, encoded 24-bit FLAC and rendered the Karaoke mix at unity gain. The separator produced a lead, backing and instrumental track. The doubles detector found no additional track.

These are decimal MB of audio for one uninterrupted listen with an empty cache. They include container overhead and exclude HTTP headers, artwork, seeks and mid-song mix changes. The stored original and three FLAC stems together took 162.13 MB. A normal Karaoke play uses only two of those stems.

| Playback | Audio sent | MB |
| --- | --- | ---: |
| Current Karaoke | FLAC instruments and backing | 79.88 |
| Current full mix | Three FLAC stems | 117.90 |
| Karaoke, lower data use | Stereo Opus at 96 kbps | 2.73 |
| Karaoke, recommended | Stereo Opus at 128 kbps | 3.63 |
| Karaoke, higher quality setting | Stereo Opus at 160 kbps | 4.53 |
| Adjustable Karaoke | Instruments at 96 and backing at 48 kbps | 4.01 |
| Adjustable Karaoke | Instruments at 128 and backing at 48 kbps | 4.92 |
| Three independent faders | Instruments at 96, backing and lead at 48 kbps each | 5.26 |
| Three independent faders | Instruments at 128, backing and lead at 64 kbps each | 7.29 |

I used FFmpeg 4.4 with stereo 48 kHz PCM and `-c:a libopus -vbr constrained -b:a 128k -f ogg`, varying the bitrate as indicated. The first section covers 1.5 seconds and subsequent sections cover up to four seconds. Each includes up to 80 ms of preceding audio for decoder history and 20 ms of trailing audio for a short crossfade. At 128 kbps the first section was 25,383 bytes and the first 9.5 seconds totaled 159,635 bytes.

In Playwright Chromium 151 and WebKit 26.5, all 55 sections decoded to the expected lengths. Trimming the extra samples yielded 10,394,652 stereo frames in each browser. A separate four-second AAC/M4A test decoded in Chromium and failed in this WebKit build. This test measures size and timing. It cannot establish perceived quality, seamless live transitions or compatibility on every phone.

## Choosing the stream

- **Presets** can each use a single render. Use the existing instrumental alone for Instrumental. For Original, use the source only when it matches the published mix. Render Guide with the lead at 25% or add the lead on demand over Karaoke.
- **Custom mixer** can load the independent parts only when needed. Preserve stereo for backing vocals. Use the combined backing while harmony and doubles have equal gain. On a fader change, prepare the replacement at the current song position and crossfade on the shared clock. Avoid playing a premix and its component parts at full gain together.
- **Adaptive quality** should use one total bandwidth budget for all audible streams. Start with 96 and 128 kbps preset versions. Drop a tier when a refill threatens to exhaust the buffer. Move up after several timely refills. Keep all versions aligned to the same sample boundaries. Consider 160 kbps once listening tests justify the extra storage.
- **A strict 5 MB limit** requires checking the actual encoded sizes against duration. At 128 kbps, five minutes already needs 4.80 MB before packaging. Use a smaller rendition for longer songs and reserve space for overhead. Switching mixes, repeated seeks and four simultaneous stems can exceed the target. An arbitrary duration cannot have both a fixed byte ceiling and a guaranteed quality floor.

## Delivery and rollout

Pack each rendition into one private, versioned object with a small index of byte offsets, start samples and trim lengths. Fetch just the indexed sections with the existing grant and byte-range checks. Retain the rolling buffer and cancel unused parts. Independently decodable sections fit [Web Audio’s complete-file decoding requirement](https://developer.mozilla.org/en-US/docs/Web/API/BaseAudioContext/decodeAudioData). The [Ogg Opus specification](https://www.rfc-editor.org/rfc/rfc7845.html#section-4.6) describes decoder history for seeks.

Pilot new recordings first and backfill popular versions after testing. Compare real devices, headphones and speakers using level-matched FLAC and compressed vocals, cymbals and dense choruses. Check clicks at joins, timing after seeks, unmute delay, bytes per play and stalls. Keep fallback available for older browsers and recordings.

## Industry references

[Spotify](https://support.spotify.com/us/article/audio-quality/) lists 128 and 256 kbps AAC for its web player and automatic quality on native clients. [YouTube Music](https://support.google.com/youtubemusic/answer/9076559?hl=en) lists 48, 128 and 256 kbps AAC and Opus tiers. These rates are for a complete song mix. [Apple’s HLS guidance](https://developer.apple.com/streaming/hls-authoring-specification-for-apple-devices.html) supports multiple audio bitrates and recommends aligned segment boundaries. [Moises](https://help.moises.ai/hc/en-us/articles/8583454469276-How-to-Upload-and-Edit-your-track-using-Moises) documents independent track controls. Its guide does not specify how it delivers those tracks.
