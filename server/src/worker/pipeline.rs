//! One scheduler owns every in-flight claim. Slow network tasks do not
//! hold the separation slot and no two jobs write the same source or WAV.
use super::*;
use std::collections::{HashMap, HashSet};
use std::time::Instant;
use tokio::{
    sync::oneshot,
    task::{AbortHandle, Id, JoinSet},
};

pub(crate) fn download_limit() -> usize {
    env::var("PJEVO_DOWNLOADS")
        .ok()
        .and_then(|v| v.parse::<usize>().ok())
        .unwrap_or(2)
        .clamp(1, 4)
}
pub(crate) fn eligible_download(app: &Library, song: &Song) -> bool {
    // claim_processing waits for eligible downloads. Without a configured provider
    // it must instead resolve a missing source and move on to the next job.
    crate::providers::enabled()
        && song.status == "processing"
        && song.stage == "Queued"
        && valid_id(&song.id)
        && song
            .external_id
            .as_deref()
            .is_some_and(crate::providers::valid_external_id)
        && !app.dir.join(&song.id).join("source").is_file()
}

const DECODE_WINDOW: u64 = 1024 * 1024 * 1024;

pub(super) fn decode_cache_full(app: &App) -> Result<bool> {
    let mut bytes = 0;
    for entry in fs::read_dir(&app.dir)? {
        let entry = entry?;
        if entry.file_type()?.is_dir()
            && let Ok(meta) = fs::metadata(entry.path().join("_decoded.wav"))
        {
            bytes += meta.len();
            if bytes >= DECODE_WINDOW {
                return Ok(true);
            }
        }
    }
    Ok(false)
}

enum Task {
    Download,
    Decode,
    Lyrics,
    Separate,
}
pub(super) type Lookup = oneshot::Receiver<(Song, Result<Option<LyricContext>>)>;

#[derive(Default)]
struct Pipeline {
    jobs: JoinSet<Result<()>>,
    claims: HashMap<Id, (String, Task, AbortHandle)>,
    // A receiver records even a successful lookup with no matching sheet.
    // The separator can run immediately and join it before transcription.
    lookups: HashMap<String, Lookup>,
}

impl Pipeline {
    fn schedule(&mut self, app: &App) -> Result<()> {
        if *app.stopping.borrow() {
            return Ok(());
        }
        let active = app.timing.lock().unwrap().running_ids();
        if crate::providers::enabled() {
            while app.timing.lock().unwrap().downloads.len() < download_limit()
                && !*app.stopping.borrow()
            {
                let Some((id, video)) = claim_next(app, &active)? else {
                    break;
                };
                app.timing
                    .lock()
                    .unwrap()
                    .downloads
                    .insert(id.clone(), Instant::now());
                let (lib, key) = (app.clone(), id.clone());
                let job = self
                    .jobs
                    .spawn(async move { download(&lib, &key, &lib.dir.join(&key), &video).await });
                self.claims.insert(job.id(), (id, Task::Download, job));
            }
        }
        if *app.stopping.borrow() {
            return Ok(());
        }
        if let Some(id) = app.claim_processing()? {
            let lookup = self.lookups.remove(&id);
            let (lib, key) = (app.clone(), id.clone());
            let job = self
                .jobs
                .spawn(async move { process(&lib, &key, lookup).await });
            self.claims.insert(job.id(), (id, Task::Separate, job));
        }
        let (decode, lookup) = self.claim_preparations(app)?;
        if let Some(id) = decode {
            let (lib, key) = (app.clone(), id.clone());
            let job = self
                .jobs
                .spawn(async move { decode_source(&lib, &key).await });
            self.claims.insert(job.id(), (id, Task::Decode, job));
        }
        if let Some(song) = lookup {
            let id = song.id.clone();
            let (tx, rx) = oneshot::channel();
            self.lookups.insert(id.clone(), rx);
            let lib = app.clone();
            let job = self.jobs.spawn(async move {
                let context = match_lyrics(&lib, &song).await;
                // The foreground may have taken this receiver while the
                // request was in flight. Forward a throttle to either owner.
                match context {
                    Ok(found) => {
                        let _ = tx.send((song, Ok(found)));
                        Ok(())
                    }
                    Err(e) => {
                        if let Some(wait) = e.downcast_ref::<Retry>() {
                            let _ = tx.send((song, Err(wait.clone().into())));
                        }
                        Err(e)
                    }
                }
            });
            self.claims.insert(job.id(), (id, Task::Lyrics, job));
        }
        Ok(())
    }

