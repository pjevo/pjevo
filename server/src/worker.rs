use crate::eta::{MixStage, Phase};
use crate::library::*;
use crate::lyric_context::{self, LyricContext};
use crate::retry::{self, Retry};
use anyhow::{Context, Result, bail, ensure};
use serde_json::Value;
use std::{env, fs, path::Path, process::Stdio};
use tokio::{
    io::AsyncWriteExt,
    process::Command,
    time::{Duration, Instant, timeout},
};

pub fn offline() -> bool {
    env::var("PJEVO_OFFLINE").is_ok_and(|v| v == "1")
}
pub fn transcribe() -> bool {
    env::var("PJEVO_TRANSCRIBE").is_ok_and(|v| v == "1")
}
pub fn import_lyrics() -> bool {
    crate::providers::metadata_lyrics() && env::var("PJEVO_IMPORT_LYRICS").is_ok_and(|v| v == "1")
}
pub async fn run(
    cmd: &mut Command,
    label: &str,
    secs: u64,
    input: Option<Vec<u8>>,
) -> Result<Vec<u8>> {
    run_reporting(cmd, label, secs, input, |_| {}).await
}

// Keep only the last diagnostic and a bounded chunk of the current line.
// Never pass a truncated line or a continuation to a progress parser.
async fn report_stderr(
    stream: impl tokio::io::AsyncRead + Unpin,
    mut on_line: impl FnMut(&str) + Send,
) -> std::io::Result<String> {
    use tokio::io::{AsyncBufReadExt, AsyncReadExt, BufReader};
    const LIMIT: usize = 16 * 1024;
    let mut reader = BufReader::new(stream);
    let mut chunk = Vec::new();
    let mut last = String::new();
    let mut continuation = false;
    loop {
        chunk.clear();
        let n = (&mut reader)
            .take(LIMIT as u64)
            .read_until(b'\n', &mut chunk)
            .await?;
        if n == 0 {
            return Ok(last);
        }
        let partial = n == LIMIT && !chunk.ends_with(b"\n");
        if !continuation {
            let text = String::from_utf8_lossy(&chunk);
            let line = text.lines().next().unwrap_or_default();
            if !partial {
                on_line(line);
            }
            if !line.is_empty() {
                last.clear();
                last.extend(line.chars().take(360));
            }
        }
        continuation = partial;
    }
}

pub(crate) async fn run_reporting(
    cmd: &mut Command,
    label: &str,
    secs: u64,
    input: Option<Vec<u8>>,
    on_line: impl FnMut(&str) + Send,
) -> Result<Vec<u8>> {
    // Let the server coordinate terminal interrupts. Otherwise FFmpeg and
    // other children can exit before the stop signal reaches the scheduler,
    // causing an intentional pause to be recorded as a failed song.
    #[cfg(unix)]
    cmd.process_group(0);
    crate::providers::sanitize(cmd);
    let mut child = cmd
        .env_remove("PJEVO_PROVIDER_TOKEN")
        .env_remove("PJEVO_PROVIDER_PROFILE_JSON")
        .env_remove("PJEVO_PROVIDER_PROFILE")
        .kill_on_drop(true)
        .stdin(if input.is_some() {
            Stdio::piped()
        } else {
            Stdio::null()
        })
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .with_context(|| format!("{label} could not start. Check the local installation"))?;
    // Drain both output pipes even while the child is still accepting input.
    // All three futures share the child's deadline and cancellation lifetime.
    let stdin = input.zip(child.stdin.take());
    let stderr = child.stderr.take().unwrap();
    let (out, last, ()) = timeout(Duration::from_secs(secs), async move {
        tokio::try_join!(
            child.wait_with_output(),
            report_stderr(stderr, on_line),
            async move {
                if let Some((data, mut pipe)) = stdin {
                    let _ = pipe.write_all(&data).await;
                }
                Ok(())
            }
        )
    })
    .await
    .with_context(|| format!("{label} timed out. Try again later"))??;
    if !out.status.success() {
        let last = if last.is_empty() {
            "Unknown error"
        } else {
            &last
        };
        bail!("{label} failed. {last}");
    }
    Ok(out.stdout)
}
mod alternate;
mod checkpoint;
mod pipeline;
pub(crate) use pipeline::{download_limit, eligible_download, worker};

// A bulk request can fit as compressed sources but exceed the volume when
// expanded to four lossless tracks. Leave room for in-flight work to finish.
pub(crate) fn waiting_for_space(app: &Library) -> bool {
    fs2::available_space(&app.dir).unwrap_or(0) < 5 * 1024 * 1024 * 1024
}

// A claim is persisted before I/O, so a restart never retrieves an
// interrupted source again without an explicit retry.
fn claim_next(app: &App, active: &[String]) -> Result<Option<(String, String)>> {
    let c = app.conn.lock().unwrap();
    // Send only one probe after a blocked download window. Restore the
    // configured parallelism once the service accepts a download again.
    if let Some(wait) = retry::saved(&c, "video")?
        && (wait.retry_at > now() || !app.timing.lock().unwrap().downloads.is_empty())
    {
        return Ok(None);
    }
    for job in crate::order::pending(&c, app, active)? {
        let mut d = job.details;
        if !job.authorized
            || job.wait.is_some()
            || active.contains(&d.song.id)
            || !eligible_download(app, &d.song)
        {
            continue;
        }
        let id = d.song.id.clone();
        let video = d.song.external_id.clone().unwrap();
        d.song.retry = None;
        d.song.stage = "Retrieving audio".into();
        save(&c, &mut d)?;
        return Ok(Some((id, video)));
    }
    Ok(None)
}
fn defer(app: &App, id: &str, wait: &Retry) -> Result<()> {
    app.change(id, |d| {
        if d.song.status == "processing" {
            d.queue();
            d.song.retry = Some(wait.clone());
        }
        Ok(())
    })?;
    Ok(())
}

