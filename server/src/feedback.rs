//! Feedback repairs and undo switch versioned media pointers transactionally.
//! Explicit operator catalog previews remain staged for manual approval.
pub mod catalog_preview;
pub mod catalog_refresh;
mod progress;
use crate::lyric_context::{self, LyricContext};
use crate::vocals::{self, PartFix, Singers};
use crate::{ApiError, Incoming, Upload, library::*, visible_song, worker::run};
use anyhow::{Context, Result, ensure};
use axum::{
    Json,
    extract::{Path, State},
    http::StatusCode,
};
pub(crate) use progress::RepairProgress;
use rusqlite::{Connection, OpenFlags, OptionalExtension, TransactionBehavior, params};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{fs, path::Path as FsPath, time::Duration};
use tokio::process::Command;

const QUEUED_STAGE: &str = "Waiting for a background check";
const REASONS: [&str; 10] = [
    "early",
    "late",
    "drift",
    "wrong_words",
    "missing_lyrics",
    "wrong_part",
    "lead_bleed",
    "backing",
    "artifacts",
    "other",
];

pub fn schema(c: &Connection) -> Result<()> {
    c.execute_batch("PRAGMA foreign_keys=ON;
      CREATE TABLE IF NOT EXISTS votes(song TEXT NOT NULL REFERENCES songs(id) ON DELETE CASCADE,
        rating TEXT NOT NULL, reasons TEXT NOT NULL, note TEXT, position REAL, created_at INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS votes_by_song ON votes(song,rating);
      CREATE TABLE IF NOT EXISTS repairs(id TEXT PRIMARY KEY, song TEXT NOT NULL REFERENCES songs(id) ON DELETE CASCADE,
        status TEXT NOT NULL, body TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS repairs_by_song ON repairs(song);
      CREATE INDEX IF NOT EXISTS repairs_by_status ON repairs(status);
      UPDATE repairs SET status='queued', body=json_set(body,'$.job.status','queued','$.job.stage','Resuming repair')
        WHERE status='processing';")?;
    Ok(())
}

#[derive(Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
struct Job {
    id: String,
    status: String,
    stage: String,
    summary: String,
    reasons: Vec<String>,
    created_at: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    completed_at: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    retry: Option<crate::retry::Retry>,
    preview_audio: bool,
    preview_lyrics: bool,
    #[serde(default)]
    preview_parts: bool,
}
impl Job {
    fn set(&mut self, status: &str, stage: &str) {
        self.status = status.into();
        self.stage = stage.into();
        self.completed_at = (!matches!(status, "queued" | "processing")).then(now);
        self.retry = None;
    }
}
#[derive(Serialize, Deserialize, Clone, PartialEq)]
struct Version {
    lyrics: Vec<Line>,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    instrumental: bool,
    draft: bool,
    #[serde(default)]
    edited: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    repair_credit: Option<String>,
    audio: Audio,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    part_fix: Option<PartFix>,
}
impl Version {
    fn current(d: &Details) -> Self {
        Self {
            lyrics: d.lyrics.clone(),
            instrumental: d.song.instrumental,
            draft: d.lyrics_draft,
            edited: d.lyrics_edited,
            repair_credit: d.repair_credit.clone(),
            audio: d.audio.clone(),
            part_fix: d.part_fix.clone(),
        }
    }
    fn assign(&self, d: &mut Details) {
        d.lyrics = self.lyrics.clone();
        d.song.instrumental = self.instrumental;
        d.audio = self.audio.clone();
        d.part_fix = self.part_fix.clone();
        d.lyrics_draft = self.draft;
        d.lyrics_edited = self.edited;
        d.repair_credit = self.repair_credit.clone();
        d.refresh();
    }
}
#[derive(Serialize, Deserialize, Clone)]
struct Repair {
    job: Job,
    song: String,
    note: String,
    position: Option<f64>,
    // Keep distinct singer handoffs when several reports share a background job.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    part_positions: Vec<f64>,
    // A worker must re-check if a newer detector result arrives mid-analysis.
    #[serde(skip)]
    part_source: Option<String>,
    base: Version,
    proposal: Option<Version>,
}
impl Repair {
    fn queued(d: &Details, reasons: Vec<String>, note: String, position: Option<f64>) -> Self {
        let part_positions = position
            .filter(|_| reasons.iter().any(|r| r == "wrong_part"))
            .into_iter()
            .collect();
        Self {
            job: Job {
                id: uid(),
                status: "queued".into(),
                stage: QUEUED_STAGE.into(),
                summary: String::new(),
                reasons,
                created_at: now(),
                completed_at: None,
                retry: None,
                preview_audio: false,
                preview_lyrics: false,
                preview_parts: false,
            },
            song: d.song.id.clone(),
            note,
            position,
            part_positions,
            part_source: None,
            base: Version::current(d),
            proposal: None,
        }
    }

    fn store(&self, c: &Connection) -> Result<()> {
        c.execute(
            "INSERT INTO repairs(id,song,status,body) VALUES(?1,?2,?3,?4)
        ON CONFLICT(id) DO UPDATE SET status=excluded.status,body=excluded.body",
            params![
                self.job.id,
                self.song,
                self.job.status,
                serde_json::to_string(self)?
            ],
        )?;
        Ok(())
    }
}
fn latest(c: &Connection, song: &str) -> Result<Option<Repair>> {
    let raw: Option<String> = c
        .query_row(
            "SELECT body FROM repairs WHERE song=? ORDER BY rowid DESC LIMIT 1",
            [song],
            |r| r.get(0),
        )
        .optional()?;
    Ok(raw.map(|s| serde_json::from_str(&s)).transpose()?)
}

// A later request can extend a provider's cooldown. Project the current
// deadline without rewriting each deferred job or exposing the private body.
// A shared repair belongs in each reporter's history, with just their own
// reasons and position. Reviewers and single-user mode see all repairs.
const PUBLIC_JOB: &str = "
    WITH reports AS (
        SELECT repair, json_group_array(DISTINCT reason) reasons, min(position) position
        FROM issue_reports WHERE owner=?1 GROUP BY repair
    )
    SELECT json_extract(r.body,'$.job'), p.retry_at, p.attempt, r.song,
           CASE WHEN ?1 IS NULL THEN json_extract(r.body,'$.position') ELSE i.position END, i.reasons
    FROM repairs r LEFT JOIN provider_limits p
      ON p.provider=json_extract(r.body,'$.job.retry.provider')
    LEFT JOIN reports i ON i.repair=r.id";

fn public_job(row: &rusqlite::Row<'_>) -> Result<Job> {
    let mut job: Job = serde_json::from_str(&row.get::<_, String>(0)?)?;
    if let Some(reasons) = row.get::<_, Option<String>>(5)? {
        job.reasons = serde_json::from_str(&reasons)?;
    }
    if let Some(retry) = &mut job.retry
        && let Some(until) = row.get::<_, Option<i64>>(1)?
    {
        retry.retry_at = retry.retry_at.max(until.try_into()?);
        retry.attempt = retry.attempt.max(row.get(2)?);
    }
    if job.retry.as_ref().is_some_and(|r| {
        r.retry_at <= now()
            || match r.provider.as_str() {
                "video" | "music" | "lrclib" => !crate::providers::enabled(),
                s if s.starts_with("plugin:") => !crate::providers::enabled(),
                "astra" => !crate::providers::astra_enabled(),
                _ => false,
            }
    }) {
        job.retry = None;
        if job.status == "queued" {
            job.stage = QUEUED_STAGE.into();
        }
    }
    Ok(job)
}

fn report(c: &Connection, id: &str) -> Result<Json<Value>> {
    find(c, id)?.context("Song not found")?;
    let (good,bad):(i64,i64)=c.query_row("SELECT count(*) FILTER(WHERE rating='good'),count(*) FILTER(WHERE rating='bad') FROM votes WHERE song=?",[id],|r|Ok((r.get(0)?,r.get(1)?)))?;
    let mut q = c.prepare_cached(&format!(
        "{PUBLIC_JOB} WHERE r.song=?2 AND (?1 IS NULL OR i.repair IS NOT NULL) ORDER BY r.rowid DESC LIMIT 1"
    ))?;
    let mut rows = q.query(params![crate::accounts::request_owner(), id])?;
    let job = if let Some(row) = rows.next()? {
        let mut job = json!(public_job(row)?);
        if let Some(position) = row.get::<_, Option<f64>>(4)? {
            job["position"] = json!(position);
        }
        Some(job)
    } else {
        None
    };
    Ok(Json(json!({"good":good,"bad":bad,"job":job})))
}
/// Latest background check per song. The overview never includes notes or lyrics.
pub async fn list(State(app): State<App>) -> crate::Result<Json<Value>> {
    let c = app.conn.lock().unwrap();
    let mut q = c.prepare_cached(&format!(
        "{PUBLIC_JOB} WHERE r.rowid IN (SELECT MAX(rowid) FROM repairs
         WHERE ?1 IS NULL OR id IN (SELECT repair FROM reports) GROUP BY song) ORDER BY r.rowid DESC"
    ))?;
    let mut rows = q.query([crate::accounts::request_owner()])?;
    let mut reporters = crate::accounts::requesters(
        &c,
        "SELECT DISTINCT i.repair,a.id,a.name FROM issue_reports i JOIN accounts a ON i.owner=a.id
         ORDER BY i.repair,a.id",
    )?;
    let mut list = Vec::new();
    while let Some(row) = rows.next()? {
        let song = row.get::<_, String>(3)?;
        let job = public_job(row)?;
        let mut row = json!({"songId":song,"id":job.id,"status":job.status,"stage":job.stage,
            "reasons":job.reasons,"createdAt":job.created_at,"previewAudio":job.preview_audio,
            "previewLyrics":job.preview_lyrics,"previewParts":job.preview_parts});
        if let Some(reporters) = &mut reporters {
            row["requesters"] = json!(reporters.remove(&job.id).unwrap_or_default());
        }
        if let Some(at) = job.completed_at {
            row["completedAt"] = json!(at);
        }
        if let Some(retry) = job.retry {
            row["retry"] = json!(retry);
        }
        progress::attach(&app, &mut row);
        list.push(row);
    }
    Ok(Json(Value::Array(list)))
}

pub async fn read(State(app): State<App>, Path(id): Path<String>) -> crate::Result<Json<Value>> {
    let mut result = report(&app.conn.lock().unwrap(), &id)?;
    progress::attach(&app, &mut result.0["job"]);
    Ok(result)
}
#[derive(Deserialize)]
pub struct Vote {
    rating: String,
    #[serde(default)]
    reasons: Vec<String>,
    note: Option<String>,
    position: Option<f64>,
}

fn record(app: &App, id: &str, mut vote: Vote) -> Result<Json<Value>> {
    ensure!(
        matches!(vote.rating.as_str(), "good" | "bad"),
        "Choose good or bad"
    );
    ensure!(
        vote.rating == "good" || !vote.reasons.is_empty(),
        "Choose at least one issue"
    );
    ensure!(
        vote.reasons.len() <= REASONS.len()
            && vote.reasons.iter().all(|r| REASONS.contains(&r.as_str())),
        "Select a supported issue"
    );
    vote.reasons.sort();
    vote.reasons.dedup();
    let note = vote.note.unwrap_or_default().trim().to_owned();
    ensure!(
        note.chars().count() <= 2000,
        "The note must be at most 2,000 characters"
    );
    let mut c = app.conn.lock().unwrap();
    let tx = c.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let d = find(&tx, id)?.context("Song not found")?;
    ensure!(
        d.song.status == "ready",
        "Wait for this track to finish processing"
    );
    ensure!(
        vote.position
            .is_none_or(|v| v.is_finite() && v >= 0. && v <= d.song.duration + 0.5),
        "Invalid song position"
    );
    let part_report = vote.rating == "bad" && vote.reasons.iter().any(|r| r == "wrong_part");
    ensure!(
        !part_report || vote.position.is_some_and(|v| v <= d.song.duration),
        "Mark the time of the missed vocal change"
    );
    tx.execute(
        "INSERT INTO votes(song,rating,reasons,note,position,created_at) VALUES(?,?,?,?,?,?)",
        params![
            id,
            vote.rating,
            serde_json::to_string(&vote.reasons)?,
            if crate::accounts::owner().is_some() {
                ""
            } else {
                note.as_str()
            },
            vote.position,
            now() as i64
        ],
    )?;
    if vote.rating == "bad" {
        let reported = (vote.reasons.clone(), note.clone());
        let pending =
            latest(&tx, id)?.filter(|r| matches!(r.job.status.as_str(), "queued" | "processing"));
        if let Some(mut item) = pending {
            let only_part = vote.reasons == ["wrong_part"];
            if part_report
                && let Some(at) = vote.position
                && !item.part_positions.iter().any(|p| (p - at).abs() < 0.25)
            {
                item.part_positions.push(at);
            }
            // A part-only report must not shift a pending audio or lyric repair.
            if item.job.reasons == ["wrong_part"] {
                item.position = vote.position;
            } else if !only_part && item.job.status == "queued" {
                item.position = vote.position.or(item.position);
            }
            for reason in vote.reasons {
                if !item.job.reasons.contains(&reason) {
                    item.job.reasons.push(reason);
                }
            }
            if item.job.status == "queued" && !note.is_empty() {
                item.note = note;
            }
            item.store(&tx)?;
        } else {
            Repair::queued(&d, vote.reasons, note, vote.position).store(&tx)?;
        }
        if crate::accounts::owner().is_some() {
            let item = latest(&tx, id)?.context("Repair missing")?;
            crate::accounts::report(
                &tx,
                &d,
                &item.job.id,
                &serde_json::to_string(&Version::current(&d))?,
                &reported.0,
                vote.position,
                &reported.1,
            )?;
        }
    }
    tx.commit()?;
    app.repairs.notify_one();
    report(&c, id)
}

/// Enqueue exactly one operator check in an existing library. Do not call
/// Library::open here: startup recovery would reset other running jobs.
pub fn enqueue_lead(data: &FsPath, id: &str, position: f64) -> Result<Value> {
    ensure!(valid_id(id), "Invalid song ID");
    ensure!(
        position.is_finite() && position >= 0.,
        "Invalid song position"
    );
    let mut c = Connection::open_with_flags(
        data.join("library.sqlite3"),
        OpenFlags::SQLITE_OPEN_READ_WRITE,
    )
    .context("Open an existing Pjevo library with PJEVO_DATA")?;
    c.busy_timeout(Duration::from_secs(3))?;
    c.pragma_update(None, "foreign_keys", true)?;
    let tx = c.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let d = find(&tx, id)?.context("Song not found")?;
    ensure!(
        d.song.id == id && d.song.status == "ready",
        "Track must be ready"
    );
    ensure!(
        position < d.song.duration,
        "Position must be before the end of the song"
    );
    ensure!(
        d.audio.lead.is_some() && d.audio.backing.is_some() && d.audio.instrumental.is_some(),
        "Track needs all three separated stems"
    );
    ensure!(
        !tx.prepare("SELECT 1 FROM repairs WHERE song=? AND status IN ('queued','processing')")?
            .exists([id])?,
        "This song already has a check in progress"
    );
    ensure!(
        !latest(&tx, id)?.is_some_and(|r| r.job.status == "review"),
        "This song already has a preview awaiting review"
    );
    verify_urls(&data.join("songs"), id, &d.audio)?;
    let item = Repair::queued(&d, vec!["lead_bleed".into()], String::new(), Some(position));
    item.store(&tx)?;
    tx.commit()?;
    Ok(json!({"songId":id,"jobId":item.job.id,"status":"queued","position":position}))
}

pub async fn vote(
    State(app): State<App>,
    Path(id): Path<String>,
    body: Incoming<Vote>,
) -> crate::Result<Json<Value>> {
    Ok(record(&app, &id, body?.0)?)
}

fn conflict() -> ApiError {
    ApiError(
        StatusCode::CONFLICT,
        "The track or repair changed. Refresh before continuing. Your edits are preserved.".into(),
    )
}
// A reviewer may open a report after another repair or a revert. Always
// compare the two snapshots from the reported job, never the latest edit.
pub(crate) fn report_versions(
    c: &Connection,
    song: &str,
    job: &str,
    version: &str,
) -> crate::Result<(Details, Option<Details>, String)> {
    let raw: String = c
        .query_row(
            "SELECT body FROM repairs WHERE id=? AND song=?",
            params![job, song],
            |r| r.get(0),
        )
        .optional()?
        .ok_or_else(ApiError::not_found)?;
    let item: Repair = serde_json::from_str(&raw)?;
    let mut original = find(c, song)?.ok_or_else(ApiError::not_found)?;
    if item.job.id != job
        || item.song != song
        || original.song.id != song
        || original.song.status != "ready"
        || crate::accounts::digest(&serde_json::to_string(&item.base)?) != version
    {
        return Err(ApiError::not_found());
    }
    item.base.assign(&mut original);
    let fixed = item
        .proposal
        .filter(|_| matches!(item.job.status.as_str(), "review" | "applied" | "reverted"))
        .map(|v| {
            let mut fixed = original.clone();
            v.assign(&mut fixed);
            fixed
        });
    Ok((original, fixed, item.job.status))
}

pub fn preview_media(app: &App, id: &str, url: &str) -> Result<bool> {
    let c = app.conn.lock().unwrap();
    let Some(item) = latest(&c, id)? else {
        return Ok(false);
    };
    if item.job.status != "review" || !item.job.preview_audio {
        return Ok(false);
    }
    Ok(item.proposal.is_some_and(|p| {
        [p.audio.lead, p.audio.backing, p.audio.instrumental]
            .iter()
            .any(|v| v.as_deref() == Some(url))
    }))
}

pub async fn preview(
    State(app): State<App>,
    Path(id): Path<String>,
) -> crate::Result<Json<Details>> {
    let c = app.conn.lock().unwrap();
    let mut d = find(&c, &id)?.context("Song not found")?;
    let item = latest(&c, &id)?
        .filter(|r| r.job.status == "review")
        .ok_or_else(conflict)?;
    if item.base != Version::current(&d) {
        return Err(conflict());
    }
    item.proposal
        .context("No preview available")?
        .assign(&mut d);
    d.song = visible_song(d.song);
    vocals::attach(&app, &mut d);
    d.part_fix = None;
    Ok(Json(d))
}

#[derive(Deserialize)]
pub struct Decision {
    #[serde(rename = "jobId")]
    job_id: String,
}

fn decide(app: &App, id: &str, job: &str, revert: bool) -> crate::Result<Json<Value>> {
    let mut c = app.conn.lock().unwrap();
    let tx = c.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let d = find(&tx, id)?.context("Song not found")?;
    let raw: String = tx
        .query_row(
            "SELECT body FROM repairs WHERE song=? AND id=?",
            [id, job],
            |r| r.get(0),
        )
        .optional()?
        .ok_or_else(conflict)?;
    let mut item: Repair = serde_json::from_str(&raw)?;
    let proposal = item.proposal.as_ref().ok_or_else(conflict)?;
    let (from, to) = if revert {
        if item.job.status != "applied" {
            return Err(conflict());
        }
        item.job.set("reverted", "Previous version restored");
        (proposal, &item.base)
    } else {
        if item.job.status != "review" || latest(&tx, id)?.is_none_or(|r| r.job.id != job) {
            return Err(conflict());
        }
        item.job.set("applied", "Repair applied");
        (&item.base, proposal)
    };
    if *from != Version::current(&d) {
        return Err(conflict());
    }
    if !revert {
        validate_switch(&app.dir, &d, &item)?;
    }
    commit_version(app, tx, d, &item, to)?;
    Ok(report(&c, id)?)
}

fn commit_version(
    app: &App,
    tx: rusqlite::Transaction<'_>,
    mut d: Details,
    item: &Repair,
    to: &Version,
) -> Result<()> {
    let id = &item.song;
    ensure!(
        d.song.id == *id && d.song.status == "ready",
        "Track changed"
    );
    let audio_changed = d.audio != to.audio;
    let classification_changed = d.song.instrumental != to.instrumental;
    let alignment_changed = audio_changed || d.lyrics != to.lyrics || d.lyrics_draft != to.draft;
    verify_urls(&app.dir, id, &to.audio)?;
    to.assign(&mut d);
    save(&tx, &mut d)?;
    item.store(&tx)?;
    if item.job.status == "applied"
        && item.base.lyrics.is_empty()
        && !to.draft
        && !to.lyrics.is_empty()
    {
        crate::accounts::verified(&tx, &item.job.id)?;
    }
    tx.commit()?;
    if audio_changed || classification_changed {
        app.vocals.refresh(id);
    }
    if alignment_changed {
        app.alignment.forget(id);
        if crate::alignment::eligible(&d) {
            app.alignment.request(id);
        }
    }
    Ok(())
}

// A good backing part can double a lead intentionally. Close that review
// without writing to the song or changing its vote totals.
fn keep_current(app: &App, id: &str, job: &str) -> crate::Result<Json<Value>> {
    let mut c = app.conn.lock().unwrap();
    let tx = c.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let mut item = latest(&tx, id)?
        .filter(|r| r.job.id == job && r.job.status == "review")
        .ok_or_else(conflict)?;
    item.job.set("unchanged", "Current version kept");
    item.job.summary = "Review closed. The mix and lyrics are unchanged.".into();
    item.job.preview_audio = false;
    item.job.preview_lyrics = false;
    item.job.preview_parts = false;
    item.store(&tx)?;
    tx.commit()?;
    Ok(report(&c, id)?)
}

pub async fn keep(
    State(app): State<App>,
    Path(id): Path<String>,
    body: Incoming<Decision>,
) -> crate::Result<Json<Value>> {
    keep_current(&app, &id, &body?.0.job_id)
}

pub async fn apply(
    State(app): State<App>,
    Path(id): Path<String>,
    body: Incoming<Decision>,
) -> crate::Result<Json<Value>> {
    decide(&app, &id, &body?.0.job_id, false)
}
pub async fn revert(
    State(app): State<App>,
    Path(id): Path<String>,
    body: Incoming<Decision>,
) -> crate::Result<Json<Value>> {
    decide(&app, &id, &body?.0.job_id, true)
}

fn file_ok(path: &FsPath) -> bool {
    path.symlink_metadata()
        .is_ok_and(|m| m.file_type().is_file() && m.len() > 0)
}
fn verify_urls(songs: &FsPath, id: &str, audio: &Audio) -> Result<()> {
    let dir = songs.join(id);
    ensure!(
        valid_id(id) && dir.is_dir() && !dir.is_symlink(),
        "Missing local media"
    );
    for url in [
        Some(&audio.original),
        audio.lead.as_ref(),
        audio.backing.as_ref(),
        audio.instrumental.as_ref(),
    ]
    .into_iter()
    .flatten()
    {
        let name = url
            .strip_prefix(&format!("/media/{id}/"))
            .context("Expected a local recording")?;
        let (stem, ext) = name.split_once('.').context("Invalid local recording")?;
        ensure!(
            valid_id(stem)
                && matches!(
                    ext,
                    "wav" | "flac" | "mp3" | "mp4" | "m4a" | "aac" | "opus" | "ogg"
                )
                && file_ok(&dir.join(name)),
            "Expected local audio is missing or unsafe"
        );
    }
    Ok(())
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Files {
    lead: String,
    backing: String,
    instrumental: String,
}
#[derive(Deserialize)]
struct Proposal {
    summary: String,
    #[serde(default, rename = "catalogVerified")]
    catalog_verified: bool,
    #[serde(default, rename = "lyricContext")]
    lyric_context: Option<Value>,
    #[serde(default, rename = "repairCredit")]
    repair_credit: Option<String>,
    lyrics: Option<Vec<Line>>,
    audio: Option<Files>,
    singers: Option<Singers>,
}
pub(crate) async fn flac(path: &FsPath, duration: f64) -> Result<(u64, u64)> {
    ensure!(file_ok(path), "Missing preview file");
    let bytes = run(
        Command::new("ffprobe")
            .args([
                "-v",
                "error",
                "-f",
                "flac",
                "-protocol_whitelist",
                "file",
                "-show_entries",
                "stream=codec_name,channels,sample_rate,duration_ts",
                "-of",
                "json",
            ])
            .arg(path),
        "Validate audio",
        15,
        None,
    )
    .await?;
    let data: Value = serde_json::from_slice(&bytes)?;
    let track = &data["streams"][0];
    let rate = track["sample_rate"]
        .as_str()
        .context("Missing sample rate")?
        .parse::<u64>()?;
    let samples = track["duration_ts"]
        .as_u64()
        .context("Missing sample count")?;
    ensure!(
        track["codec_name"] == "flac"
            && track["channels"] == 2
            && matches!(rate, 44100 | 48000)
            && samples > 0
            && (samples as f64 / rate as f64 - duration).abs() < 0.3,
        "The proposed recording has different timing"
    );
    // Parse the full bitstream before permitting a swap.
    run(
        Command::new("ffmpeg")
            .args([
                "-v",
                "error",
                "-nostdin",
                "-xerror",
                "-f",
                "flac",
                "-protocol_whitelist",
                "file",
                "-i",
            ])
            .arg(path)
            .args(["-vn", "-f", "null", "-"]),
        "Decode preview",
        120,
        None,
    )
    .await?;
    Ok((rate, samples))
}

fn check_fix(lines: &[Line], duration: f64) -> Result<()> {
    check_lines(lines)?;
    ensure!(
        !lines.is_empty()
            && lines.iter().all(|l| !l.text.trim().is_empty()
                && l.end <= duration + 0.3
                && l.end > l.start
                && l.words.windows(2).all(|p| p[0].start <= p[1].start)
                && l.words.iter().all(|w| !w.text.trim().is_empty()
                    && w.text.len() <= 8192
                    && w.end > w.start
                    && w.start >= l.start - 0.1
                    && w.end <= l.end + 0.1)),
        "The proposed lyric times do not match this track"
    );
    Ok(())
}

// Catalog lyrics and manually saved text can be retimed, never rewritten by
// a generated draft. Preserve both the displayed lines and the sung words.
fn allows_words(base: &Version, lines: &[Line]) -> bool {
    (!base.edited && (base.draft || base.lyrics.is_empty()))
        || (base.lyrics.len() == lines.len()
            && base.lyrics.iter().zip(lines).all(|(a, b)| {
                a.text == b.text
                    && a.words
                        .iter()
                        .map(|w| &w.text)
                        .eq(b.words.iter().map(|w| &w.text))
            }))
}

fn validate_switch(root: &FsPath, d: &Details, item: &Repair) -> Result<()> {
    let id = &item.song;
    let base = &item.base;
    let next = item.proposal.as_ref().context("Missing repair")?;
    let lyrics = next.lyrics != base.lyrics;
    let audio = next.audio != base.audio;
    let parts = next.part_fix != base.part_fix;
    ensure!(
        d.song.id == *id && d.song.status == "ready" && *base == Version::current(d),
        "Track changed"
    );
    ensure!(
        (audio || lyrics || parts)
            && item.job.preview_audio == audio
            && item.job.preview_lyrics == lyrics
            && item.job.preview_parts == parts
            && (!parts
                || (item.job.reasons.iter().any(|r| r == "wrong_part")
                    && !item.part_positions.is_empty()
                    && next.part_fix.is_some()))
            && (item.job.reasons != ["wrong_part"] || (!audio && !lyrics))
            && next.audio.original == base.audio.original
            && next.edited == base.edited,
        "Unexpected repair contents"
    );
    if lyrics {
        check_fix(&next.lyrics, d.song.duration)?;
        ensure!(allows_words(base, &next.lyrics), "Protected lyrics changed");
        ensure!(
            base.draft || base.lyrics.is_empty() || !next.draft,
            "Trusted lyrics would be reclassified"
        );
    } else {
        ensure!(
            next.draft == base.draft && next.repair_credit == base.repair_credit,
            "Unexpected change to lyric source"
        );
    }
    verify_urls(root, id, &base.audio)?;
    verify_urls(root, id, &next.audio)?;
    if audio {
        let prefix = format!("/media/{id}/repair-");
        let key = next
            .audio
            .lead
            .as_deref()
            .and_then(|v| v.strip_prefix(&prefix))
            .and_then(|v| v.strip_suffix("-lead.flac"))
            .filter(|s| valid_id(s))
            .context("Invalid repair stem")?;
        ensure!(
            next.audio.backing.as_deref() == Some(&format!("{prefix}{key}-backing.flac"))
                && next.audio.instrumental.as_deref()
                    == Some(&format!("{prefix}{key}-instrumental.flac")),
            "Mismatched repair stems"
        );
    }
    Ok(())
}

async fn validate_output(
    folder: &FsPath,
    d: &Details,
    output: &FsPath,
    proposal: Proposal,
) -> Result<(Version, String)> {
    let mut next = Version::current(d);
    let summary = proposal.summary.trim();
    ensure!(
        !summary.is_empty()
            && summary.len() <= 3000
            && !summary.contains('/')
            && !summary.contains('\\'),
        "Invalid summary"
    );
    if let Some(lines) = proposal.lyrics
        && lines != next.lyrics
        && allows_words(&next, &lines)
    {
        check_fix(&lines, d.song.duration)?;
        next.lyrics = lines;
        next.instrumental = false;
        if !d.lyrics_edited && (d.lyrics_draft || d.lyrics.is_empty()) {
            next.draft = !proposal.catalog_verified;
        }
        // Only a changed lyric version can carry a new repair attribution.
        // Old helpers and audio-only checks remain compatible.
        next.repair_credit = proposal.repair_credit.filter(|label| {
            label.starts_with("Lyrics repair · ")
                && label.len() <= 180
                && label.chars().all(|ch| {
                    ch.is_ascii_alphanumeric() || matches!(ch, ' ' | '.' | '-' | '_' | '·')
                })
        });
    }
    if let Some(audio) = proposal.audio {
        ensure!(
            audio.lead == "lead.flac"
                && audio.backing == "backing.flac"
                && audio.instrumental == "instrumental.flac",
            "Unexpected preview names"
        );
        ensure!(
            !output.is_symlink() && !folder.is_symlink(),
            "Invalid project folder"
        );
        let files = [audio.lead, audio.backing, audio.instrumental];
        let mut layout = None;
        for file in &files {
            let shape = flac(&output.join(file), d.song.duration).await?;
            ensure!(layout.is_none_or(|l| l == shape), "Stems differ in length");
            layout = Some(shape);
        }
        let key = uid();
        let names = files.map(|f| format!("repair-{key}-{f}"));
        // Exclusive links publish validated files on the same filesystem. The
        // media route cannot see these names before the repair commits to SQLite.
        for (src, name) in ["lead.flac", "backing.flac", "instrumental.flac"]
            .iter()
            .zip(&names)
        {
            fs::hard_link(output.join(src), folder.join(name))?;
        }
        [next.audio.lead, next.audio.backing, next.audio.instrumental] =
            names.map(|name| Some(format!("/media/{}/{name}", d.song.id)));
    }
    Ok((next, summary.into()))
}

// The same eligible rows decide both sides of the handoff. A superseded
// report must never hold up imports. Singer-only checks can run alongside one.
const CURRENT_REPAIRS: &str = "
    SELECT r.rowid AS sequence, r.body, r.status, json_extract(r.body, '$.job.reasons') = '[\"wrong_part\"]' AS parts_only
    FROM repairs r LEFT JOIN provider_limits p
      ON p.provider=json_extract(r.body,'$.job.retry.provider')
    WHERE r.status IN ('queued','processing')
      AND r.rowid = (SELECT MAX(rowid) FROM repairs WHERE song = r.song)
      AND (r.status='processing' OR
           (NOT ?2 AND json_extract(r.body,'$.job.retry.provider') IN ('video','music','lrclib')) OR
           (NOT ?2 AND json_extract(r.body,'$.job.retry.provider') LIKE 'plugin:%') OR
           (NOT ?3 AND json_extract(r.body,'$.job.retry.provider')='astra') OR
           MAX(COALESCE(json_extract(r.body,'$.job.retry.retryAt'),0),COALESCE(p.retry_at,0)) <= ?1)";

fn repair_window() -> (i64, bool, bool) {
    (
        now() as i64,
        crate::providers::enabled(),
        crate::providers::astra_enabled(),
    )
}

pub(crate) fn runnable(c: &Connection) -> Result<bool> {
    Ok(c.prepare_cached(CURRENT_REPAIRS)?.exists(repair_window())?)
}

pub(crate) fn priority_pending(c: &Connection) -> Result<bool> {
    Ok(c.prepare_cached(&format!(
        "SELECT 1 FROM ({CURRENT_REPAIRS}) WHERE NOT parts_only"
    ))?
    .exists(repair_window())?)
}

fn claim(app: &App) -> Result<Option<(Repair, Details)>> {
    let mut c = app.conn.lock().unwrap();
    let tx = c.transaction_with_behavior(TransactionBehavior::Immediate)?;
    // Reserve under the same connection -> timing lock order as claim_processing.
    let busy = app.timing.lock().unwrap().foreground().is_some();
    let (at, catalog, astra) = repair_window();
    let raw: Option<String> = tx
        .query_row(
            &format!(
                "SELECT body FROM ({CURRENT_REPAIRS}) WHERE status='queued'
                     AND (NOT ?4 OR parts_only) ORDER BY sequence LIMIT 1"
            ),
            params![at, catalog, astra, busy],
            |r| r.get(0),
        )
        .optional()?;
    let Some(raw) = raw else { return Ok(None) };
    let mut item: Repair = serde_json::from_str(&raw)?;
    let mut d = find(&tx, &item.song)?.context("Song not found")?;
    let audio = item
        .job
        .reasons
        .iter()
        .any(|r| matches!(r.as_str(), "lead_bleed" | "backing" | "artifacts"));
    item.job.set(
        "processing",
        if audio {
            "Checking the vocal mix"
        } else if !item.part_positions.is_empty() {
            "Checking vocal changes"
        } else {
            "Checking lyric timing and text"
        },
    );
    item.store(&tx)?;
    tx.commit()?;
    drop(c);
    if !item.part_positions.is_empty() {
        vocals::attach(app, &mut d);
        item.part_source = d.song.vocal_version.clone();
    }
    Ok(Some((item, d)))
}

fn repair_context(
    app: &App,
    d: &Details,
    reasons: &[String],
) -> Result<(bool, Option<LyricContext>)> {
    if d.lyrics_edited
        || (d.song.instrumental
            && !reasons
                .iter()
                .any(|r| matches!(r.as_str(), "missing_lyrics" | "wrong_words")))
        || !(d.lyrics_draft || d.lyrics.is_empty())
        || !reasons.iter().any(|r| {
            matches!(
                r.as_str(),
                "early" | "late" | "drift" | "wrong_words" | "missing_lyrics" | "other"
            )
        })
        || !lyric_context::authorized(app, &d.song)?
    {
        return Ok((false, None));
    }
    let cached = LyricContext::load(&app.dir.join(&d.song.id), &d.song);
    Ok((true, cached))
}

// Match the local repair helper's inputs. A free-text "other" report can
// trigger mix repair even when no explicit audio reason was selected.
fn repair_inputs<'a>(d: &'a Details, reasons: &[String]) -> impl Iterator<Item = &'a str> {
    let mix = reasons
        .iter()
        .any(|r| matches!(r.as_str(), "lead_bleed" | "backing" | "artifacts" | "other"));
    let protected = d.lyrics_edited || (!d.lyrics.is_empty() && !d.lyrics_draft);
    let vocals = mix
        || reasons.iter().any(|r| match r.as_str() {
            "early" | "late" | "drift" => true,
            "wrong_words" | "missing_lyrics" => !protected,
            _ => false,
        });
    let lead = vocals || reasons.iter().any(|r| r == "wrong_part");
    let a = &d.audio;
    [
        a.lead.as_deref().filter(|_| lead),
        a.backing.as_deref().filter(|_| vocals),
        a.instrumental.as_deref().filter(|_| mix),
        mix.then_some(a.original.as_str()),
    ]
    .into_iter()
    .flatten()
}

// Preserve the existing recording-bound sheet format so attached and local
// repair workers can use the same verified lyrics with no provider credentials.
fn cached_timings(folder: &FsPath, song: &Song, body: &mut Value) -> bool {
    let path = folder.join("catalog-timing.json");
    if !path
        .symlink_metadata()
        .is_ok_and(|m| m.is_file() && m.len() <= 2_000_000)
    {
        return false;
    }
    let Some(mut cached) = fs::read(path)
        .ok()
        .and_then(|b| serde_json::from_slice::<Value>(&b).ok())
    else {
        return false;
    };
    let Some(recording) = cached.get_mut("recording").filter(|r| r.is_object()) else {
        return false;
    };
    let legacy = recording.get("externalId").is_none();
    if legacy && crate::providers::normalize_record(recording).is_err() {
        return false;
    }
    if *recording
        != json!({"id":song.id,"externalId":song.external_id,
        "artist":song.artist,"title":song.title,"duration":song.duration})
    {
        return false;
    }
    let Some(sheet) = cached.get_mut("sheet").filter(|s| s.is_object()) else {
        return false;
    };
    if legacy && crate::providers::normalize_record(sheet).is_err() {
        return false;
    }
    let Some(crate::worker::CatalogMatch::Timed(lines, credit)) =
        crate::worker::parse_match(sheet.to_string().as_bytes(), song.duration)
    else {
        return false;
    };
    if !credit.starts_with("Music catalog · ")
        && !credit.starts_with("Line timing · LRCLIB")
        && !credit.starts_with("Word timing · LRCLIB")
    {
        return false;
    }
    // Workers read current sheets directly. Pass a validated legacy sheet
    // inline so the worker can stay offline and never needs the profile.
    if legacy {
        body["catalogSheet"] = json!({"lyrics": lines, "credit": credit});
    }
    true
}

async fn generate(app: &App, item: &Repair, d: &Details) -> Result<(Version, String)> {
    ensure!(Version::current(d) == item.base, "Track changed");
    verify_urls(&app.dir, &item.song, &d.audio)?;
    let folder = app.dir.join(&item.song);
    // Each attempt gets its own directory, including after an interrupted job.
    let output = Upload(folder.join(format!(".repair-{}", uid())));
    fs::create_dir(&output.0)?;
    let (allow_catalog, context) = repair_context(app, d, &item.job.reasons)?;
    let allow_lookup = allow_catalog && crate::providers::enabled();
    let mut body = json!({
        "song":d, "reasons":item.job.reasons, "note":item.note, "position":item.position,
        "folder":folder, "output":output.0, "allowLookup":false,"allowCatalog":allow_catalog
    });
    let mut limits = crate::retry::cooldowns(app)?;
    if let Some(values) = limits.as_object_mut() {
        values.retain(|key, _| !key.starts_with("plugin:"));
    }
    body["cooldowns"] = limits;
    if !item.part_positions.is_empty() {
        // Use the word-aligned sheet as evidence only, never as an edit to stored lyrics.
        let mut aligned = d.clone();
        crate::alignment::attach(app, &mut aligned);
        body["partLyrics"] = serde_json::to_value(&aligned.lyrics)?;
        body["partPositions"] = json!(item.part_positions);
    }
    if let Some(reference) = context {
        body["lyricContext"] = serde_json::to_value(reference)?;
    }
    let cached = allow_catalog && cached_timings(&folder, &d.song, &mut body);
    if allow_lookup && !cached {
        use crate::worker::CatalogMatch;
        match crate::worker::catalog_timings(app, &d.song).await {
            Ok(Some(CatalogMatch::Timed(lines, credit))) => {
                body["catalogSheet"] = json!({"lyrics": lines, "credit": credit});
            }
            Ok(Some(CatalogMatch::Plain(reference))) => {
                let _ = reference.save(&folder, &d.song);
                body["lyricContext"] = serde_json::to_value(reference)?;
            }
            Err(e) if e.is::<crate::retry::Retry>() => return Err(e),
            _ => (),
        }
    }
    let report = |line: &str| {
        if let Some(p) = app.repair_progress.lock().unwrap().as_mut() {
            p.event(line);
        }
    };
    let bytes = if app.models.repair.attached() {
        let reply = app
            .models
            .repair
            .python(
                "repair",
                body,
                3600,
                |_| {},
                |line| {
                    report(line);
                    Ok(())
                },
            )
            .await?;
        let crate::models::Reply::Complete(bytes) = reply else {
            anyhow::bail!("Repair processor disconnected or failed");
        };
        bytes
    } else {
        for url in repair_inputs(d, &item.job.reasons) {
            vocals::hydrate_stem(&item.song, FsPath::new(url)).await?;
        }
        let mut cmd = Command::new("nice");
        if !crate::providers::astra_enabled() {
            cmd.env("PJEVO_ASTRA", "off");
        }
        crate::worker::run_reporting(
            cmd.env("PJEVO_REPAIR_PROGRESS", "1")
                .args(["-n", "10", "python", "tools/repair.py"]),
            "Repair",
            3600,
            Some(serde_json::to_vec(&body)?),
            report,
        )
        .await?
    };
    if let Some(p) = app.repair_progress.lock().unwrap().as_mut() {
        p.verify();
    }
    ensure!(bytes.len() <= 4 * 1024 * 1024, "Unexpected response size");
    let value: Value = serde_json::from_slice(&bytes)?;
    crate::retry::check_response(app, &value, value["catalogVerified"] == true)?;
    let mut proposal: Proposal = serde_json::from_value(value)?;
    let reference = proposal.lyric_context.take();
    let fix = proposal
        .singers
        .take()
        .map(|after| {
            PartFix::checked(
                d.singers
                    .as_ref()
                    .context("Missing original singer timeline")?,
                after,
                d.song.duration,
                &item.part_positions,
            )
        })
        .transpose()?;
    let (mut version, summary) = validate_output(&folder, d, &output.0, proposal).await?;
    if let Some(fix) = fix {
        version.part_fix = Some(fix);
    }
    if allow_lookup
        && let Some(data) = reference
        && let Ok(reference) = serde_json::from_value::<LyricContext>(data)
    {
        let _ = reference.save(&folder, &d.song);
    }
    Ok((version, summary))
}

// True only when this very attempt was verified and committed.
fn complete(app: &App, item: &Repair, result: Result<(Version, String)>) -> Result<bool> {
    let mut c = app.conn.lock().unwrap();
    let tx = c.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let Some(mut pending) = latest(&tx, &item.song)? else {
        return Ok(false);
    };
    if pending.job.id != item.job.id || pending.job.status != "processing" {
        return Ok(false);
    }
    let current = find(&tx, &item.song)?.context("Song not found")?;
    if current.song.status != "ready"
        || pending.base != item.base
        || Version::current(&current) != item.base
    {
        pending.job.set("failed", "Track changed");
        pending.job.summary="The track changed during the check. Your changes are safe. Report the issue again to check the latest version.".into();
    } else if let Some(retry) = result
        .as_ref()
        .err()
        .and_then(|e| e.downcast_ref::<crate::retry::Retry>())
    {
        // Keep this row, including any reports coalesced during the attempt.
        // Releasing the slot must not move this song behind newer repairs.
        pending.job.set("queued", "Waiting for provider retry");
        pending.job.retry = Some(retry.clone());
    } else if pending.job.reasons != item.job.reasons
        || pending.part_positions != item.part_positions
    {
        pending.job.set("queued", "Checking additional feedback");
    } else if !item.part_positions.is_empty() && {
        let mut active = current.clone();
        vocals::attach(app, &mut active);
        active.song.vocal_version != item.part_source
    } {
        pending.job.set("queued", "Rechecking updated vocal parts");
    } else {
        let checked = result.and_then(|(version, summary)| {
            pending.job.summary = summary;
            pending.job.preview_audio = version.audio != item.base.audio;
            pending.job.preview_lyrics = version.lyrics != item.base.lyrics;
            pending.job.preview_parts = version.part_fix != item.base.part_fix;
            pending.proposal = (pending.job.preview_audio
                || pending.job.preview_lyrics
                || pending.job.preview_parts)
                .then_some(version);
            if pending.proposal.is_some() {
                validate_switch(&app.dir, &current, &pending)?;
            }
            Ok(())
        });
        match checked {
            Ok(()) if let Some(to) = &pending.proposal => {
                pending.job.set("applied", "Repair applied");
                commit_version(app, tx, current, &pending, to)?;
                return Ok(true);
            }
            Ok(()) => pending.job.set("unchanged", "No reliable change found"),
            Err(e) => {
                eprintln!("Repair {}: {e}", item.job.id);
                pending.proposal = None;
                pending.job.preview_audio = false;
                pending.job.preview_lyrics = false;
                pending.job.preview_parts = false;
                pending.job.set("failed", "Repair failed");
                pending.job.summary =
                    "The repair could not be verified. Your track is unchanged.".into();
            }
        }
    }
    pending.store(&tx)?;
    tx.commit()?;
    Ok(pending.job.status == "unchanged")
}

// A failed transaction leaves both the song and the job untouched. Recheck
// ownership before recording the error without running the repair again.
fn finish(app: &App, item: &Repair, result: Result<(Version, String)>) -> Result<bool> {
    complete(app, item, result).or_else(|error| complete(app, item, Err(error)))
}

// Old feedback workers stored a preview after checking its contents. Recheck
// the files outside the DB lock. Only commit the exact row we inspected if
// it remains the latest job and still describes the current recording.
async fn migrate_review(app: &App, id: &str, job: &str, body: &str) -> Result<()> {
    let mut item: Repair = serde_json::from_str(body)?;
    ensure!(
        item.song == id && item.job.id == job && item.job.status == "review",
        "Mismatched repair identity"
    );
    let proposed = item.proposal.as_mut().context("Missing repair proposal")?;
    // The operator command can stage an existing feedback job. Its summary
    // identifies it even when a regular repair also found verified lyrics.
    if item
        .job
        .summary
        .starts_with("Matched timed catalog lyrics to this recording.")
    {
        return Ok(());
    }
    // Older workers marked timing-only corrections as drafts too. Keep
    // trusted wording protected on subsequent feedback after migration.
    if item.job.preview_lyrics && !item.base.draft && !item.base.lyrics.is_empty() {
        proposed.draft = false;
    }
    let proposed = item.proposal.as_ref().unwrap();
    let original = app.get(id)?;
    validate_switch(&app.dir, &original, &item)?;
    if item.job.preview_audio {
        let mut layout = None;
        let audio = &proposed.audio;
        for stem in [&audio.lead, &audio.backing, &audio.instrumental] {
            let name = stem
                .as_deref()
                .and_then(|v| v.rsplit('/').next())
                .context("Missing stem")?;
            crate::blob::hydrate(id, name).await?;
            let shape = flac(&app.dir.join(id).join(name), original.song.duration).await?;
            ensure!(layout.is_none_or(|l| l == shape), "Stems differ in length");
            layout = Some(shape);
        }
    }
    let mut c = app.conn.lock().unwrap();
    let tx = c.transaction_with_behavior(TransactionBehavior::Immediate)?;
    if !tx
        .prepare(
            "SELECT 1 FROM repairs WHERE song=?1 AND id=?2 AND body=?3 AND status='review'
            AND rowid=(SELECT MAX(rowid) FROM repairs WHERE song=?1)",
        )?
        .exists([id, job, body])?
    {
        return Ok(());
    }
    let current = find(&tx, id)?.context("Song not found")?;
    ensure!(
        current.song.duration == original.song.duration,
        "Recording changed"
    );
    validate_switch(&app.dir, &current, &item)?;
    item.job.set("applied", "Repair applied");
    commit_version(app, tx, current, &item, proposed)
}

async fn migrate_reviews(app: &App) -> Result<()> {
    let reviews = {
        let c = app.conn.lock().unwrap();
        let mut query = c.prepare(
            "SELECT song,id,body FROM repairs WHERE status='review'
            AND rowid IN (SELECT MAX(rowid) FROM repairs GROUP BY song)",
        )?;
        query
            .query_map([], |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, String>(2)?,
                ))
            })?
            .collect::<rusqlite::Result<Vec<_>>>()?
    };
    for (id, job, body) in reviews {
        if let Err(e) = migrate_review(app, &id, &job, &body).await {
            eprintln!("Skipped previous repair {job}: {e}");
        }
    }
    Ok(())
}

