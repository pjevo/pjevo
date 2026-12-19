use anyhow::{Context, Result, bail, ensure};
use rusqlite::{Connection, OptionalExtension, params};
use serde::{Deserialize, Serialize};
use std::{
    fs,
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
    time::{SystemTime, UNIX_EPOCH},
};
use tokio::sync::{Notify, Semaphore};
use uuid::Uuid;

pub fn now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}
pub fn uid() -> String {
    Uuid::new_v4().simple().to_string()
}
pub fn valid_id(s: &str) -> bool {
    !s.is_empty()
        && s.len() <= 96
        && s.bytes()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'-' | b'_'))
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
pub struct Word {
    pub start: f64,
    pub end: f64,
    pub text: String,
}
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
pub struct Line {
    pub start: f64,
    pub end: f64,
    pub text: String,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub words: Vec<Word>,
}
pub fn check_lines(lines: &[Line]) -> Result<()> {
    ensure!(lines.len() <= 8000, "Too many lyric lines");
    let mut last = 0.;
    for line in lines {
        ensure!(
            line.start >= last
                && line.end >= line.start
                && line.end <= 86400.
                && line.text.len() <= 8192
                && line.words.len() <= 1000,
            "Check lyric times, ordering or length"
        );
        for w in &line.words {
            ensure!(
                w.start >= 0. && w.end >= w.start && w.end < 86400.,
                "Invalid word timing"
            );
        }
        last = line.start;
    }
    Ok(())
}

#[derive(Default, Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(default, rename_all = "camelCase")]
pub struct Audio {
    pub original: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub lead: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub backing: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub instrumental: Option<String>,
}
#[derive(Default, Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(default, rename_all = "camelCase")]
pub struct Song {
    pub id: String,
    pub title: String,
    pub artist: String,
    pub album: String,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub artists: Vec<String>,
    // Embedded tags on disk. A matching record is projected on API reads.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub music: Option<crate::music::Metadata>,
    #[serde(skip_deserializing, skip_serializing_if = "Option::is_none")]
    pub music_revision: Option<String>,
    #[serde(skip_deserializing, skip_serializing_if = "Option::is_none")]
    pub music_status: Option<String>,
    pub duration: f64,
    pub cover: Option<String>,
    pub external_id: Option<String>,
    // Keep the user's link addressable after switching to an available recording.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub requested_external_id: Option<String>,
    // Absent for the music catalog and local imports.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub catalog_source: Option<String>,
    pub liked: bool,
    pub created_at: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub completed_at: Option<u64>,
    pub played_at: Option<u64>,
    pub plays: u64,
    pub has_lyrics: bool,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub instrumental: bool,
    pub has_stems: bool,
    // These projections are attached only to responses, never loaded as song metadata.
    #[serde(skip_deserializing, skip_serializing_if = "Option::is_none")]
    pub lyrics_stage: Option<&'static str>,
    #[serde(skip_deserializing, skip_serializing_if = "std::ops::Not::not")]
    pub requested_by_me: bool,
    #[serde(default, skip_deserializing, skip_serializing_if = "Option::is_none")]
    pub has_source: Option<bool>,
    #[serde(
        default,
        skip_deserializing,
        skip_serializing_if = "std::ops::Not::not"
    )]
    pub can_cancel: bool,
    #[serde(default, skip_deserializing, skip_serializing_if = "Option::is_none")]
    pub listened_ms: Option<i64>,
    #[serde(default, skip_deserializing, skip_serializing_if = "Option::is_none")]
    pub vocal_version: Option<String>,
    #[serde(default, skip_deserializing, skip_serializing_if = "Option::is_none")]
    pub alignment_version: Option<String>,
    pub status: String,
    pub stage: String,
    pub error: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub retry: Option<crate::retry::Retry>,
}
impl Song {
    pub fn catalog_placeholder(&self) -> Option<String> {
        let id = self.external_id.as_deref()?;
        let provider = if self.catalog_source.as_deref() == Some("video") {
            "Video catalog"
        } else {
            "Music catalog"
        };
        Some(format!("{provider} · {id}"))
    }
}
#[derive(Default, Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Details {
    #[serde(flatten)]
    pub song: Song,
    #[serde(default)]
    pub audio: Audio,
    #[serde(default)]
    pub lyrics: Vec<Line>,
    // Optional A/B preview populated on read, never written to the song database.
    #[serde(default, skip_deserializing, skip_serializing_if = "Option::is_none")]
    pub catalog_lyrics: Option<Vec<Line>>,
    #[serde(default, skip_deserializing, skip_serializing_if = "Option::is_none")]
    pub alignment_model: Option<String>,
    // A user-saved timing takes precedence even if all words were removed.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub lyrics_edited: bool,
    #[serde(default, skip_deserializing, skip_serializing_if = "Option::is_none")]
    pub vocal_split: Option<crate::vocals::Split>,
    #[serde(default, skip_deserializing, skip_serializing_if = "Option::is_none")]
    pub singers: Option<crate::vocals::Singers>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub part_fix: Option<crate::vocals::PartFix>,
    #[serde(default, rename = "lyricsDraft")]
    pub lyrics_draft: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub credit: Option<String>,
    // Store only reported provenance. Legacy drafts do not identify their
    // transcription model, and a later repair need not change the source.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub transcription_model: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub repair_credit: Option<String>,
}
impl Details {
    pub fn fresh() -> Self {
        Self {
            song: Song {
                id: uid(),
                created_at: now(),
                ..Default::default()
            },
            ..Default::default()
        }
    }
    pub fn queue(&mut self) {
        self.song.instrumental = false;
        self.song.status = "processing".into();
        self.song.stage = "Queued".into();
        self.song.error = None;
        self.song.retry = None;
    }
    pub fn ready(&mut self) {
        if self.song.status == "processing" {
            self.song.completed_at = Some(now());
        }
        self.song.status = "ready".into();
        self.song.stage = "Ready".into();
        self.song.error = None;
        self.song.retry = None;
    }
    pub fn refresh(&mut self) {
        self.song.has_lyrics = !self.lyrics.is_empty();
        if self.song.has_lyrics || self.lyrics_edited || self.part_fix.is_some() {
            self.song.instrumental = false;
        }
        self.song.has_stems = self.audio.lead.is_some()
            && self.audio.backing.is_some()
            && self.audio.instrumental.is_some();
    }
}