fn finish_prefetch(app: &App, id: &str, result: Result<()>) -> Result<()> {
    if let Err(e) = &result
        && let Some(wait) = e.downcast_ref::<Retry>()
    {
        return defer(app, id, wait);
    }
    if result.is_ok() {
        retry::recovered(&app.conn.lock().unwrap(), "video")?;
    }
    app.change(id, |d| {
        match result {
            Ok(()) => d.song.stage = "Queued".into(),
            Err(err) => {
                d.song.status = "failed".into();
                d.song.error = Some(err.to_string());
            }
        }
        Ok(())
    })?;
    Ok(())
}
async fn download(app: &App, id: &str, folder: &Path, video: &str) -> Result<()> {
    let song = app.get(id)?.song;
    ensure!(
        song.external_id.as_deref() == Some(video),
        "Recording changed"
    );
    // All attempts share the original slot and shutdown deadline.
    timeout(Duration::from_secs(240), async {
        let error = match download_one(app, &song, folder).await {
            Ok(()) => return Ok(()),
            Err(error) if error.is::<Retry>() => return Err(error),
            Err(error) => error,
        };
        if alternate::unavailable(&error) {
            match alternate::try_other(app, &song, folder).await {
                Ok(true) => return Ok(()),
                Err(wait) if wait.is::<Retry>() => return Err(wait),
                Ok(false) => bail!("{error} No matching public alternate was available. You can attach a local audio file instead."),
                Err(_) => bail!("{error} Could not retrieve an alternate. Retry later or attach a local audio file."),
            }
        }
        bail!("{error} You can attach a local audio file instead.")
    }).await.context("Recording retrieval timed out. Try again later")?
}

async fn download_one(app: &App, song: &Song, folder: &Path) -> Result<()> {
    ensure!(
        crate::providers::enabled(),
        "Recording retrieval is disabled. Attach a recording instead."
    );
    let temp = folder.join(format!("_download-{}", uid()));
    let _cleanup = Scratch(&temp);
    fs::create_dir_all(&temp)?;
    let video = song.external_id.as_deref().context("Missing video ID")?;
    let source = temp.join("source");
    let meta = crate::providers::audio(app, song, &source).await?;
    // Keep both link identities and the source together. A concurrent request
    // may have claimed this video while the audio was in flight.
    let mut c = app.conn.lock().unwrap();
    let tx = c.transaction()?;
    let mut d = find(&tx, &song.id)?.context("Song not found")?;
    if d.song.external_id != song.external_id {
        ensure!(
            song.requested_external_id == d.song.external_id && find_video(&tx, video)?.is_none(),
            "Recording already requested"
        );
        d.song.requested_external_id = d.song.external_id.replace(video.to_owned());
        d.song.catalog_source = song.catalog_source.clone();
        d.song.cover = song.cover.clone();
        d.song.duration = song.duration;
        d.song.artist = song.artist.clone();
        d.song.artists = song.artists.clone();
        d.song.album = song.album.clone();
        d.song.title = song.title.clone();
    }
    let field = |k: &str| meta[k].as_str().unwrap_or_default().trim();
    if d.song.catalog_placeholder().as_ref() == Some(&d.song.title) {
        let title = if field("track").is_empty() {
            field("title")
        } else {
            field("track")
        };
        if !title.is_empty() {
            d.song.title = title.to_string();
        }
    }
    if d.song.artist == "Unknown artist" {
        d.song.artist = if field("artist").is_empty() {
            field("uploader")
        } else {
            field("artist")
        }
        .to_string();
    }
    if let Some(album) = crate::clean(Some(field("album").to_owned())) {
        d.song.album = album;
    }
    let artists = crate::providers::clean_artists(&meta["artists"]);
    if !artists.is_empty() {
        d.song.artists = artists;
    }
    save(&tx, &mut d)?;
    let target = folder.join("source");
    fs::rename(&source, &target)?;
    if let Err(error) = tx.commit() {
        let _ = fs::rename(&target, &source);
        return Err(error.into());
    }

    Ok(())
}

pub fn parse_lrc(raw: &str, duration: f64) -> Vec<Line> {
    let mut lines = vec![];
    let mut offset = 0.;
    for s in raw.trim_start_matches('\u{feff}').lines().take(8000) {
        let mut line = s.trim();
        let mut starts = vec![];
        while let Some((tag, rest)) = line.strip_prefix('[').and_then(|q| q.split_once(']')) {
            if let Some((a, b)) = tag.split_once(':') {
                if a.eq_ignore_ascii_case("offset") {
                    offset = b.trim().parse::<i32>().unwrap_or_default() as f64 / 1000.;
                }
                if let (Ok(m), Ok(t)) = (a.parse::<u32>(), b.parse::<f64>())
                    && (0.0..60.).contains(&t)
                    && m < 1440
                {
                    starts.push(m as f64 * 60. + t);
                }
            }
            line = rest.trim();
        }
        if !line.is_empty() && line.len() < 8192 {
            for start in starts.into_iter().take(50) {
                if lines.len() >= 8000 {
                    break;
                }
                lines.push(Line {
                    start,
                    end: start,
                    text: line.into(),
                    words: vec![],
                });
            }
        }
    }
    lines.sort_by(|a, b| a.start.total_cmp(&b.start));
    for l in &mut lines {
        l.start = (l.start - offset).max(0.);
    }
    lines.retain(|l| l.start < duration);
    for i in 0..lines.len() {
        let next = lines.get(i + 1).map(|l| l.start).unwrap_or(duration);
        lines[i].end = next.min(lines[i].start + 12.);
    }
    lines
}

pub(crate) enum CatalogMatch {
    Timed(Vec<Line>, String),
    Plain(LyricContext),
}

/// Only query the connected catalogs for a recording explicitly requested through the provider.
/// Local uploads have a separate, opt-in metadata-only path.
pub(crate) async fn catalog_timings(app: &App, song: &Song) -> Result<Option<CatalogMatch>> {
    if !crate::providers::enabled() || song.external_id.is_none() {
        return Ok(None);
    }
    let input = serde_json::json!({
        "externalId":song.external_id,"title":song.title,"album":song.album,
        "duration":song.duration,"artist":song.artist, "cooldowns":retry::cooldowns(app)?
    });
    let payload = crate::providers::request(app, "lyrics", &input, 22).await?;
    let found = parse_match(&payload, song.duration);
    if let Ok(value) = serde_json::from_slice::<Value>(&payload) {
        retry::check_response(app, &value, matches!(found, Some(CatalogMatch::Timed(..))))?;
    }
    Ok(found)
}

pub(crate) fn parse_match(payload: &[u8], duration: f64) -> Option<CatalogMatch> {
    let mut result: Value = serde_json::from_slice(payload).ok()?;
    let lines: Vec<Line> = serde_json::from_value(result.get_mut("lyrics")?.take()).ok()?;
    if lines.is_empty() {
        let context: LyricContext = serde_json::from_value(result).ok()?;
        return context.valid().then_some(CatalogMatch::Plain(context));
    }
    if lines.iter().any(|l| l.end > duration) {
        return None;
    }
    check_lines(&lines).ok()?;
    let credit = result["credit"].as_str()?.chars().take(300).collect();
    Some(CatalogMatch::Timed(lines, credit))
}