async fn step(app: &App) -> Result<bool> {
    // Avoid reserving the writer while all eligible providers are cooling down.
    if !runnable(&app.conn.lock().unwrap())? {
        return Ok(false);
    }
    let Some((item, d)) = claim(app)? else {
        return Ok(false);
    };
    let rates = app.timing.lock().unwrap().repair_rates();
    let progress = RepairProgress::start(&item.job, d.song.duration, item.position, rates);
    *app.repair_progress.lock().unwrap() = Some(progress);
    let result = generate(app, &item, &d).await;
    let outcome = finish(app, &item, result);
    let progress = app.repair_progress.lock().unwrap().take();
    app.notify.notify_one();
    if outcome?
        && let Some(p) = progress
        && !p.samples.is_empty()
    {
        app.timing.lock().unwrap().learn_repair(p.samples);
    }
    Ok(true)
}

pub async fn worker(app: App) {
    if let Err(e) = migrate_reviews(&app).await {
        eprintln!("Could not restore pending repairs: {e}");
    }
    loop {
        match step(&app).await {
            Ok(true) => {}
            Ok(false) => {
                // In-process reports wake immediately. A separate CLI process
                // can only signal this worker through the durable queue.
                let _ = tokio::time::timeout(Duration::from_secs(3), app.repairs.notified()).await;
            }
            Err(e) => {
                eprintln!("Repair queue error: {e}");
                tokio::time::sleep(Duration::from_secs(2)).await;
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    fn fixture() -> Result<(Upload, App)> {
        let tmp = Upload(std::env::temp_dir().join(uid()));
        let app = Library::open(&tmp.0)?;
        let mut d = Details::fresh();
        d.song.id = "demo".into();
        d.ready();
        d.song.duration = 0.5;
        d.audio.original = "/media/demo/original.flac".into();
        fs::create_dir(app.dir.join("demo"))?;
        fs::write(app.dir.join("demo/original.flac"), b"original")?;
        save(&app.conn.lock().unwrap(), &mut d)?;
        Ok((tmp, app))
    }
    fn bad(reason: &str) -> Vote {
        Vote {
            rating: "bad".into(),
            reasons: vec![reason.into()],
            note: Some("Private note".into()),
            position: Some(0.1),
        }
    }
    fn changed(item: &Repair) -> Version {
        let mut v = item.base.clone();
        v.lyrics = vec![Line {
            start: 0.12345678901234568,
            end: 0.49,
            text: "After".into(),
            words: vec![],
        }];
        v.draft = true;
        v
    }

    #[test]
    fn reviewer_comparison_stays_bound_to_the_reported_job() -> Result<()> {
        let (_tmp, app) = fixture()?;
        let _ = record(&app, "demo", bad("wrong_words"))?;
        let (item, _) = claim(&app)?.unwrap();
        let version = crate::accounts::digest(&serde_json::to_string(&item.base)?);
        let compare = || report_versions(&app.conn.lock().unwrap(), "demo", &item.job.id, &version);
        assert!(compare().unwrap().1.is_none());
        assert!(complete(&app, &item, Ok((changed(&item), "Words".into())))?);
        let _ = decide(&app, "demo", &item.job.id, true).unwrap();
        let _ = record(&app, "demo", bad("early"))?;
        let (before, after, status) = compare().unwrap();
        assert_eq!(status, "reverted");
        assert!(before.lyrics.is_empty());
        assert_eq!(after.unwrap().lyrics, changed(&item).lyrics);
        assert!(app.get("demo")?.lyrics.is_empty());
        let c = app.conn.lock().unwrap();
        assert!(report_versions(&c, "demo", &item.job.id, "stale").is_err());
        assert!(report_versions(&c, "other", &item.job.id, &version).is_err());
        Ok(())
    }

    #[tokio::test]
    async fn reported_instrumental_can_gain_lyrics_and_be_reverted() -> Result<()> {
        let (_tmp, app) = fixture()?;
        app.change("demo", |d| {
            d.song.instrumental = true;
            Ok(())
        })?;
        let _ = record(&app, "demo", bad("missing_lyrics"))?;
        let (item, d) = claim(&app)?.unwrap();
        let proposal = serde_json::from_value(json!({
            "summary": "Recovered words", "lyrics": changed(&item).lyrics
        }))?;
        let result = validate_output(&app.dir, &d, &app.dir, proposal).await;
        assert!(complete(&app, &item, result)?);
        let active = app.get("demo")?.song;
        assert!(active.has_lyrics && !active.instrumental);
        let _ = decide(&app, "demo", &item.job.id, true).unwrap();
        let old = app.get("demo")?.song;
        assert!(old.instrumental && !old.has_lyrics);
        Ok(())
    }

    #[test]
    fn repair_hydration_selects_only_possible_inputs() {
        let mut d = Details::fresh();
        d.audio = Audio {
            lead: Some("repair-lead.flac".into()),
            backing: Some("backing.flac".into()),
            instrumental: Some("instrumental.flac".into()),
            original: "original.flac".into(),
        };
        let vocals = ["repair-lead.flac", "backing.flac"];
        assert!(repair_inputs(&d, &["wrong_part".into()]).eq(["repair-lead.flac"]));
        assert!(repair_inputs(&d, &["wrong_words".into()]).eq(vocals));
        d.lyrics_edited = true;
        assert_eq!(repair_inputs(&d, &["wrong_words".into()]).count(), 0);
        assert!(repair_inputs(&d, &["wrong_part".into(), "drift".into()]).eq(vocals));
        for reason in ["lead_bleed", "artifacts", "backing", "other"] {
            assert!(repair_inputs(&d, &[reason.into()]).eq([
                "repair-lead.flac",
                "backing.flac",
                "instrumental.flac",
                "original.flac"
            ]));
        }
    }

    #[test]
    fn repair_sheet_requires_matching_recording_and_trusted_credit() -> Result<()> {
        let (_tmp, app) = fixture()?;
        let mut song = app.get("demo")?.song;
        song.external_id = Some("video_id_01".into());
        let folder = app.dir.join("demo");
        let path = folder.join("catalog-timing.json");
        let mut sheet = json!({
            "recording":{"id":song.id,"externalId":song.external_id,
                "artist":song.artist,"title":song.title,"duration":song.duration},
            "sheet":{"lyrics":[{"start":0.0,"end":0.4,"text":"Word"}],
                     "credit":"Music catalog · Source"}
        });
        let mut body = json!({});
        fs::write(&path, serde_json::to_vec(&sheet)?)?;
        assert!(cached_timings(&folder, &song, &mut body));
        assert!(body.get("catalogSheet").is_none());
        song.external_id = Some("video_id_02".into());
        assert!(!cached_timings(&folder, &song, &mut body));
        song.external_id = Some("video_id_01".into());
        sheet["sheet"]["credit"] = "Unverified".into();
        fs::write(&path, serde_json::to_vec(&sheet)?)?;
        assert!(!cached_timings(&folder, &song, &mut body));
        fs::write(&path, b"[]")?;
        assert!(!cached_timings(&folder, &song, &mut body));
        Ok(())
    }

    #[test]
    fn catalog_access_requires_authorization_and_an_unprotected_lyric_issue() -> Result<()> {
        let (_tmp, app) = fixture()?;
        let mut d = app.change("demo", |d| {
            d.song.external_id = Some("video_id_01".into());
            Ok(())
        })?;
        let reasons = ["missing_lyrics".to_string()];
        let config = |d: &Details| repair_context(&app, d, &reasons);
        assert!(!config(&d)?.0);
        app.conn
            .lock()
            .unwrap()
            .execute("INSERT INTO acquisition VALUES(?)", ["demo"])?;
        assert!(config(&d)?.0);
        assert!(!repair_context(&app, &d, &["lead_bleed".into()])?.0);
        d.song.instrumental = true;
        assert!(!repair_context(&app, &d, &["other".into()])?.0);
        assert!(config(&d)?.0);
        d.song.instrumental = false;
        d.lyrics = changed(&Repair::queued(&d, vec![], String::new(), None)).lyrics;
        assert!(!config(&d)?.0);
        d.lyrics_draft = true;
        for issue in ["wrong_words", "early", "late", "drift", "other"] {
            assert!(repair_context(&app, &d, &[issue.into()])?.0);
        }
        d.lyrics_edited = true;
        assert!(!config(&d)?.0);
        d.lyrics_edited = false;
        let reference: LyricContext = serde_json::from_value(
            json!({"context":"Reference","credit":"Plain lyrics · LRCLIB #42"}),
        )?;
        reference.save(&app.dir.join("demo"), &d.song)?;
        // A cached plain reference does not prevent finding verified synced lyrics.
        assert!(matches!(config(&d)?, (true, Some(_))));
        app.conn
            .lock()
            .unwrap()
            .execute("DELETE FROM acquisition", [])?;
        assert!(matches!(config(&d)?, (false, None)));
        Ok(())
    }
    #[test]
    fn operator_check_does_not_vote_or_reset_other_work() -> Result<()> {
        let (tmp, app) = fixture()?;
        assert!(enqueue_lead(&tmp.0.join("unused"), "demo", 0.).is_err());
        assert!(!tmp.0.join("unused").exists());
        assert!(enqueue_lead(&tmp.0, "demo", 0.).is_err()); // no stems
        for name in ["lead", "backing", "instrumental"] {
            fs::write(app.dir.join(format!("demo/{name}.flac")), b"test")?;
        }
        let mut other = app.change("demo", |d| {
            d.audio.lead = Some("/media/demo/lead.flac".into());
            d.audio.backing = Some("/media/demo/backing.flac".into());
            d.audio.instrumental = Some("/media/demo/instrumental.flac".into());
            Ok(())
        })?;
        other.song.id = "other".into();
        save(&app.conn.lock().unwrap(), &mut other)?;
        let _ = record(&app, "other", bad("early"))?;
        let (active, _) = claim(&app)?.unwrap();
        for at in [-1., 0.5, 1., f64::NAN, f64::INFINITY] {
            assert!(enqueue_lead(&tmp.0, "demo", at).is_err());
        }
        assert!(enqueue_lead(&tmp.0, "unknown", 0.).is_err());
        let reply = enqueue_lead(&tmp.0, "demo", 0.125)?;
        assert!(enqueue_lead(&tmp.0, "demo", 0.).is_err()); // queued
        let (item, _) = claim(&app)?.unwrap();
        assert_eq!(item.job.id, reply["jobId"]);
        assert_eq!(item.job.reasons, ["lead_bleed"]);
        assert!(enqueue_lead(&tmp.0, "demo", 0.).is_err()); // in progress
        complete(&app, &item, Ok((changed(&item), "Candidate".into())))?;
        let c = app.conn.lock().unwrap();
        let data = report(&c, "demo")?.0;
        assert_eq!(data["good"], 0);
        assert_eq!(data["bad"], 0);
        assert_eq!(data["job"]["position"], 0.125);
        assert_eq!(data["job"]["status"], "applied");
        let unchanged = latest(&c, "other")?.unwrap();
        assert_eq!(unchanged.job.id, active.job.id);
        assert_eq!(unchanged.job.status, "processing");
        Ok(())
    }

    fn legacy_review(app: &App, reason: &str) -> Result<Repair> {
        let _ = record(app, "demo", bad(reason))?;
        let (mut item, _) = claim(app)?.unwrap();
        item.job.set("review", "Ready to compare");
        item.proposal = Some(changed(&item));
        item.job.preview_lyrics = true;
        item.store(&app.conn.lock().unwrap())?;
        Ok(item)
    }

    #[tokio::test]
    async fn startup_commits_only_the_latest_unchanged_review_once() -> Result<()> {
        let (tmp, app) = fixture()?;
        let old = legacy_review(&app, "early")?;
        let mut current = legacy_review(&app, "late")?;
        current.proposal.as_mut().unwrap().lyrics[0].text = "Latest".into();
        current.store(&app.conn.lock().unwrap())?;
        drop(app);
        let app = Library::open(&tmp.0)?;
        migrate_reviews(&app).await?;
        assert_eq!(app.get("demo")?.lyrics[0].text, "Latest");
        assert!(decide(&app, "demo", &old.job.id, false).is_err());
        let status = decide(&app, "demo", &current.job.id, true).unwrap().0;
        assert_eq!(status["bad"], 2);
        migrate_reviews(&app).await?;
        assert!(app.get("demo")?.lyrics.is_empty());
        let mut operator = legacy_review(&app, "wrong_words")?;
        operator.job.summary =
            "Matched timed catalog lyrics to this recording. Compare drafts.".into();
        operator.store(&app.conn.lock().unwrap())?;
        migrate_reviews(&app).await?;
        assert_eq!(
            latest(&app.conn.lock().unwrap(), "demo")?
                .unwrap()
                .job
                .status,
            "review"
        );
        assert!(app.get("demo")?.lyrics.is_empty());
        let _ = legacy_review(&app, "early")?;
        let manual = app.change("demo", |d| {
            d.lyrics_edited = true;
            Ok(())
        })?;
        migrate_reviews(&app).await?;
        assert_eq!(app.get("demo")?, manual);
        Ok(())
    }

    #[tokio::test]
    async fn synced_and_edited_words_survive_legacy_and_new_generated_proposals() -> Result<()> {
        let (_tmp, app) = fixture()?;
        let folder = app.dir.join("demo");
        for edited in [false, true] {
            let original = app.change("demo", |d| {
                d.lyrics = vec![Line {
                    start: 0.1,
                    end: 0.45,
                    text: "Trusted".into(),
                    words: vec![Word {
                        start: 0.1,
                        end: 0.4,
                        text: "Trusted".into(),
                    }],
                }];
                d.lyrics_edited = edited;
                Ok(())
            })?;
            let item = legacy_review(&app, "wrong_words")?;
            migrate_reviews(&app).await?;
            assert_eq!(app.get("demo")?, original);
            assert!(decide(&app, "demo", &item.job.id, false).is_err());
            let mut corrupted = original.lyrics.clone();
            corrupted[0].words[0].text = "Unexpected".into();
            let proposal = |lines| {
                serde_json::from_value::<Proposal>(json!({"summary":"Checked", "lyrics":lines}))
            };
            let (protected, _) =
                validate_output(&folder, &original, &folder, proposal(corrupted)?).await?;
            assert!(protected == item.base);
            let mut retimed = original.lyrics.clone();
            retimed[0].start = 0.09;
            let (fixed, _) =
                validate_output(&folder, &original, &folder, proposal(retimed.clone())?).await?;
            assert_eq!(fixed.lyrics, retimed);
            assert!(!fixed.draft && fixed.edited == edited);
        }
        Ok(())
    }

    #[test]
    fn no_change_edits_superseded_work_and_atomic_failures() -> Result<()> {
        let (_tmp, app) = fixture()?;
        let start = || -> Result<Repair> {
            let _ = record(&app, "demo", bad("early"))?;
            Ok(claim(&app)?.unwrap().0)
        };
        let status = || -> Result<String> {
            Ok(latest(&app.conn.lock().unwrap(), "demo")?
                .unwrap()
                .job
                .status)
        };
        let item = start()?;
        complete(&app, &item, Ok((item.base.clone(), "No change".into())))?;
        assert_eq!(status()?, "unchanged");
        let item = start()?;
        let edited = app.change("demo", |d| {
            d.lyrics_edited = true;
            Ok(())
        })?;
        complete(&app, &item, Ok((changed(&item), "Candidate".into())))?;
        assert_eq!(status()?, "failed");
        assert_eq!(app.get("demo")?, edited);
        let original = app.change("demo", |d| {
            d.lyrics_edited = false;
            Ok(())
        })?;
        let old = start()?;
        Repair::queued(&original, vec!["early".into()], String::new(), None)
            .store(&app.conn.lock().unwrap())?;
        complete(&app, &old, Ok((changed(&old), "Candidate".into())))?;
        assert_eq!(app.get("demo")?, original);
        assert_eq!(status()?, "queued");
        let (item, _) = claim(&app)?.unwrap();
        app.conn.lock().unwrap().execute_batch(
            "CREATE TRIGGER reject_update BEFORE UPDATE ON repairs
            WHEN NEW.status='applied' BEGIN SELECT RAISE(ABORT,'test rollback'); END;",
        )?;
        assert!(complete(&app, &item, Ok((changed(&item), "Candidate".into()))).is_err());
        assert_eq!(status()?, "processing");
        assert_eq!(app.get("demo")?, original);
        finish(&app, &item, Ok((changed(&item), "Candidate".into())))?;
        assert_eq!(status()?, "failed");
        assert_eq!(app.get("demo")?, original);
        let item = start()?;
        let mut broken = changed(&item);
        broken.lyrics[0].end = 80.;
        complete(&app, &item, Ok((broken, "Bad duration".into())))?;
        assert_eq!(status()?, "failed");
        assert_eq!(app.get("demo")?, original);
        Ok(())
    }

    #[test]
    fn closing_preview_never_applies_or_changes_ratings() -> Result<()> {
        let (_tmp, app) = fixture()?;
        let item = legacy_review(&app, "early")?;
        assert!(keep_current(&app, "demo", "old").is_err());
        let reply = keep_current(&app, "demo", &item.job.id).unwrap().0;
        assert_eq!(reply["bad"], 1);
        assert_eq!(reply["job"]["status"], "unchanged");
        assert!(decide(&app, "demo", &item.job.id, false).is_err());
        assert!(Version::current(&app.get("demo")?) == item.base);
        Ok(())
    }

    #[test]
    fn full_repairs_go_before_promoted_imports_until_complete() -> Result<()> {
        let (_tmp, app) = fixture()?;
        let mut first = Details::fresh();
        let mut second = Details::fresh();
        for d in [&mut first, &mut second] {
            d.queue();
            save(&app.conn.lock().unwrap(), d)?;
        }
        app.prioritize(&second.song.id)?;
        let _ = record(&app, "demo", bad("late"))?;
        assert!(app.claim_processing()?.is_none());
        let (repair, _) = claim(&app)?.unwrap();
        assert!(app.claim_processing()?.is_none());
        // A second issue during a check triggers another pass on the same song.
        let _ = record(&app, "demo", bad("backing"))?;
        complete(&app, &repair, Ok((repair.base.clone(), "No change".into())))?;
        assert!(app.claim_processing()?.is_none());
        let (retry, _) = claim(&app)?.unwrap();
        assert_eq!(retry.job.id, repair.job.id);
        assert!(app.claim_processing()?.is_none());
        complete(&app, &retry, Err(anyhow::anyhow!("Synthetic failure")))?;
        assert_eq!(app.claim_processing()?.as_ref(), Some(&second.song.id));
        Ok(())
    }

    fn throttled(app: &App) -> anyhow::Error {
        let response = json!({"rateLimit":{"provider":"astra","retryAfter":120}});
        crate::retry::check_response(app, &response, false).unwrap_err()
    }

    #[test]
    fn catalog_cooldown_does_not_block_repairs_after_switching_to_hosted() -> Result<()> {
        let (_tmp, app) = fixture()?;
        let _ = record(&app, "demo", bad("late"))?;
        let (item, _) = claim(&app)?.unwrap();
        let retry = crate::retry::record(&app.conn.lock().unwrap(), "music", Some(300))?;
        finish(&app, &item, Err(retry.into()))?;
        let c = app.conn.lock().unwrap();
        let mut eligible = c.prepare(CURRENT_REPAIRS)?;
        let at = now() as i64;
        assert!(!eligible.exists((at, true, false))?);
        assert!(eligible.exists((at, false, false))?);
        assert!(eligible.exists((at, false, true))?);
        Ok(())
    }

    #[tokio::test]
    async fn cooldown_survives_restart_and_releases_imports_until_the_extended_deadline()
    -> Result<()> {
        let (tmp, app) = fixture()?;
        let first = record(&app, "demo", bad("late"))?.0;
        let (item, _) = claim(&app)?.unwrap();
        let _ = record(&app, "demo", bad("wrong_words"))?;
        finish(&app, &item, Err(throttled(&app)))?;
        assert!(claim(&app)?.is_none());
        let waiting = report(&app.conn.lock().unwrap(), "demo")?.0;
        assert_eq!(waiting["job"]["id"], first["job"]["id"]);
        assert_eq!(waiting["job"]["status"], "queued");
        assert!(waiting["job"]["completedAt"].is_null());
        let until = waiting["job"]["retry"]["retryAt"].as_u64().unwrap();
        assert!(until > now());
        drop(app);
        let app = Library::open(&tmp.0)?;
        assert!(claim(&app)?.is_none());

        let mut import = Details::fresh();
        import.queue();
        let extended = {
            let c = app.conn.lock().unwrap();
            save(&c, &mut import)?;
            // The job's persisted deadline alone still applies.
            c.execute("DELETE FROM provider_limits", [])?;
            assert!(!priority_pending(&c)? && !runnable(&c)?);
            crate::retry::record(&c, "astra", Some(3600))?
        };
        assert!(extended.retry_at > until);
        assert_eq!(app.claim_processing()?.as_ref(), Some(&import.song.id));
        app.timing.lock().unwrap().clear();
        let view = read(State(app.clone()), Path("demo".into()))
            .await
            .unwrap()
            .0;
        let rows = list(State(app.clone())).await.unwrap().0;
        for job in [&view["job"], &rows[0]] {
            assert_eq!(job["retry"], json!(extended));
            assert_eq!(job["progress"], 0);
            assert_eq!(job["reasons"], json!(["late", "wrong_words"]));
        }

        // Expire only this job. A later limit for the same provider still wins.
        {
            let c = app.conn.lock().unwrap();
            c.execute(
                "UPDATE repairs SET body=json_set(body,'$.job.retry.retryAt',0)",
                [],
            )?;
            assert!(!runnable(&c)?);
        }
        assert!(claim(&app)?.is_none());
        let mut later = Details::fresh();
        later.song.duration = 0.5;
        later.ready();
        save(&app.conn.lock().unwrap(), &mut later)?;
        let _ = record(&app, &later.song.id, bad("wrong_part"))?;
        {
            let c = app.conn.lock().unwrap();
            assert!(runnable(&c)? && !priority_pending(&c)?);
        }
        let (part, _) = claim(&app)?.unwrap();
        assert_eq!(part.song, later.song.id);
        finish(&app, &part, Ok((part.base.clone(), "No change".into())))?;
        let _ = record(&app, &later.song.id, bad("backing"))?;
        {
            let c = app.conn.lock().unwrap();
            c.execute(
                "UPDATE provider_limits SET retry_at=0 WHERE provider='astra'",
                [],
            )?;
            assert!(runnable(&c)? && priority_pending(&c)?);
            let due = report(&c, "demo")?.0;
            assert!(due["job"].get("retry").is_none());
            assert_eq!(due["job"]["stage"], QUEUED_STAGE);
        }
        assert!(app.claim_processing()?.is_none());
        let (resumed, _) = claim(&app)?.unwrap();
        assert_eq!(resumed.job.id, item.job.id);
        assert_eq!(resumed.job.created_at, item.job.created_at);
        assert_eq!(resumed.job.reasons, ["late", "wrong_words"]);
        assert!(resumed.job.retry.is_none());
        finish(
            &app,
            &resumed,
            Ok((resumed.base.clone(), "No change".into())),
        )?;
        let done = report(&app.conn.lock().unwrap(), "demo")?.0;
        assert_eq!(done["job"]["status"], "unchanged");
        assert!(done["job"].get("retry").is_none());
        assert_eq!(claim(&app)?.unwrap().0.song, later.song.id);
        Ok(())
    }

    #[test]
    fn rate_limit_cannot_requeue_a_repair_over_a_manual_edit() -> Result<()> {
        let (_tmp, app) = fixture()?;
        let _ = record(&app, "demo", bad("wrong_words"))?;
        let (item, _) = claim(&app)?.unwrap();
        let edited = app.change("demo", |d| {
            d.lyrics_edited = true;
            Ok(())
        })?;
        finish(&app, &item, Err(throttled(&app)))?;
        let job = latest(&app.conn.lock().unwrap(), "demo")?.unwrap().job;
        assert_eq!(job.status, "failed");
        assert!(job.retry.is_none());
        assert!(claim(&app)?.is_none());
        assert_eq!(app.get("demo")?, edited);
        Ok(())
    }

    #[test]
    fn superseded_and_review_jobs_never_hold_the_import_queue() -> Result<()> {
        let (_tmp, app) = fixture()?;
        let d = app.get("demo")?;
        let c = app.conn.lock().unwrap();
        let mut stale = Repair::queued(&d, vec!["early".into()], String::new(), None);
        stale.store(&c)?;
        assert!(priority_pending(&c)?);
        let mut review = Repair::queued(&d, vec!["backing".into()], String::new(), None);
        review.job.set("review", "Review");
        review.store(&c)?;
        assert!(!priority_pending(&c)?);
        stale.job.set("processing", "Old version");
        stale.store(&c)?;
        assert!(!priority_pending(&c)?);
        Ok(())
    }

    #[test]
    fn singer_reports_keep_each_mark_and_run_during_preparation() -> Result<()> {
        let (tmp, app) = fixture()?;
        let vote = |position| Vote {
            position,
            ..bad("wrong_part")
        };
        for at in [None, Some(-0.1), Some(0.51), Some(f64::NAN)] {
            assert!(record(&app, "demo", vote(at)).is_err());
        }
        let first = record(&app, "demo", vote(Some(0.)))?.0;
        assert_eq!(first["bad"], 1);
        assert_eq!(first["job"]["position"], 0.);
        let mut processing = Details::fresh();
        processing.queue();
        save(&app.conn.lock().unwrap(), &mut processing)?;
        assert_eq!(app.claim_processing()?.as_ref(), Some(&processing.song.id));
        let (item, d) = claim(&app)?.unwrap();
        assert_eq!(item.part_positions, [0.]);
        assert!(!repair_context(&app, &d, &item.job.reasons)?.0);
        let _ = record(&app, "demo", vote(Some(0.41)))?;
        let _ = record(&app, "demo", vote(Some(0.41)))?;
        complete(&app, &item, Ok((item.base.clone(), "No change".into())))?;
        let (next, _) = claim(&app)?.unwrap();
        assert_eq!(next.part_positions, [0., 0.41]);
        drop(app);
        let app = Library::open(&tmp.0)?;
        assert_eq!(app.claim_processing()?.as_ref(), Some(&processing.song.id));
        let (resumed, _) = claim(&app)?.unwrap();
        assert_eq!(resumed.part_positions, next.part_positions);
        complete(
            &app,
            &resumed,
            Ok((resumed.base.clone(), "No change".into())),
        )?;
        let _ = record(&app, "demo", bad("lead_bleed"))?;
        let _ = record(&app, "demo", vote(Some(0.45)))?;
        assert!(claim(&app)?.is_none());
        let pending = latest(&app.conn.lock().unwrap(), "demo")?.unwrap();
        assert_eq!(pending.position, Some(0.1));
        assert_eq!(pending.part_positions, [0.45]);
        Ok(())
    }

    #[test]
    fn singer_only_repair_applies_and_restores_without_touching_music_or_lyrics() -> Result<()> {
        let (_tmp, app) = fixture()?;
        let timeline = |at: f64| -> Result<Singers> {
            Ok(serde_json::from_value(json!({"count":2,"segments":[
                {"start":0,"end":at,"singer":1},{"start":at,"end":0.5,"singer":2}
            ]}))?)
        };
        let initial = app.change("demo", |d| {
            d.part_fix = Some(PartFix {
                version: uid(),
                singers: timeline(0.2)?,
            });
            Ok(())
        })?;
        let _ = record(&app, "demo", bad("wrong_part"))?;
        let (item, d) = claim(&app)?.unwrap();
        let mut next = item.base.clone();
        next.part_fix = Some(PartFix::checked(
            d.singers.as_ref().unwrap(),
            timeline(0.1)?,
            d.song.duration,
            &item.part_positions,
        )?);
        complete(&app, &item, Ok((next.clone(), "Moved the handoff.".into())))?;
        let job = &report(&app.conn.lock().unwrap(), "demo")?.0["job"];
        assert_eq!(job["status"], "applied");
        assert_eq!(job["previewParts"], true);
        assert_eq!(job["previewAudio"], false);
        assert_eq!(job["previewLyrics"], false);
        assert!(Version::current(&app.get("demo")?) == next);
        let restored = decide(&app, "demo", &item.job.id, true).unwrap().0;
        assert_eq!(restored["job"]["status"], "reverted");
        assert_eq!(app.get("demo")?, initial);
        Ok(())
    }

    #[test]
    fn votes_coalesce_and_jobs_resume() -> Result<()> {
        let (tmp, app) = fixture()?;
        assert!(record(&app, "demo", bad("unknown")).is_err());
        let mut vote = bad("early");
        vote.reasons.clear();
        assert!(record(&app, "demo", vote).is_err());
        let mut good = bad("early");
        good.rating = "good".into();
        good.reasons.clear();
        assert!(record(&app, "demo", good)?.0["job"].is_null());
        let first = record(&app, "demo", bad("early"))?.0;
        let _ = record(&app, "demo", bad("early"))?;
        let (item, _) = claim(&app)?.unwrap();
        assert!(claim(&app)?.is_none());
        let latest = record(&app, "demo", bad("drift"))?.0;
        assert_eq!(latest["good"], 1);
        assert_eq!(latest["bad"], 3);
        assert_eq!(latest["job"]["id"], first["job"]["id"]);
        assert!(!latest.to_string().contains("Private note"));
        complete(&app, &item, Ok((item.base.clone(), "No change".into())))?;
        assert_eq!(claim(&app)?.unwrap().0.job.reasons.len(), 2);
        drop(app);
        let app = Library::open(&tmp.0)?;
        let (resumed, _) = claim(&app)?.unwrap();
        assert_eq!(resumed.job.id, item.job.id);
        complete(&app, &resumed, Err(anyhow::anyhow!("/tmp/private")))?;
        let status = report(&app.conn.lock().unwrap(), "demo")?.0;
        assert_eq!(status["job"]["status"], "failed");
        assert_eq!(status["bad"], 3);
        assert!(!status.to_string().contains("/tmp"));
        app.delete("demo")?;
        assert!(claim(&app)?.is_none());
        assert_eq!(
            app.conn
                .lock()
                .unwrap()
                .query_row("SELECT count(*) FROM votes", [], |r| r.get::<_, i64>(0))?,
            0
        );
        Ok(())
    }

    #[tokio::test]
    async fn credits_follow_changed_lyrics_without_relabeling_source() -> Result<()> {
        let (_tmp, app) = fixture()?;
        let original = app.change("demo", |d| {
            d.credit = Some("Music catalog · timed lyrics".into());
            Ok(())
        })?;
        let _ = record(&app, "demo", bad("missing_lyrics"))?;
        let (item, d) = claim(&app)?.unwrap();
        let folder = app.dir.join("demo");
        let label = "Lyrics repair · Whisper large-v3 turbo · GPT-6.3 Astra";
        let proposal = |credit: &str, lyrics: Option<Vec<Line>>| {
            serde_json::from_value::<Proposal>(
                json!({"summary":"Review complete","repairCredit":credit,"lyrics":lyrics}),
            )
        };
        let (unchanged, _) = validate_output(&folder, &d, &folder, proposal(label, None)?).await?;
        assert!(unchanged.repair_credit.is_none());
        let (unsafe_label, _) = validate_output(
            &folder,
            &d,
            &folder,
            proposal("Lyrics repair · /private/path", Some(changed(&item).lyrics))?,
        )
        .await?;
        assert!(unsafe_label.repair_credit.is_none());
        let result = validate_output(
            &folder,
            &d,
            &folder,
            proposal(label, Some(changed(&item).lyrics))?,
        )
        .await?;
        complete(&app, &item, Ok(result))?;
        assert!(
            preview(State(app.clone()), Path("demo".into()))
                .await
                .is_err()
        );
        let applied = app.get("demo")?;
        assert_eq!(applied.credit, original.credit);
        assert_eq!(applied.repair_credit.as_deref(), Some(label));
        let _ = decide(&app, "demo", &item.job.id, true).unwrap();
        assert_eq!(app.get("demo")?, original);
        Ok(())
    }

    #[tokio::test]
    async fn auto_apply_revert_and_conflicts() -> Result<()> {
        let (_tmp, app) = fixture()?;
        let _ = record(&app, "demo", bad("missing_lyrics"))?;
        let (item, _) = claim(&app)?.unwrap();
        complete(&app, &item, Ok((changed(&item), "Proposed lyrics".into())))?;
        assert_eq!(app.get("demo")?.lyrics, changed(&item).lyrics);
        assert!(decide(&app, "demo", &item.job.id, false).is_err());
        let jobs = list(State(app.clone())).await.unwrap().0;
        assert_eq!(jobs[0]["status"], "applied");
        assert_eq!(jobs[0]["previewLyrics"], true);
        assert_eq!(jobs[0]["previewAudio"], false);
        app.change("demo", |d| {
            d.song.liked = true;
            d.song.plays = 11;
            Ok(())
        })?;
        let _ = decide(&app, "demo", &item.job.id, true).unwrap();
        let d = app.get("demo")?;
        assert!(d.lyrics.is_empty() && d.song.liked && d.song.plays == 11);
        assert!(decide(&app, "demo", &item.job.id, true).is_err());
        let jobs = list(State(app.clone())).await.unwrap().0;
        assert_eq!(jobs[0]["status"], "reverted");
        assert_eq!(jobs[0]["previewLyrics"], true);
        let _ = record(&app, "demo", bad("early"))?;
        let (item, _) = claim(&app)?.unwrap();
        complete(&app, &item, Ok((changed(&item), "Preview".into())))?;
        app.change("demo", |d| {
            d.lyrics = changed(&item).lyrics;
            d.lyrics[0].text = "Manual".into();
            Ok(())
        })?;
        assert_eq!(
            decide(&app, "demo", &item.job.id, true).unwrap_err().0,
            StatusCode::CONFLICT
        );
        assert_eq!(app.get("demo")?.lyrics[0].text, "Manual");
        Ok(())
    }

    #[tokio::test]
    async fn validated_media_is_streamable_only_when_visible() -> Result<()> {
        let (_tmp, app) = fixture()?;
        let _ = record(&app, "demo", bad("artifacts"))?;
        let (item, d) = claim(&app)?.unwrap();
        let dir = app.dir.join("demo");
        let out = dir.join("scratch");
        fs::create_dir(&out)?;
        let proposal = |lead: &str| Proposal {
            summary: "Mix".into(),
            lyric_context: None,
            catalog_verified: false,
            repair_credit: None,
            lyrics: None,
            singers: None,
            audio: Some(Files {
                lead: lead.into(),
                backing: "backing.flac".into(),
                instrumental: "instrumental.flac".into(),
            }),
        };
        assert!(
            validate_output(&dir, &d, &out, proposal("../lead.flac"))
                .await
                .is_err()
        );
        fs::write(out.join("pcm.raw"), vec![0; 88200])?;
        assert!(
            Command::new("ffmpeg")
                .current_dir(&out)
                .args([
                    "-v",
                    "error",
                    "-f",
                    "s16le",
                    "-ar",
                    "44100",
                    "-ac",
                    "2",
                    "-i",
                    "pcm.raw",
                    "lead.flac"
                ])
                .status()
                .await?
                .success()
        );
        for f in ["backing.flac", "instrumental.flac"] {
            fs::copy(out.join("lead.flac"), out.join(f))?;
        }
        let result = validate_output(&dir, &d, &out, proposal("lead.flac")).await?;
        let link = result.0.audio.lead.clone().unwrap();
        let version = result.0.clone();
        let stream = || {
            crate::media(
                State(app.clone()),
                Path((
                    "demo".to_owned(),
                    link.rsplit('/').next().unwrap().to_string(),
                )),
                axum::extract::Request::builder()
                    .header("Range", "bytes=0-9")
                    .body(axum::body::Body::empty())
                    .unwrap(),
            )
        };
        assert!(stream().await.is_err());
        complete(&app, &item, Ok(result))?;
        assert_eq!(
            stream().await.unwrap().status(),
            StatusCode::PARTIAL_CONTENT
        );
        let jobs = list(State(app.clone())).await.unwrap().0;
        assert_eq!(jobs[0]["previewAudio"], true);
        assert_eq!(jobs[0]["previewLyrics"], false);
        assert_eq!(app.get("demo")?.audio.lead.as_ref(), Some(&link));
        let _ = decide(&app, "demo", &item.job.id, true).unwrap();
        assert!(stream().await.is_err());
        // A persisted legacy mix is decoded again. A corrupt file must not
        // replace a good recording even if all three names still exist.
        let mut legacy = legacy_review(&app, "artifacts")?;
        legacy.job.preview_lyrics = false;
        legacy.job.preview_audio = true;
        legacy.proposal = Some(version);
        legacy.store(&app.conn.lock().unwrap())?;
        migrate_reviews(&app).await?;
        assert_eq!(app.get("demo")?.audio.lead.as_ref(), Some(&link));
        let _ = decide(&app, "demo", &legacy.job.id, true).unwrap();
        legacy.job.id = uid();
        legacy.store(&app.conn.lock().unwrap())?;
        fs::write(dir.join(link.rsplit('/').next().unwrap()), b"bad")?;
        migrate_reviews(&app).await?;
        assert_eq!(app.get("demo")?.audio, d.audio);
        assert_eq!(fs::read(dir.join("original.flac"))?, b"original");
        Ok(())
    }
}