    fn claim_preparations(&mut self, app: &App) -> Result<(Option<String>, Option<Song>)> {
        let c = app.conn.lock().unwrap();
        let mut timing = app.timing.lock().unwrap();
        let can_decode = timing.decoding.is_none() && timing.can_decode_ahead();
        let can_lookup = timing.matching_ahead.is_none();
        if !can_decode && !can_lookup {
            return Ok((None, None));
        }
        let mut bytes = 0;
        let mut decode = None;
        let mut lookup = None;
        let pending = crate::order::pending(&c, app, &timing.running_ids())?;
        // A canceled song may already have a completed lookup waiting for the separator.
        if !self.lookups.is_empty() {
            let queued: HashSet<_> = pending.iter().map(|job| &job.details.song.id).collect();
            self.lookups.retain(|id, _| queued.contains(id));
        }
        for job in pending {
            let d = job.details;
            let id = &d.song.id;
            if !valid_id(id)
                || timing.running(id)
                || timing.downloads.contains_key(id)
                || timing.decoding.as_ref() == Some(id)
            {
                continue;
            }
            let folder = app.dir.join(id);
            if !has_audio_source(&folder) {
                continue;
            }
            if let Ok(meta) = fs::metadata(folder.join("_decoded.wav")) {
                bytes += meta.len();
                if lookup.is_none()
                    && can_lookup
                    && !self.lookups.contains_key(id)
                    && needs_lyrics(&d)
                    && job.wait.is_none()
                {
                    lookup = Some(d.song);
                }
            } else if can_decode
                && decode.is_none()
                && (d.song.retry.is_none() || job.wait.is_none())
            {
                decode = Some(id.clone());
            }
        }
        // Keep a rolling window on disk. A 20-minute stereo float WAV uses
        // ~424 MB. Always leave room for the foreground job and its stems.
        if decode.is_some()
            && (bytes >= DECODE_WINDOW
                || fs2::available_space(&app.dir).unwrap_or(0) < 3 * 1024 * 1024 * 1024)
        {
            decode = None;
        }
        // Publish these claims before releasing the library lock so cancellation
        // cannot remove the source between choosing it and spawning the task.
        if let Some(id) = &decode {
            timing.decoding_ahead(Some(id.clone()));
        }
        if let Some(song) = &lookup {
            timing.matching_ahead = Some(song.id.clone());
        }
        Ok((decode, lookup))
    }

    fn finish(
        &mut self,
        app: &App,
        job: std::result::Result<(Id, Result<()>), tokio::task::JoinError>,
    ) -> Result<()> {
        let cancelled = job.as_ref().is_err_and(|e| e.is_cancelled());
        let (key, result) = match job {
            Ok(pair) => pair,
            Err(e) => (
                e.id(),
                Err(anyhow::anyhow!("Background task stopped unexpectedly")),
            ),
        };
        let (id, kind, _) = self.claims.remove(&key).expect("tracked worker task");
        {
            let mut timing = app.timing.lock().unwrap();
            match kind {
                Task::Download => timing.download_finished(&id, result.is_ok()),
                Task::Decode => timing.decoding_ahead(None),
                Task::Lyrics => timing.matching_ahead = None,
                Task::Separate => {
                    timing.finish(&id, result.is_ok());
                    app.repairs.notify_one();
                }
            }
        }
        if cancelled && !matches!(kind, Task::Download) && *app.stopping.borrow() {
            // Deliberate interruption leaves the durable processing row queued.
            return Ok(());
        }
        if matches!(kind, Task::Lyrics) {
            if let Err(e) = result
                && self.lookups.remove(&id).is_some()
            {
                if let Some(wait) = e.downcast_ref::<Retry>() {
                    return defer(app, &id, wait);
                }
                eprintln!("Early lyrics for {id}: {e:#}");
            }
            return Ok(());
        }
        if matches!(kind, Task::Download) {
            return finish_prefetch(app, &id, result);
        }
        if let Err(e) = result {
            if let Some(wait) = e.downcast_ref::<Retry>() {
                return defer(app, &id, wait);
            }
            eprintln!("Job {id}: {e:#}");
            app.change(&id, |d| {
                d.song.retry = None;
                d.song.status = "failed".into();
                d.song.error = Some(e.to_string());
                Ok(())
            })?;
        }
        Ok(())
    }