const LIMIT: f64 = 1200.;
const FORMATS: &str = "wav,mp3,flac,mov,mp4,m4a,3gp,3g2,mj2,matroska,webm,ogg,aac,aiff";
fn encoder(folder: &Path) -> Command {
    let mut cmd = Command::new("ffmpeg");
    cmd.current_dir(folder).args([
        "-nostdin",
        "-hide_banner",
        "-loglevel",
        "error",
        "-y",
        "-protocol_whitelist",
        "file",
    ]);
    cmd
}
async fn prepare_cover(
    app: &App,
    id: &str,
    folder: &Path,
    tmp: &Path,
    source_ready: bool,
) -> Result<()> {
    let artwork = folder.join("artwork");
    let song = app.get(id)?.song;
    if crate::providers::enabled()
        && !artwork.is_file()
        && lyric_context::authorized(app, &song)?
        && let Some(video) = song.external_id.as_deref()
    {
        match crate::providers::artwork(app, video).await {
            Ok(bytes) => {
                let _ = fs::write(&artwork, bytes);
            }
            Err(e) if e.is::<Retry>() => return Err(e),
            Err(_) => (),
        }
    }
    let image = if artwork.is_file() {
        "artwork"
    } else {
        // A standalone artwork retry may run after a storage restore.
        if !source_ready {
            crate::blob::hydrate(id, "source").await?;
        }
        "source"
    };
    let _ = run(
        encoder(folder).args([
            "-format_whitelist",
            &format!("{FORMATS},image2,jpeg_pipe,png_pipe,webp_pipe,mjpeg,apng"),
            "-i",
            image,
            "-an",
            "-map",
            "0:v:0",
            "-frames:v",
            "1",
            "-vf",
            "scale=900:900:force_original_aspect_ratio=decrease",
            "-q:v",
            "3",
            "-update",
            "1",
            tmp.join("cover.jpg")
                .to_str()
                .context("Invalid cover path")?,
        ]),
        "Cover",
        10,
        None,
    )
    .await;
    if tmp.join("cover.jpg").is_file() {
        fs::rename(tmp.join("cover.jpg"), folder.join("cover.jpg"))?;
    }
    Ok(())
}

pub(crate) async fn artwork_worker(app: App) {
    use rusqlite::OptionalExtension;
    if !crate::providers::enabled() {
        return;
    }
    loop {
        tokio::time::sleep(Duration::from_secs(5)).await;
        let next: rusqlite::Result<Option<String>> = app
            .conn
            .lock()
            .unwrap()
            .query_row(
                "SELECT song FROM artwork_retries a JOIN songs s ON s.id=a.song
            WHERE json_extract(s.body,'$.status')='ready'
            AND NOT EXISTS (SELECT 1 FROM provider_limits WHERE provider='artwork' AND retry_at>?)
            ORDER BY a.rowid LIMIT 1",
                [now() as i64],
                |r| r.get(0),
            )
            .optional();
        let Ok(Some(id)) = next else {
            continue;
        };
        if !valid_id(&id) {
            continue;
        }
        let folder = app.dir.join(&id);
        let tmp = folder.join(format!("_cover-{}", uid()));
        if fs::create_dir(&tmp).is_err() {
            continue;
        }
        let _clean = Scratch(&tmp);
        match prepare_cover(&app, &id, &folder, &tmp, false).await {
            Err(e) if e.is::<Retry>() => continue,
            Ok(()) if folder.join("cover.jpg").is_file() => {
                let _ = app.change(&id, |d| {
                    d.song.cover = Some(format!("/media/{id}/cover.jpg"));
                    Ok(())
                });
            }
            _ => {}
        }
        let _ = app
            .conn
            .lock()
            .unwrap()
            .execute("DELETE FROM artwork_retries WHERE song=?", [id]);
    }
}

pub(crate) fn has_audio_source(folder: &Path) -> bool {
    folder
        .join("source")
        .metadata()
        .is_ok_and(|m| m.is_file() && m.len() > 0)
}