// Release explicitly even if a concurrent fork briefly inherited the descriptor.
struct LibraryLock(fs::File);
impl Drop for LibraryLock {
    fn drop(&mut self) {
        let _ = fs2::FileExt::unlock(&self.0);
    }
}
pub struct Library {
    pub models: crate::models::Workers,
    pub conn: Mutex<Connection>,
    pub timing: Mutex<crate::eta::Estimator>,
    pub dir: PathBuf,
    pub notify: Notify,
    pub party_events: tokio::sync::broadcast::Sender<String>,
    pub stopping: tokio::sync::watch::Sender<bool>,
    pub repairs: Notify,
    // Preserve publication order even if the second split is cached or very short.
    pub finishing: tokio::sync::Mutex<()>,
    pub repair_progress: Mutex<Option<crate::feedback::RepairProgress>>,
    pub vocals: crate::vocals::Queue,
    pub alignment: crate::alignment::Queue,
    pub search: Semaphore,
    pub artwork: Semaphore,
    pub thumbnails: Mutex<crate::providers::Thumbnails>,
    pub suggestions: tokio::sync::Mutex<()>,
    pub pages: crate::recommend::Pages,
    pub review: Semaphore,
    pub music: crate::music::Client,
    _lock: LibraryLock,
}
pub type App = Arc<Library>;
impl Library {
    pub fn open(path: &Path) -> Result<App> {
        fs::create_dir_all(path)?;
        let root = path.canonicalize()?;
        let lock = fs::OpenOptions::new()
            .create(true)
            .truncate(false)
            .write(true)
            .open(root.join(".library.lock"))?;
        fs2::FileExt::try_lock_exclusive(&lock).context("Another server is using this library")?;
        let dir = root.join("songs");
        fs::create_dir_all(&dir)?;
        let c = Connection::open(root.join("library.sqlite3"))?;
        c.execute_batch("PRAGMA journal_mode=WAL;
            CREATE TABLE IF NOT EXISTS songs(id TEXT PRIMARY KEY, video TEXT UNIQUE, body TEXT NOT NULL);
            CREATE TABLE IF NOT EXISTS listening(
                song TEXT NOT NULL REFERENCES songs(id) ON DELETE CASCADE,
                session BLOB NOT NULL CHECK(length(session)=16),
                elapsed_ms INTEGER NOT NULL CHECK(elapsed_ms>=0),
                PRIMARY KEY(song,session)) WITHOUT ROWID;
            CREATE TABLE IF NOT EXISTS acquisition(id TEXT PRIMARY KEY);
            CREATE TABLE IF NOT EXISTS processing_priority(
                sequence INTEGER PRIMARY KEY,
                id TEXT NOT NULL UNIQUE REFERENCES songs(id) ON DELETE CASCADE);
            CREATE TRIGGER IF NOT EXISTS clear_finished_priority AFTER UPDATE OF body ON songs
                WHEN json_extract(NEW.body,'$.status') <> 'processing'
                BEGIN DELETE FROM processing_priority WHERE id=NEW.id; END;
            CREATE TABLE IF NOT EXISTS catalog_checks(
                song TEXT PRIMARY KEY REFERENCES songs(id) ON DELETE CASCADE,
                checked_at INTEGER NOT NULL);
            CREATE TABLE IF NOT EXISTS removed(id TEXT PRIMARY KEY);")?;
        crate::retry::schema(&c)?;
        crate::feedback::schema(&c)?;
        crate::providers::migrate_library(&c)?;
        crate::recommend::schema(&c)?;
        crate::music::schema(&c)?;
        crate::order::schema(&c)?;
        crate::playlists::schema(&c)?;
        crate::accounts::schema(&c)?;
        crate::accounts::party::init(&c)?;
        for entry in fs::read_dir(&dir)? {
            let e = entry?;
            let id = e.file_name().to_string_lossy().to_string();
            let seed = e.path().join("song.json");
            if !valid_id(&id) || !e.file_type()?.is_dir() || !seed.is_file() {
                continue;
            }
            if c.query_row(
                "SELECT EXISTS(SELECT 1 FROM removed WHERE id=?1)",
                [&id],
                |r| r.get::<_, bool>(0),
            )? || find(&c, &id)?.is_some()
            {
                continue;
            }
            let mut d: Details = serde_json::from_slice(&fs::read(&seed)?)
                .with_context(|| format!("Invalid seed {id}"))?;
            ensure!(
                d.song.id == id && !d.audio.original.is_empty(),
                "Missing audio or incorrect seed ID in {id}"
            );
            if d.song.created_at == 0 {
                d.song.created_at = now();
            }
            d.ready();
            save(&c, &mut d)?;
        }
        Ok(Arc::new(Self {
            models: crate::models::Workers::open(&root)?,
            conn: Mutex::new(c),
            timing: Mutex::new(crate::eta::Estimator::for_host(&root)),
            dir,
            notify: Notify::new(),
            party_events: tokio::sync::broadcast::channel(64).0,
            stopping: tokio::sync::watch::channel(false).0,
            repairs: Notify::new(),
            finishing: tokio::sync::Mutex::new(()),
            repair_progress: Mutex::default(),
            vocals: Default::default(),
            alignment: Default::default(),
            search: Semaphore::new(3),
            artwork: Semaphore::new(4),
            thumbnails: Mutex::default(),
            suggestions: tokio::sync::Mutex::new(()),
            pages: Default::default(),
            review: Semaphore::new(1),
            music: Default::default(),
            _lock: LibraryLock(lock),
        }))
    }
    pub fn get(&self, id: &str) -> Result<Details> {
        find(&self.conn.lock().unwrap(), id)?.context("Song not found")
    }
    pub fn details_with_listening(&self, id: &str) -> Result<Details> {
        let c = self.conn.lock().unwrap();
        let mut d = find(&c, id)?.context("Song not found")?;
        d.song.listened_ms = Some(listened_ms(&c, id)?);
        if d.song.status == "processing" {
            let authorized = c
                .prepare_cached("SELECT 1 FROM acquisition WHERE id=?")?
                .exists([id])?;
            d.song.retry = crate::retry::Limits::load(&c)?.waiting(self, &d.song, authorized);
        }
        Ok(d)
    }
    pub fn record_listening(&self, id: &str, session: &str, elapsed_ms: u64) -> Result<i64> {
        // Keep both the input and the returned sum exactly representable in JavaScript.
        const MAX_SAFE_MS: u64 = (1 << 53) - 1;
        ensure!(valid_id(id), "Invalid song ID");
        ensure!(elapsed_ms <= MAX_SAFE_MS, "Invalid listening time");
        ensure!(valid_id(session), "Invalid listening session");
        let key = Uuid::parse_str(session).context("Invalid listening session")?;
        ensure!(!key.is_nil(), "Invalid listening session");
        let mut c = self.conn.lock().unwrap();
        let tx = c.transaction()?;
        let ready = tx
            .query_row(
                "SELECT json_extract(body,'$.status')='ready' FROM songs WHERE id=?",
                [id],
                |r| r.get::<_, bool>(0),
            )
            .optional()?
            .context("Song not found")?;
        ensure!(ready, "This song is not ready yet");
        // A tab sends cumulative time, including repeats. Late checkpoints
        // and retried requests cannot reduce or double the stored duration.
        if elapsed_ms > 0 {
            tx.execute(
                "INSERT INTO listening(song,session,elapsed_ms) VALUES (?1,?2,?3)
                 ON CONFLICT(song,session) DO UPDATE SET elapsed_ms=excluded.elapsed_ms
                 WHERE excluded.elapsed_ms > listening.elapsed_ms",
                params![id, key.as_bytes().as_slice(), elapsed_ms as i64],
            )?;
        }
        let total = listened_ms(&tx, id)?;
        ensure!(total <= MAX_SAFE_MS as i64, "Listening total too large");
        tx.commit()?;
        Ok(total)
    }
    pub fn change(&self, id: &str, f: impl FnOnce(&mut Details) -> Result<()>) -> Result<Details> {
        let mut c = self.conn.lock().unwrap();
        let mut d = find(&c, id)?.context("Song not found")?;
        let processing = d.song.status == "processing";
        f(&mut d)?;
        if processing && d.song.status == "ready" {
            let tx = c.transaction()?;
            crate::order::complete(&tx, self, id)?;
            save(&tx, &mut d)?;
            tx.commit()?;
        } else {
            save(&c, &mut d)?;
        }
        Ok(d)
    }
    pub fn next(&self) -> Result<Option<String>> {
        self.next_locked(&self.conn.lock().unwrap())
    }
    fn next_locked(&self, c: &Connection) -> Result<Option<String>> {
        Ok(crate::order::pending(c, self, &[])?
            .into_iter()
            .find(|job| job.wait.is_none())
            .map(|job| job.details.song.id))
    }
    // Reserve the worker's choice under the same lock as prioritization. Wait
    // for the front recording instead of skipping over a promoted download.
    pub fn claim_processing(&self) -> Result<Option<String>> {
        let c = self.conn.lock().unwrap();
        let mut timing = self.timing.lock().unwrap();
        if !timing.can_start() {
            return Ok(None);
        }
        if crate::feedback::priority_pending(&c)? {
            self.repairs.notify_one();
            return Ok(None);
        }
        let running = timing.running_ids();
        let Some(next) = crate::order::pending(&c, self, &running)?
            .into_iter()
            .find(|job| job.wait.is_none() && !running.contains(&job.details.song.id))
        else {
            return Ok(None);
        };
        let d = next.details;
        let id = d.song.id.clone();
        if timing.downloads.contains_key(&id) || timing.decoding.as_ref() == Some(&id) {
            return Ok(None);
        }
        if !crate::worker::offline()
            && crate::worker::eligible_download(self, &d.song)
            && next.authorized
        {
            return Ok(None);
        }
        // Keep the durable stage intact so interrupted retrievals are reported
        // by process() and never silently downloaded a second time.
        c.execute("DELETE FROM pending_requests WHERE song=?", [&id])?;
        timing.reserve(&d.song, self.dir.join(&id).join("_decoded.wav").is_file());
        Ok(Some(id))
    }
    pub fn prioritize(&self, id: &str) -> Result<()> {
        ensure!(valid_id(id), "Invalid ID");
        let c = self.conn.lock().unwrap();
        let d = find(&c, id)?.context("Song not found")?;
        ensure!(
            d.song.status == "processing" && !self.timing.lock().unwrap().running(id),
            "Only songs waiting for processing can be moved to the front"
        );
        // A new SQLite sequence wins even for two bumps in the same millisecond.
        // Only ordering metadata changes, never the song's creation timestamp.
        c.execute(
            "INSERT OR REPLACE INTO processing_priority(id) VALUES (?)",
            [id],
        )?;
        self.notify.notify_one();
        Ok(())
    }
    pub fn waiting_for_processing(&self, song: &Song) -> bool {
        if song.status == "requested" {
            return true;
        }
        if song.status != "processing" || song.stage != "Queued" || song.retry.is_some() {
            return false;
        }
        let timing = self.timing.lock().unwrap();
        let id = &song.id;
        !timing.running(id)
            && !timing.downloads.contains_key(id)
            && timing.decoding.as_ref() != Some(id)
            && timing.matching_ahead.as_ref() != Some(id)
    }
    pub fn cancel_request(&self, id: &str, review: bool) -> crate::Result<()> {
        if !valid_id(id) {
            return Err(crate::ApiError::bad("Invalid ID"));
        }
        let mut c = self.conn.lock().unwrap();
        let d = find(&c, id)?.context("Song not found")?;
        if !self.waiting_for_processing(&d.song) {
            return Err(crate::ApiError::cannot_cancel());
        }
        if !crate::accounts::cancel_last_request(&mut c, id, review)? {
            return Ok(());
        }
        self.delete_locked(&mut c, id)?;
        self.timing.lock().unwrap().matched.remove(id);
        self.notify.notify_one();
        Ok(())
    }
    pub fn delete(&self, id: &str) -> Result<()> {
        let mut c = self.conn.lock().unwrap();
        let d = find(&c, id)?.context("Song not found")?;
        ensure!(
            d.song.status != "processing",
            "Wait for processing to finish before deleting"
        );
        if !valid_id(id) {
            bail!("Invalid ID");
        }
        self.delete_locked(&mut c, id)
    }
    fn delete_locked(&self, c: &mut Connection, id: &str) -> Result<()> {
        let tx = c.transaction()?;
        tx.execute("INSERT OR IGNORE INTO removed(id) VALUES (?)", [id])?;
        tx.execute("DELETE FROM songs WHERE id=?", [id])?;
        tx.execute("DELETE FROM acquisition WHERE id=?", [id])?;
        tx.commit()?;
        let folder = self.dir.join(id);
        if folder.is_dir() {
            fs::remove_dir_all(folder)?;
        }
        Ok(())
    }
}
fn listened_ms(c: &Connection, id: &str) -> Result<i64> {
    Ok(c.query_row(
        "SELECT COALESCE(SUM(elapsed_ms),0) FROM listening WHERE song=?",
        [id],
        |r| r.get(0),
    )?)
}
pub fn find(c: &Connection, id: &str) -> Result<Option<Details>> {
    let row: Option<String> = c
        .query_row("SELECT body FROM songs WHERE id=?", [id], |r| r.get(0))
        .optional()?;
    Ok(row.map(|s| serde_json::from_str(&s)).transpose()?)
}
pub fn find_video(c: &Connection, video: &str) -> Result<Option<Details>> {
    let row: Option<String> = c
        .query_row(
            "SELECT body FROM songs WHERE video=?1 OR json_extract(body,'$.requestedExternalId')=?1",
            [video],
            |r| r.get(0),
        )
        .optional()?;
    Ok(row.map(|s| serde_json::from_str(&s)).transpose()?)
}
pub fn save(c: &Connection, d: &mut Details) -> Result<()> {
    ensure!(valid_id(&d.song.id), "Invalid ID");
    d.refresh();
    c.execute(
        "INSERT INTO songs(id,video,body) VALUES (?1,?2,?3)
        ON CONFLICT(id) DO UPDATE SET body=excluded.body, video=excluded.video",
        params![d.song.id, d.song.external_id, serde_json::to_string(d)?],
    )?;
    Ok(())
}