    async fn stop(&mut self, app: &App) {
        // A claimed remote acquisition may not be repeated implicitly. Drain
        // those requests under the existing 240-second deadline.
        for (_, kind, job) in self.claims.values() {
            if !matches!(kind, Task::Download) {
                job.abort();
            }
        }
        while let Some(done) = self.jobs.join_next_with_id().await {
            if let Err(e) = self.finish(app, done) {
                eprintln!("Could not store interrupted job result: {e}");
            }
        }
    }
}

pub async fn worker(app: App) {
    let mut stopping = app.stopping.subscribe();
    if let Err(e) = checkpoint::recover(&app) {
        eprintln!("Could not recover staged recordings: {e}");
    }
    let mut pipeline = Pipeline::default();
    while !*stopping.borrow() {
        // Keep pending rows in place and drain existing jobs normally. A disk
        // becoming available again does not send an app notification.
        // Observe the next deadline before claiming work so even a retry
        // expiring during this pass gets a wakeup, including on an idle queue.
        let wake = retry::next_wake(&app);
        let paused = waiting_for_space(&app);
        let scheduling = if paused {
            Ok(())
        } else {
            pipeline.schedule(&app)
        };
        if let Err(e) = &scheduling {
            eprintln!("Queue: {e}");
        }
        // A repair may disappear via a separate operator process without
        // sending a wakeup. Recheck only when work is waiting with no jobs.
        let blocked = !paused && pipeline.jobs.is_empty() && app.next().ok().flatten().is_some();
        tokio::select! {
            biased;
            _ = stopping.changed() => break,
            Some(done) = pipeline.jobs.join_next_with_id(), if !pipeline.jobs.is_empty() => {
                if let Err(e) = pipeline.finish(&app,done) {
                    eprintln!("Could not store job result: {e}");
                    tokio::time::sleep(Duration::from_secs(2)).await;
                }
            }
            _ = tokio::time::sleep(Duration::from_secs(2)), if scheduling.is_err() || blocked => {}
            _ = tokio::time::sleep(Duration::from_secs(30)), if paused => {}
            _ = tokio::time::sleep(wake.unwrap_or_default()), if !paused && wake.is_some() => {}
            _ = app.notify.notified() => {}
        }
    }
    pipeline.stop(&app).await;
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn hosted_queue_releases_missing_sources_and_keeps_stored_audio() -> Result<()> {
        // Isolate server configuration from provider-enabled queue tests.
        if env::var("PJEVO_PUBLIC_ORIGIN").as_deref() != Ok("https://pjevo.test") {
            let status = std::process::Command::new(env::current_exe()?)
                .args(["--exact", std::thread::current().name().unwrap()])
                .env_clear()
                .env("PJEVO_PUBLIC_ORIGIN", "https://pjevo.test")
                .env("PATH", "")
                .status()?;
            assert!(status.success());
            return Ok(());
        }
        let root = env::temp_dir().join(uid());
        let _scratch = Scratch(&root);
        let app = Library::open(&root)?;
        let queue = |id: &str| -> Result<()> {
            let mut d = Details::fresh();
            d.song.id = id.into();
            d.song.external_id = Some(format!("{id:0<11}"));
            d.queue();
            let c = app.conn.lock().unwrap();
            save(&c, &mut d)?;
            c.execute("INSERT INTO acquisition VALUES (?)", [id])?;
            Ok(())
        };
        queue("missing")?;
        queue("empty")?;
        fs::create_dir(app.dir.join("empty"))?;
        fs::write(app.dir.join("empty/source"), [])?;
        assert!(claim_next(&app, &[])?.is_none());
        let mut pipeline = Pipeline::default();
        for id in ["missing", "empty"] {
            pipeline.schedule(&app)?;
            assert!(app.timing.lock().unwrap().downloads.is_empty());
            let done = pipeline.jobs.join_next_with_id().await.unwrap();
            pipeline.finish(&app, done)?;
            let song = app.get(id)?.song;
            assert_eq!(song.status, "failed");
            assert!(song.error.unwrap().contains("Attach a recording"));
        }
        assert!(app.next()?.is_none());
        queue("stored")?;
        fs::create_dir(app.dir.join("stored"))?;
        fs::write(app.dir.join("stored/source"), b"audio")?;
        let wait = {
            let c = app.conn.lock().unwrap();
            crate::retry::record(&c, "lrclib", Some(300))?;
            crate::retry::record(&c, "music", Some(300))?
        };
        app.change("stored", |d| {
            d.song.retry = Some(wait);
            Ok(())
        })?;
        assert!(app.details_with_listening("stored")?.song.retry.is_none());
        assert_eq!(app.claim_processing()?.as_deref(), Some("stored"));
        let song = app.get("stored")?.song;
        let reference: LyricContext = serde_json::from_value(serde_json::json!({
            "credit": "Plain lyrics · Music catalog", "context": "Cached words"
        }))?;
        reference.save(&app.dir.join("stored"), &song)?;
        assert!(match_lyrics(&app, &song).await?.is_some());
        assert!(
            !app.conn
                .lock()
                .unwrap()
                .prepare("SELECT 1 FROM catalog_checks")?
                .exists([])?
        );
        timeout(Duration::from_secs(1), artwork_worker(app.clone())).await?;
        timeout(
            Duration::from_secs(1),
            crate::feedback::catalog_refresh::worker(app.clone()),
        )
        .await?;
        Ok(())
    }

    #[tokio::test]
    async fn pause_cancels_only_local_tasks_and_drains_acquisitions() -> Result<()> {
        let root = env::temp_dir().join(uid());
        let _scratch = Scratch(&root);
        let app = Library::open(&root)?;
        let mut pipeline = Pipeline::default();
        for id in ["active", "completed", "failed", "waiting"] {
            let mut d = Details::fresh();
            d.song.id = id.into();
            d.queue();
            if matches!(id, "completed" | "failed") {
                d.song.stage = "Retrieving audio".into();
                let job = pipeline.jobs.spawn(async move {
                    tokio::task::yield_now().await;
                    ensure!(id == "completed", "Synthetic failure");
                    Ok(())
                });
                pipeline
                    .claims
                    .insert(job.id(), (id.into(), Task::Download, job));
                app.timing
                    .lock()
                    .unwrap()
                    .downloads
                    .insert(id.into(), Instant::now());
            }
            save(&app.conn.lock().unwrap(), &mut d)?;
        }
        assert_eq!(app.claim_processing()?.as_deref(), Some("active"));
        let job = pipeline.jobs.spawn(std::future::pending());
        pipeline
            .claims
            .insert(job.id(), ("active".into(), Task::Separate, job));
        app.stopping.send_replace(true);
        timeout(Duration::from_secs(2), pipeline.stop(&app)).await?;
        assert!(pipeline.claims.is_empty());
        assert!(app.timing.lock().unwrap().downloads.is_empty());
        assert!(app.timing.lock().unwrap().foreground().is_none());
        assert_eq!(app.get("active")?.song.status, "processing");
        assert_eq!(app.get("completed")?.song.stage, "Queued");
        assert_eq!(app.get("failed")?.song.status, "failed");
        pipeline.schedule(&app)?;
        assert!(pipeline.jobs.is_empty());
        Ok(())
    }
}