async fn decode_source(app: &App, id: &str) -> Result<()> {
    crate::blob::hydrate(id, "source").await?;
    let folder = app.dir.join(id);
    ensure!(has_audio_source(&folder), "Missing or empty recording");
    let started = Instant::now();
    let bytes = run(
        Command::new("ffprobe").current_dir(&folder).args([
            "-v",
            "error",
            "-protocol_whitelist",
            "file",
            "-format_whitelist",
            FORMATS,
            "-show_entries",
            "format=duration:format_tags=title,artist,album,album_artist,albumartist,track,disc,date,year",
            "-of",
            "json",
            "source",
        ]),
        "Audio metadata",
        15,
        None,
    )
    .await?;
    let meta: Value = serde_json::from_slice(&bytes)?;
    let fmt = &meta["format"];
    if let Some(duration) = fmt["duration"].as_str().and_then(|s| s.parse::<f64>().ok()) {
        ensure!(
            duration <= LIMIT,
            "Choose a recording up to 20 minutes long"
        );
    }
    let tmp = folder.join("_decode");
    fs::create_dir_all(&tmp)?;
    let _clean = Scratch(&tmp);
    run(
        encoder(&folder).args([
            "-format_whitelist",
            FORMATS,
            "-threads",
            "1",
            "-i",
            "source",
            "-t",
            "1201",
            "-vn",
            "-map",
            "0:a:0",
            "-map_metadata",
            "-1",
            "-ac",
            "2",
            "-ar",
            "44100",
            "-c:a",
            "pcm_f32le",
            "_decode/original.wav",
        ]),
        "Audio decoding",
        180,
        None,
    )
    .await?;
    let duration = (fs::metadata(tmp.join("original.wav"))?
        .len()
        .saturating_sub(114) as f64
        / (44100. * 8.)
        * 1000.)
        .round()
        / 1000.;
    ensure!(
        (0.2..=LIMIT).contains(&duration),
        "Choose a recording between 0.2 seconds and 20 minutes"
    );
    if let Err(e) = prepare_cover(app, id, &folder, &tmp, true).await {
        if !e.is::<Retry>() {
            return Err(e);
        }
        // A missing thumbnail must not hold up the recording or lyrics.
        app.conn.lock().unwrap().execute(
            "INSERT OR IGNORE INTO artwork_retries(song) VALUES (?)",
            [id],
        )?;
    }
    app.change(id, |d| {
        d.song.duration = duration;
        if folder.join("cover.jpg").is_file() {
            d.song.cover = Some(format!("/media/{id}/cover.jpg"));
        }
        let tag = |key: &str| {
            fmt["tags"]
                .as_object()?
                .iter()
                .find(|(k, _)| k.eq_ignore_ascii_case(key))?
                .1
                .as_str()
                .map(|s| s.trim().chars().take(250).collect::<String>())
                .filter(|s| !s.is_empty())
        };
        if d.song.artist == "Unknown artist"
            && let Some(v) = tag("artist")
        {
            d.song.artist = v;
        }
        if d.song.album.is_empty()
            && let Some(v) = tag("album")
        {
            d.song.album = v;
        }
        let number = |name| {
            tag(name)?
                .split('/')
                .next()?
                .trim()
                .parse::<u16>()
                .ok()
                .filter(|n| *n > 0)
        };
        let mut tags = crate::music::Metadata::default();
        tags.album_artist = tag("album_artist").or_else(|| tag("albumartist"));
        tags.track = number("track");
        tags.disc = number("disc");
        tags.year = tag("date")
            .or_else(|| tag("year"))
            .and_then(|v| v.get(..4)?.parse().ok());
        // A replacement upload must not inherit the old file's track position.
        d.song.music = (tags != Default::default()).then_some(tags);
        if folder.join("use-title-tag").exists()
            && let Some(v) = tag("title")
        {
            d.song.title = v;
        }
        Ok(())
    })?;
    // Publish only a validated, closed WAV, never a partial FFmpeg output.
    fs::rename(tmp.join("original.wav"), folder.join("_decoded.wav"))?;
    app.timing
        .lock()
        .unwrap()
        .sample(id, Phase::Decode, started.elapsed().as_secs_f64());
    Ok(())
}
fn needs_lyrics(d: &Details) -> bool {
    !d.song.instrumental && (d.lyrics.is_empty() || d.lyrics_draft) && !d.lyrics_edited
}
fn missing_words(d: &Details) -> bool {
    d.lyrics.is_empty() && needs_lyrics(d)
}
async fn detect_instrumental(tmp: &Path) -> bool {
    // Both desktop and cloud run this same check on completed separation
    // output. A failed or unavailable detector must never suppress speech.
    let result = run(
        Command::new("python")
            .args(["-B", "tools/instrumental.py"])
            .arg(tmp),
        "Instrumental detection",
        60,
        None,
    )
    .await
    .and_then(|out| Ok(serde_json::from_slice::<bool>(&out)?));
    result.unwrap_or_else(|e| {
        eprintln!("Instrumental detection skipped: {e}");
        false
    })
}
fn same_recording(a: &Song, b: &Song) -> bool {
    a.id == b.id
        && a.title == b.title
        && a.artist == b.artist
        && a.external_id == b.external_id
        && a.duration == b.duration
}
async fn match_lyrics(app: &App, song: &Song) -> Result<Option<LyricContext>> {
    let id = &song.id;
    let folder = app.dir.join(id);
    let duration = song.duration;
    let d = if song.retry.is_some() {
        app.change(id, |d| {
            d.song.retry = None;
            Ok(())
        })?
    } else {
        app.get(id)?
    };
    let authorized = lyric_context::authorized(app, song)?;
    let use_catalog = authorized && crate::providers::enabled();
    let mut context = None;
    if needs_lyrics(&d) && same_recording(song, &d.song) {
        let mut lines = fs::read_to_string(folder.join("lyrics.lrc"))
            .map(|s| parse_lrc(&s, duration))
            .unwrap_or_default();
        let mut credit = None;
        if lines.is_empty() && authorized {
            context = LyricContext::load(&folder, &d.song);
        }
        if lines.is_empty() && use_catalog {
            // Plain references help when transcription is necessary, but
            // must never hide a newly available synced recording.
            let found = match catalog_timings(app, &d.song).await {
                Ok(found) => {
                    let _ = crate::feedback::catalog_refresh::mark_checked(
                        &app.conn.lock().unwrap(),
                        id,
                        now(),
                    );
                    found
                }
                Err(e) if e.is::<Retry>() => return Err(e),
                // An unavailable lyric service must not discard the downloaded
                // recording. Leave the draft eligible for the idle catalog pass.
                Err(_) => None,
            };
            if let Some(found) = found {
                match found {
                    CatalogMatch::Timed(timings, source) => {
                        lines = timings;
                        credit = Some(source);
                    }
                    CatalogMatch::Plain(reference) => {
                        let _ = reference.save(&folder, &d.song);
                        context = Some(reference);
                    }
                }
            }
        }
        if lines.is_empty() && !use_catalog && import_lyrics() && d.song.artist != "Unknown artist"
        {
            // Metadata only. A catalog ID attached to an upload isn't
            // authorization to disclose it or retrieve the recording.
            let input = serde_json::json!({"title":d.song.title,"artist":d.song.artist,
                "album":d.song.album,"duration":duration,"cooldowns":retry::cooldowns(app)?});
            match crate::providers::request(app, "lyrics", &input, 22).await {
                Ok(data) => match parse_match(&data, duration) {
                    Some(CatalogMatch::Timed(timings, source)) => {
                        lines = timings;
                        credit = Some(source);
                    }
                    Some(CatalogMatch::Plain(reference)) => context = Some(reference),
                    None => (),
                },
                Err(e) if e.is::<Retry>() => return Err(e),
                Err(_) => (),
            }
        }
        if !lines.is_empty() {
            app.change(id, |d| {
                if same_recording(song, &d.song) {
                    attach_sheet(d, lines, credit);
                }
                Ok(())
            })?;
        }
    }

    // A validated no-match is conclusive too. Decode alone doesn't tell
    // the estimator whether the catalog has finished looking up this song.
    app.timing.lock().unwrap().matched.insert(id.to_owned());
    Ok(context)
}
fn stage(app: &App, id: &str, phase: Phase, s: &str) -> Result<()> {
    let d = app.change(id, |d| {
        d.song.stage = s.to_owned();
        Ok(())
    })?;
    app.timing.lock().unwrap().stage(id, phase, d.song.duration);
    Ok(())
}
async fn process(app: &App, id: &str, ahead: Option<pipeline::Lookup>) -> Result<()> {
    let folder = app.dir.join(id);
    fs::create_dir_all(&folder)?;
    if !has_audio_source(&folder) {
        ensure!(
            app.get(id)?.song.stage != "Retrieving audio",
            "Retrieval was interrupted. Retry or attach local audio."
        );
        let authorized = app.conn.lock().unwrap().query_row(
            "SELECT EXISTS(SELECT 1 FROM acquisition WHERE id=?)",
            [id],
            |r| r.get::<_, bool>(0),
        )?;
        ensure!(
            authorized,
            "Attach a recording or confirm that you can retrieve this track"
        );
        ensure!(
            !offline(),
            "Offline mode is on. Attach a local recording or retry when online."
        );
        ensure!(
            crate::providers::enabled(),
            "Recording retrieval is disabled. Attach a recording instead."
        );
        bail!("Missing source recording. Retry or attach the file again.");
    }
    let decoded = folder.join("_decoded.wav");
    let predecoded = decoded.is_file();
    if !predecoded {
        stage(app, id, Phase::Decode, "Reading audio")?;
        decode_source(app, id).await?;
    }
    let tmp = folder.join("_work");
    let separated = checkpoint::begin(&folder, &tmp)?;
    // Deliberately clean up only on return. Dropping this future to pause
    // for an update must leave the complete decode and checkpoints intact.
    let result = finish_stems(app, id, ahead, &folder, &tmp, separated).await;
    if result.as_ref().is_err_and(|e| e.is::<Retry>()) {
        // A catalog can throttle while the split is in flight. Keep the
        // validated decode and any atomic separator checkpoint for resumption.
        // The foreground can decode beyond the rolling window to try another
        // catalog. Bound scratch growth during long outages on large queues.
        if predecoded
            || tmp.join("_vocals.checkpoint").exists()
            || tmp.join("lead.wav").exists()
            || !pipeline::decode_cache_full(app)?
        {
            fs::rename(tmp.join("original.wav"), &decoded)?;
        } else {
            fs::remove_dir_all(&tmp)?;
        }
    } else {
        let _ = fs::remove_dir_all(&tmp);
    }
    result
}

async fn finish_stems(
    app: &App,
    id: &str,
    ahead: Option<pipeline::Lookup>,
    folder: &Path,
    tmp: &Path,
    separated: bool,
) -> Result<()> {
    let stage = |phase, label| stage(app, id, phase, label);
    let d = app.get(id)?;
    let lyrics = async {
        if let Some(lookup) = ahead
            && let Ok((before, context)) = lookup.await
            && same_recording(&before, &d.song)
        {
            return context;
        }
        if !needs_lyrics(&d) {
            return Ok(None);
        }
        app.timing.lock().unwrap().matching = true;
        let result = match_lyrics(app, &d.song).await;
        app.timing.lock().unwrap().matching = false;
        result
    };
    if !separated {
        stage(Phase::Lead, "Separating lead and backing vocals")?;
    } else {
        stage(Phase::Save, "Resuming save")?;
    }
    app.notify.notify_one();
    let split = async {
        if !separated {
            if app.models.split.attached() {
                // Slot::call starts its timeout after a worker accepts the job.
                separate(app, id, tmp).await?;
            } else {
                timeout(Duration::from_secs(3600), separate(app, id, tmp))
                    .await
                    .context("Local separation timed out")??;
            }
            app.timing.lock().unwrap().split_done(id);
            checkpoint::completed(tmp)?;
        }
        Ok::<_, anyhow::Error>(())
    };
    // While a catalog is cooling down, first confirm that the alternative
    // supplied timings. Avoid spinning up the separator for each blocked job.
    let limits = retry::cooldowns(app)?;
    let context = if limits.get("music").is_some() || limits.get("lrclib").is_some() {
        let context = lyrics.await?;
        split.await?;
        context
    } else {
        tokio::try_join!(split, lyrics)?.1
    };
    // A very short or resumed separation can finish before the preceding
    // mix. Keep a single publishing lane so the queue cannot overtake itself.
    let _finish = app.finishing.lock().await;
    let mut candidate = app.get(id)?;
    let matches = |s: &Song| {
        s.title == d.song.title && s.artist == d.song.artist && s.external_id == d.song.external_id
    };
    let context = context.as_ref().filter(|_| matches(&candidate.song));
    if missing_words(&candidate) && context.is_none() && detect_instrumental(tmp).await {
        candidate = app.change(id, |d| {
            // A user could have attached lyrics during the detector run.
            if missing_words(d) {
                d.song.instrumental = true;
            }
            Ok(())
        })?;
    }
    let needs_draft = transcribe() && missing_words(&candidate);
    // The next split can start while this mix finishes, but never while
    // a transcription is still using the GPU. Wake the waiting scheduler.
    let release_split = || {
        if app.timing.lock().unwrap().release_split(id) {
            app.notify.notify_one();
        }
    };
    if needs_draft {
        stage(Phase::Transcribe, "Transcribing vocals locally")?;
        app.timing.lock().unwrap().mix_stage = Some(MixStage::Saving);
    } else {
        stage(Phase::Save, "Saving stems")?;
        release_split();
    }

    // Both branches read finalized WAVs. A pause cancels the waits together,
    // and playback can start only once both branches have returned.
    let sample = |phase, started: Instant| {
        let seconds = started.elapsed().as_secs_f64();
        app.timing.lock().unwrap().sample(id, phase, seconds);
    };
    let draft = async {
        if !needs_draft {
            return Ok::<_, anyhow::Error>(());
        }
        let started = Instant::now();
        match transcript(app, id, tmp, context).await {
            Ok(draft) => {
                sample(Phase::Transcribe, started);
                app.change(id, |d| {
                    if !draft.used_context || matches(&d.song) {
                        draft.attach(d, context);
                    }
                    Ok(())
                })?;
            }
            Err(e) => eprintln!("Lyrics unavailable for {id}: {e}"),
        }
        // If audio is still running, make its remaining step the foreground
        // stage. Release the timing lock before touching the library.
        let remaining = app.timing.lock().unwrap().mix_stage.take();
        match remaining {
            Some(MixStage::Saving) => stage(Phase::Save, "Saving stems")?,
            Some(MixStage::Parts) => stage(Phase::Parts, "Finding lead parts and doubles")?,
            _ => return Ok(()),
        }
        release_split();
        Ok(())
    };
    let mix = async {
        let started = Instant::now();
        candidate.audio = encode_stems(id, folder, tmp).await?;
        sample(Phase::Save, started);
        candidate.ready();
        if candidate.song.instrumental {
            return Ok(());
        }
        let advance = |step| app.timing.lock().unwrap().advance_mix(step);
        if !advance(MixStage::Parts) {
            stage(Phase::Parts, "Finding lead parts and doubles")?;
        }
        let started = Instant::now();
        if crate::vocals::prepare(app, &candidate).await {
            sample(Phase::Parts, started);
        }
        advance(MixStage::Done);
        Ok::<_, anyhow::Error>(())
    };
    tokio::try_join!(draft, mix)?;
    // Re-read through change so drafts and concurrent lyric edits survive.
    let candidate = app.change(id, |d| {
        d.audio = candidate.audio;
        d.ready();
        Ok(())
    })?;
    if crate::alignment::eligible(&candidate) {
        app.alignment.request(id);
    }
    Ok(())
}

async fn encode_stems(id: &str, folder: &Path, tmp: &Path) -> Result<Audio> {
    let encode = async |name: &'static str| {
        let wav = format!("{name}.wav");
        let flac = format!("{name}.flac");
        ensure!(
            tmp.join(&wav).is_file(),
            "The separator did not produce {name}"
        );
        run(
            encoder(tmp).args([
                "-i",
                &wav,
                "-filter:a",
                "volume=0.70",
                "-c:a",
                "flac",
                "-sample_fmt",
                "s32",
                "-compression_level",
                "3",
                &flac,
            ]),
            "Lossless encoding",
            300,
            None,
        )
        .await?;
        fs::rename(tmp.join(&flac), folder.join(&flac))?;
        Ok::<(), anyhow::Error>(())
    };
    // Two concurrent encoders keep peak memory and disk pressure predictable.
    tokio::try_join!(encode("original"), encode("lead"))?;
    tokio::try_join!(encode("backing"), encode("instrumental"))?;
    let path = |name: &str| format!("/media/{id}/{name}.flac");
    Ok(Audio {
        original: path("original"),
        lead: Some(path("lead")),
        backing: Some(path("backing")),
        instrumental: Some(path("instrumental")),
    })
}

fn attach_sheet(d: &mut Details, lyrics: Vec<Line>, credit: Option<String>) {
    if lyrics.is_empty() || d.lyrics_edited || (!d.lyrics.is_empty() && !d.lyrics_draft) {
        return;
    }
    d.lyrics = lyrics;
    d.credit = credit;
    d.transcription_model = None;
    d.repair_credit = None;
    d.lyrics_draft = false;
}

#[derive(serde::Deserialize)]
struct Transcript {
    lyrics: Vec<Line>,
    model: String,
    #[serde(default, rename = "usedContext")]
    used_context: bool,
}

impl Transcript {
    fn parse(data: &[u8]) -> Result<Self> {
        let draft: Self = serde_json::from_slice(data)?;
        check_lines(&draft.lyrics)?;
        ensure!(
            draft.model.starts_with("Whisper ")
                && draft.model.len() <= 64
                && draft
                    .model
                    .bytes()
                    .all(|c| c.is_ascii_alphanumeric() || matches!(c, b' ' | b'.' | b'-' | b'_')),
            "Invalid transcription model label"
        );
        Ok(draft)
    }

    fn attach(self, d: &mut Details, context: Option<&LyricContext>) {
        if self.lyrics.is_empty() || !d.lyrics.is_empty() || d.lyrics_edited {
            return;
        }
        if self.used_context
            && let Some(reference) = context
        {
            d.credit = Some(format!(
                "{} · Local transcription · {}",
                reference.credit, self.model
            ));
        } else {
            d.credit
                .get_or_insert_with(|| format!("Local transcription · {}", self.model));
        }
        d.transcription_model = Some(self.model);
        d.lyrics_draft = true;
        d.lyrics = self.lyrics;
    }
}

// A later report may switch to CPU during the same operation. Accept only
// the device tags belonging to this child, never arbitrary diagnostics.
pub(crate) fn reported_device(task: &str, line: &str) -> Option<&'static str> {
    match (task, line) {
        ("parts", "pjevo-device parts coreml") => Some("coreml"),
        ("parts", "pjevo-device parts cpu") => Some("cpu"),
        ("split", "pjevo-device split coreml") => Some("coreml"),
        ("whisper", "pjevo-device whisper mps") => Some("mps"),
        ("split", "pjevo-device split cpu") | ("whisper", "pjevo-device whisper cpu") => {
            Some("cpu")
        }
        _ => None,
    }
}

async fn transcript(
    app: &App,
    id: &str,
    tmp: &Path,
    context: Option<&LyricContext>,
) -> Result<Transcript> {
    let report = |line: &str| {
        if let Some(device) = reported_device("whisper", line) {
            app.timing.lock().unwrap().device(id, "whisper", device);
        }
    };
    let request = serde_json::json!({
        "task": "transcribe", "lead": tmp.join("lead.wav"), "input": context,
    });
    let reply = app
        .models
        .speech
        .python(
            "speech",
            request,
            900,
            |reused| {
                app.timing
                    .lock()
                    .unwrap()
                    .worker_start(id, Phase::Transcribe, reused)
            },
            |line| {
                report(line);
                Ok(())
            },
        )
        .await?;
    if let crate::models::Reply::Complete(data) = reply {
        return Transcript::parse(&data);
    }
    let mut cmd = Command::new("python");
    if reply.is_retry() {
        cmd.env("PJEVO_WHISPER_DEVICE", "cpu");
    }
    cmd.arg("tools/transcribe.py")
        .arg(tmp.join("lead.wav"))
        .arg("--json-object");
    let input = if let Some(reference) = context {
        cmd.arg("--context");
        Some(serde_json::to_vec(reference)?)
    } else {
        None
    };
    let data = run_reporting(&mut cmd, "Local transcription", 900, input, report).await?;
    Transcript::parse(&data)
}

async fn separate(app: &App, id: &str, tmp: &Path) -> Result<()> {
    use tokio::io::{AsyncBufReadExt, BufReader};
    let split =
        env::var_os("PJEVO_SPLIT").unwrap_or_else(|| "separator/target/release/pjevo-split".into());
    let mut last_error = String::new();
    let mut last_progress = String::new();
    let mut report = |line: &str| -> Result<()> {
        if let Some(device) = reported_device("split", line) {
            app.timing.lock().unwrap().device(id, "split", device);
            return Ok(());
        }
        if let Some((kind, frac)) = line.split_once(' ')
            && matches!(kind, "voc" | "kara")
            && let Some((n, total)) = frac.split_once('/')
            && let (Ok(n), Ok(total)) = (n.parse::<usize>(), total.parse::<usize>())
            && total > 0
        {
            app.timing
                .lock()
                .unwrap()
                .split(id, kind == "voc", n, total);
            let label = if kind == "voc" {
                "Separating vocals"
            } else {
                "Isolating harmonies"
            };
            let progress = format!("{label} · {}%", n * 100 / total);
            if progress != last_progress {
                app.change(id, |d| {
                    d.song.stage = progress.clone();
                    Ok(())
                })?;
                last_progress = progress;
            }
        } else {
            last_error = line.chars().take(360).collect();
        }
        Ok(())
    };
    // A user-supplied standalone separator may not speak the worker protocol.
    let mut cmd = Command::new(&split);
    let on_start = |reused| {
        app.timing
            .lock()
            .unwrap()
            .worker_start(id, Phase::Lead, reused)
    };
    if app.models.split.attached() || Path::new(&split).file_stem() == Some("pjevo-split".as_ref())
    {
        let mut job = Vec::new();
        for path in [tmp.join("original.wav").as_path(), tmp] {
            if !job.is_empty() {
                job.push(b' ');
            }
            const HEX: &[u8] = b"0123456789abcdef";
            for &byte in path.as_os_str().as_encoded_bytes() {
                job.push(HEX[usize::from(byte >> 4)]);
                job.push(HEX[usize::from(byte & 15)]);
            }
        }
        let mut worker = Command::new(&split);
        worker.env("PJEVO_CHECKPOINT", "1").arg("--worker");
        let reply = app
            .models
            .split
            .call(worker, &job, 3600, on_start, &mut report)
            .await?;
        if matches!(reply, crate::models::Reply::Complete(_)) {
            return Ok(());
        }
        if reply.is_retry() {
            cmd.env("PJEVO_ACCELERATOR", "cpu");
        }
    } else {
        on_start(false);
    }
    #[cfg(unix)]
    cmd.process_group(0);
    crate::providers::sanitize(&mut cmd);
    let mut child = cmd
        .env_remove("PJEVO_PROVIDER_TOKEN")
        .env_remove("PJEVO_PROVIDER_PROFILE_JSON")
        .env_remove("PJEVO_PROVIDER_PROFILE")
        .env("PJEVO_CHECKPOINT", "1")
        .arg(tmp.join("original.wav"))
        .arg(tmp)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::piped())
        .kill_on_drop(true)
        .spawn()
        .context("Could not start the local vocal separator")?;
    let mut log = BufReader::new(child.stderr.take().unwrap()).lines();
    while let Some(line) = log.next_line().await? {
        report(&line)?;
    }
    ensure!(
        child.wait().await?.success(),
        "Local separation failed. {last_error}"
    );
    Ok(())
}
struct Scratch<'a>(&'a Path);
impl Drop for Scratch<'_> {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(self.0);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn embedded_album_tags_survive_decode_without_a_provider() -> Result<()> {
        let root = env::temp_dir().join(uid());
        let _cleanup = Scratch(&root);
        let app = Library::open(&root)?;
        let mut d = Details::fresh();
        d.song.artist = "Unknown artist".into();
        let id = d.song.id.clone();
        let folder = app.dir.join(&id);
        fs::create_dir(&folder)?;
        fs::write(folder.join("use-title-tag"), [])?;
        save(&app.conn.lock().unwrap(), &mut d)?;
        let status = Command::new("ffmpeg")
            .current_dir(&folder)
            .args([
                "-loglevel",
                "error",
                "-f",
                "lavfi",
                "-i",
                "anullsrc",
                "-t",
                "1",
                "-metadata",
                "ARTIST=Guest",
                "-metadata",
                "ALBUM_ARTIST=Band",
                "-metadata",
                "TITLE=Sunrise",
                "-metadata",
                "ALBUM=Daybreak",
                "-metadata",
                "TRACK=02/9",
                "-metadata",
                "DISC=1/2",
                "-metadata",
                "DATE=2003-05-04",
                "-f",
                "flac",
                "source",
            ])
            .status()
            .await?;
        ensure!(status.success());
        decode_source(&app, &id).await?;
        let song = app.get(&id)?.song;
        assert_eq!(
            (
                song.title.as_str(),
                song.artist.as_str(),
                song.album.as_str()
            ),
            ("Sunrise", "Guest", "Daybreak")
        );
        let tags = song.music.unwrap();
        assert_eq!(tags.album_artist.as_deref(), Some("Band"));
        assert_eq!(
            (tags.year, tags.disc, tags.track),
            (Some(2003), Some(1), Some(2))
        );
        Ok(())
    }

    #[test]
    fn device_reports_are_exact_and_scoped_to_the_child() {
        for (task, accelerator) in [("split", "coreml"), ("whisper", "mps"), ("parts", "coreml")] {
            for name in [accelerator, "cpu"] {
                let tag = format!("pjevo-device {task} {name}");
                assert_eq!(reported_device(task, &tag), Some(name));
                assert_eq!(reported_device(task, &format!("{tag} extra")), None);
            }
        }
        assert_eq!(reported_device("split", "pjevo-device whisper cpu"), None);
        assert_eq!(reported_device("whisper", "pjevo-device split cpu"), None);
        assert_eq!(reported_device("split", "pjevo-device split mps"), None);
        assert_eq!(reported_device("whisper", "warning: mps"), None);
    }

    #[tokio::test]
    async fn reporting_discards_oversized_lines_without_parsing_their_tails() -> Result<()> {
        let mut data = vec![b'x'; 64 * 1024];
        data.extend_from_slice(b"progress:fake\nprogress:real\r\n\xff\nlast");
        let mut lines = vec![];
        let last = report_stderr(data.as_slice(), |line| lines.push(line.to_owned())).await?;
        assert_eq!(lines, ["progress:real", "\u{fffd}", "last"]);
        assert_eq!(last, "last");
        let long = vec![b'x'; 200_000];
        let summary = report_stderr(long.as_slice(), |_| panic!("truncated line")).await?;
        assert_eq!(summary, "x".repeat(360));
        Ok(())
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn reporting_drains_both_pipes_and_delivers_progress_before_exit() -> Result<()> {
        let dir = env::temp_dir().join(uid());
        fs::create_dir(&dir)?;
        let _cleanup = Scratch(&dir);
        // Fill stdout before reading the equally large stdin, then wait for
        // confirmation from the live stderr callback before continuing.
        let mut cmd = Command::new("sh");
        cmd.current_dir(&dir).args([
            "-ec",
            r#"
            dd if=/dev/zero bs=1024 count=512 2>/dev/null
            printf 'ready\r\n' >&2
            while [ ! -f received ]; do sleep 0.01; done
            cat
            printf 'done' >&2
        "#,
        ]);
        let mut lines = Vec::new();
        let size = 512 * 1024;
        let output = run_reporting(&mut cmd, "Fixture", 5, Some(vec![1; size]), |line| {
            lines.push(line.to_owned());
            if line == "ready" {
                fs::write(dir.join("received"), []).unwrap();
            }
        })
        .await?;
        assert_eq!(lines, ["ready", "done"]);
        assert_eq!(output.len(), 2 * size);
        assert!(output[..size].iter().all(|&b| b == 0));
        assert!(output[size..].iter().all(|&b| b == 1));
        Ok(())
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn reporting_preserves_nonzero_and_timeout_errors() {
        let failure = run(
            Command::new("sh").args(["-c", r"printf 'first\nlast\n\n' >&2; exit 2"]),
            "Fixture",
            5,
            None,
        )
        .await
        .unwrap_err();
        assert_eq!(failure.to_string(), "Fixture failed. last");
        let expired = run_reporting(Command::new("sleep").arg("5"), "Slow", 0, None, |_| {})
            .await
            .unwrap_err();
        assert_eq!(expired.to_string(), "Slow timed out. Try again later");
    }

    #[test]
    fn synchronized_sources_replace_any_model_but_never_manual_edits() {
        let mut d = Details::fresh();
        let line = |text: &str| Line {
            start: 0.2,
            end: 1.2,
            text: text.to_owned(),
            words: vec![],
        };
        d.lyrics = vec![line("Generated")];
        d.lyrics_draft = true;
        d.transcription_model = Some("Whisper large-v3 turbo".into());
        d.repair_credit = Some("Lyrics repair · Whisper large-v3 turbo".into());
        d.lyrics_edited = true;
        let before = d.clone();
        attach_sheet(&mut d, vec![line("Catalog")], None);
        assert_eq!(d, before);
        d.lyrics_edited = false;
        attach_sheet(
            &mut d,
            vec![line("Catalog")],
            Some("Line timing · LRCLIB #1".into()),
        );
        assert_eq!(d.lyrics[0].text, "Catalog");
        assert!(!d.lyrics_draft && d.repair_credit.is_none() && d.transcription_model.is_none());
        attach_sheet(&mut d, vec![line("Unrelated")], None);
        assert_eq!(d.lyrics[0].text, "Catalog");
        assert_eq!(d.credit.as_deref(), Some("Line timing · LRCLIB #1"));
    }

    #[test]
    fn timed_matches_win_and_only_used_context_earns_credit() -> Result<()> {
        let mut payload = serde_json::json!({"lyrics":[], "credit":"Plain lyrics · LRCLIB #4","context":"Reference"});
        let Some(CatalogMatch::Plain(reference)) = parse_match(&serde_json::to_vec(&payload)?, 10.)
        else {
            bail!("Expected plain context");
        };
        for used in [true, false] {
            let mut d = Details::fresh();
            let data = serde_json::json!({"lyrics":[{"text":"Example","start":1,"end":2}],"model":"Whisper large-v3 turbo","usedContext":used});
            Transcript::parse(&serde_json::to_vec(&data)?)?.attach(&mut d, Some(&reference));
            let credit = d.credit.as_deref().unwrap();
            assert_eq!(credit.contains("LRCLIB #4"), used);
            assert!(credit.contains("Whisper large-v3 turbo") && d.lyrics_draft);
            assert!(!serde_json::to_string(&d)?.contains("Reference"));
        }
        payload["credit"] = "Unverified".into();
        assert!(parse_match(&serde_json::to_vec(&payload)?, 10.).is_none());
        payload["credit"] = "Music catalog · Source".into();
        payload["lyrics"] = serde_json::json!([{"text":"Timed", "start":1,"end":2}]);
        let bytes = serde_json::to_vec(&payload)?;
        assert!(matches!(
            parse_match(&bytes, 10.),
            Some(CatalogMatch::Timed(_, _))
        ));
        assert!(parse_match(&bytes, 1.).is_none());
        Ok(())
    }
    #[test]
    fn model_credit_only_for_new_nonempty_transcriptions() -> Result<()> {
        let mut d: Details = serde_json::from_str(
            r#"{"lyricsDraft":true,"lyrics":[{"text":"Existing","start":1,"end":2}]}"#,
        )?;
        let legacy = d.clone();
        let data =
            br#"{"model":"Whisper large-v3 turbo","lyrics":[{"text":"Test","start":1,"end":2}]}"#;
        Transcript::parse(data)?.attach(&mut d, None);
        assert_eq!(d, legacy);
        assert!(
            serde_json::to_value(&d)?
                .get("transcriptionModel")
                .is_none()
        );
        d = Details::fresh();
        Transcript::parse(br#"{"model":"Whisper large-v3 turbo","lyrics":[]}"#)?
            .attach(&mut d, None);
        assert!(d.credit.is_none() && !d.lyrics_draft && d.transcription_model.is_none());
        assert!(Transcript::parse(br#"{"model":"Whisper /tmp/model","lyrics":[]}"#).is_err());
        Transcript::parse(data)?.attach(&mut d, None);
        assert!(d.lyrics_draft);
        let saved = serde_json::to_value(&d)?;
        assert_eq!(saved["transcriptionModel"], "Whisper large-v3 turbo");
        assert_eq!(
            saved["credit"],
            "Local transcription · Whisper large-v3 turbo"
        );
        assert_eq!(serde_json::from_value::<Details>(saved)?, d);
        let mut edited = Details::fresh();
        edited.lyrics_edited = true;
        Transcript::parse(data)?.attach(&mut edited, None);
        assert!(edited.lyrics.is_empty());
        Ok(())
    }

    #[test]
    fn prefetch_respects_permissions_claims_and_retry() -> Result<()> {
        if crate::providers::run_with_service()? {
            return Ok(());
        }
        let dir = env::temp_dir().join(uid());
        let _scratch = Scratch(&dir);
        let app = Library::open(&dir)?;
        for (i, key) in ["active", "waiting", "no_permission", "local", "next"]
            .iter()
            .enumerate()
        {
            let mut d = Details::fresh();
            d.song.id = key.to_string();
            d.song.external_id = Some(format!("testvideo{i:02}"));
            d.queue();
            if *key == "waiting" {
                d.song.status = "requested".into();
            }
            if *key == "local" {
                fs::create_dir(app.dir.join(key))?;
                fs::write(app.dir.join(key).join("source"), b"local")?;
            }
            let c = app.conn.lock().unwrap();
            save(&c, &mut d)?;
            if *key != "no_permission" {
                c.execute("INSERT INTO acquisition VALUES (?)", [key])?;
            }
        }
        let (claimed, _) = claim_next(&app, &["active".into()])?.unwrap();
        assert_eq!(claimed, "next");
        assert_eq!(app.get("next")?.song.stage, "Retrieving audio");
        assert!(claim_next(&app, &["active".into()])?.is_none());
        finish_prefetch(&app, "next", Err(anyhow::anyhow!("timeout")))?;
        assert_eq!(app.get("next")?.song.status, "failed");
        assert_eq!(app.get("active")?.song.error, None);
        drop(app);
        let app = Library::open(&dir)?;
        assert!(claim_next(&app, &["active".into()])?.is_none());
        app.change("next", |d| {
            d.queue();
            Ok(())
        })?;
        assert_eq!(claim_next(&app, &["active".into()])?.unwrap().0, "next");
        fs::create_dir(app.dir.join("next"))?;
        fs::write(app.dir.join("next/source"), b"downloaded")?;
        finish_prefetch(&app, "next", Ok(()))?;
        assert!(claim_next(&app, &["active".into()])?.is_none());
        assert_eq!(app.get("next")?.song.stage, "Queued");
        Ok(())
    }
}
