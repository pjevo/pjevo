//! MusicBrainz is optional. Keep the provider's source metadata intact for
//! playback, lyrics and recovery, and layer matches over it only on read.
mod client;
use crate::{ApiError, Incoming, accounts, clean, library::*};
use anyhow::{Context, Result, ensure};
use axum::{
    Json, Router,
    extract::{Path, State},
    http::StatusCode,
    routing::post,
};
pub use client::{Client, enabled};
use rusqlite::{Connection, OptionalExtension, params};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::collections::HashMap;
use tokio::time::{Duration, sleep};

#[derive(Default, Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(default, rename_all = "camelCase")]
pub struct Credit {
    pub name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    r#type: Option<String>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    aliases: Vec<String>,
}

#[derive(Default, Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(default, rename_all = "camelCase")]
pub struct Metadata {
    #[serde(skip_serializing_if = "Option::is_none")]
    recording_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    title: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    disambiguation: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    artist: Option<String>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    artists: Vec<Credit>,
    #[serde(skip_serializing_if = "Option::is_none")]
    album: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub album_artist: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    release_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    release_group_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub year: Option<u16>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub disc: Option<u16>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub track: Option<u16>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    tracks: Vec<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    duration: Option<f64>,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    manual: bool,
}

pub fn schema(c: &Connection) -> Result<()> {
    c.execute_batch(
        "CREATE TABLE IF NOT EXISTS music_matches(
            song TEXT PRIMARY KEY REFERENCES songs(id) ON DELETE CASCADE,
            revision TEXT NOT NULL, status TEXT NOT NULL, metadata TEXT NOT NULL,
            retry_at INTEGER);
         CREATE TABLE IF NOT EXISTS music_tracklists(
            release TEXT PRIMARY KEY, tracks TEXT NOT NULL);
         CREATE INDEX IF NOT EXISTS music_release ON music_matches(json_extract(metadata,'$.releaseId'));
         CREATE TRIGGER IF NOT EXISTS drop_unused_tracks AFTER DELETE ON music_matches
            WHEN json_extract(OLD.metadata,'$.releaseId') IS NOT NULL
            BEGIN
                DELETE FROM music_tracklists WHERE release=json_extract(OLD.metadata,'$.releaseId')
                    AND NOT EXISTS(SELECT 1 FROM music_matches WHERE json_extract(metadata,'$.releaseId')=release);
            END;
         CREATE TRIGGER IF NOT EXISTS reset_music_on_replacement AFTER UPDATE OF body ON songs
            WHEN EXISTS(SELECT 1 FROM music_matches WHERE song=NEW.id) AND (
                NEW.video IS NOT OLD.video OR
                json_extract(OLD.body,'$.title') IS NOT json_extract(NEW.body,'$.title') OR
                json_extract(OLD.body,'$.artist') IS NOT json_extract(NEW.body,'$.artist') OR
                coalesce(json_extract(OLD.body,'$.album'),'') <> coalesce(json_extract(NEW.body,'$.album'),'') OR
                json_extract(OLD.body,'$.duration') IS NOT json_extract(NEW.body,'$.duration'))
            BEGIN DELETE FROM music_matches WHERE song=NEW.id; END;",
    )?;
    Ok(())
}

// The list endpoint refreshes frequently. Read matches and track lists in
// batches, attaching a shared release's track list only to its first song.
pub fn project_list(c: &Connection, rows: &mut [crate::eta::Row]) -> Result<()> {
    let mut songs: HashMap<_, _> = rows
        .iter_mut()
        .map(|r| (r.song.id.clone(), &mut r.song))
        .collect();
    let mut matches = c.prepare("SELECT song,revision,status,metadata FROM music_matches")?;
    let mut matches = matches.query([])?;
    while let Some(row) = matches.next()? {
        if let Some(song) = songs.get_mut(&row.get::<_, String>(0)?) {
            apply(song, row.get(1)?, row.get(2)?, row.get(3)?)?;
        }
    }
    let mut releases = HashMap::new();
    for row in rows {
        if let Some(m) = &mut row.song.music
            && let Some(id) = &m.release_id
        {
            releases.entry(id.clone()).or_insert(&mut m.tracks);
        }
    }
    if !releases.is_empty() {
        let mut tracks = c.prepare("SELECT release,tracks FROM music_tracklists")?;
        let mut tracks = tracks.query([])?;
        while let Some(row) = tracks.next()? {
            if let Some(target) = releases.remove(&row.get::<_, String>(0)?) {
                *target = serde_json::from_str(row.get_ref(1)?.as_str()?)?;
            }
        }
    }
    Ok(())
}

pub fn project(c: &Connection, song: &mut Song) -> Result<()> {
    let mut q =
        c.prepare_cached("SELECT revision,status,metadata FROM music_matches WHERE song=?")?;
    let mut rows = q.query([&song.id])?;
    if let Some(row) = rows.next()? {
        apply(song, row.get(0)?, row.get(1)?, row.get(2)?)?;
        if let Some(m) = &mut song.music
            && let Some(release) = &m.release_id
        {
            let tracks: Option<String> = c
                .prepare_cached("SELECT tracks FROM music_tracklists WHERE release=?")?
                .query_row([release], |r| r.get(0))
                .optional()?;
            if let Some(tracks) = tracks {
                m.tracks = serde_json::from_str(&tracks)?;
            }
        }
    }
    Ok(())
}

fn apply(song: &mut Song, revision: String, status: String, data: String) -> Result<()> {
    song.music_revision = Some(revision);
    song.music_status = Some(status);
    if let Some(m) = serde_json::from_str::<Option<Metadata>>(&data)? {
        // Never overwrite the measured duration or change a playback ID.
        if m.manual
            && let Some(title) = &m.title
        {
            song.title = title.clone();
        }
        if let Some(artist) = &m.artist
            && (m.manual || song.artist.is_empty() || song.artist == "Unknown artist")
        {
            song.artist = artist.clone();
        }
        if let Some(album) = &m.album {
            song.album = album.clone();
        }
        if m.manual || !m.artists.is_empty() {
            song.artists = m.artists.iter().map(|a| a.name.clone()).collect();
        }
        song.music = Some(m);
    }
    Ok(())
}

fn read(c: &Connection, id: &str) -> Result<Song> {
    let mut song = find(c, id)?.context("Song not found")?.song;
    project(c, &mut song)?;
    Ok(song)
}

// A miss, a partial response and a transient outage are different outcomes.
// An incomplete recording can still use tags and credits supplied by the file.
fn merge(song: &Song, mut m: Metadata) -> Metadata {
    if m.album.as_deref().is_none_or(|a| a.trim().is_empty()) {
        m.album = Some(song.album.clone());
    }
    if m.album
        .as_deref()
        .is_some_and(|a| a.to_lowercase() == song.album.to_lowercase())
        && let Some(tags) = &song.music
    {
        m.album_artist = m.album_artist.or_else(|| tags.album_artist.clone());
        m.disc = m.disc.or(tags.disc);
        m.track = m.track.or(tags.track);
        m.year = m.year.or(tags.year);
    }
    for name in &song.artists {
        if m.artists.len() >= 16 {
            break;
        }
        let known = m.artists.iter().any(|a| {
            std::iter::once(&a.name)
                .chain(a.aliases.iter())
                .any(|alias| alias.to_lowercase() == name.to_lowercase())
        });
        if !known {
            m.artists.push(Credit {
                name: name.clone(),
                ..Default::default()
            });
        }
    }
    m
}

fn write(
    app: &App,
    original: &Song,
    status: &str,
    mut m: Option<Metadata>,
    retry: Option<i64>,
) -> crate::Result<()> {
    let mut c = app.conn.lock().unwrap();
    let tx = c.transaction()?;
    let current = read(&tx, &original.id)?;
    if current.status != "ready"
        || current.music_revision != original.music_revision
        || current.title != original.title
        || current.artist != original.artist
        || current.album != original.album
        || current.duration != original.duration
        || current.external_id != original.external_id
    {
        return Err(ApiError(
            StatusCode::CONFLICT,
            "Song details changed. Reopen the song and try again.".into(),
        ));
    }
    // Remove the previous assignment and any orphaned tracks in this transaction.
    tx.execute("DELETE FROM music_matches WHERE song=?", [&original.id])?;
    if let Some(data) = &mut m
        && let Some(id) = &data.release_id
        && !data.tracks.is_empty()
    {
        tx.execute("INSERT INTO music_tracklists VALUES(?,?) ON CONFLICT(release) DO UPDATE SET tracks=excluded.tracks",
            params![id,serde_json::to_string(&data.tracks)?])?;
        data.tracks.clear();
    }
    if status != "reset" {
        tx.execute(
            "INSERT INTO music_matches(song,revision,status,metadata,retry_at) VALUES(?,?,?,?,?)",
            params![
                original.id,
                uid(),
                status,
                serde_json::to_string(&m)?,
                retry
            ],
        )?;
    }
    tx.commit()?;
    Ok(())
}

fn next(c: &Connection) -> Result<Option<Song>> {
    let id: Option<String> = c
        .prepare_cached(
            "SELECT s.id FROM songs s LEFT JOIN music_matches m ON s.id=m.song
         WHERE CASE WHEN m.song IS NULL OR m.retry_at <= ? THEN
             json_extract(s.body,'$.status')='ready'
             AND coalesce(json_extract(s.body,'$.title'),'') NOT IN ('','Untitled')
             AND coalesce(json_extract(s.body,'$.artist'),'') NOT IN ('','Unknown artist')
             AND json_extract(s.body,'$.duration')>0
         ELSE 0 END
         ORDER BY s.rowid DESC LIMIT 1",
        )?
        .query_row([now() as i64], |r| r.get(0))
        .optional()?;
    id.map(|id| read(c, &id)).transpose()
}

fn query(song: &Song) -> Value {
    json!({"title":song.title,"artist":song.artist,"album":song.album,"duration":song.duration})
}

pub async fn worker(app: App) {
    if !enabled() {
        return;
    }
    loop {
        sleep(app.music.cooldown().await).await;
        let next = next(&app.conn.lock().unwrap());
        let Ok(Some(song)) = next else {
            sleep(Duration::from_secs(10)).await;
            continue;
        };
        let response = app.music.lookup(query(&song)).await;
        let result = match response {
            Ok(reply) => match reply.matched {
                Some(m) => write(&app, &song, "matched", Some(merge(&song, m)), None),
                None => write(&app, &song, "unmatched", None, None),
            },
            Err(_) => write(&app, &song, "retry", None, Some(now() as i64 + 300_000)),
        };
        // Also bound the loop for local cache hits, transport errors or a DB conflict.
        sleep(Duration::from_millis(if result.is_err() {
            3000
        } else {
            500
        }))
        .await;
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Edit {
    action: String,
    revision: Option<String>,
    title: Option<String>,
    artist: Option<String>,
    album: Option<String>,
    artists: Option<Vec<String>>,
    album_artist: Option<String>,
    year: Option<u16>,
    disc: Option<u16>,
    track: Option<u16>,
    recording_id: Option<uuid::Uuid>,
    release_id: Option<uuid::Uuid>,
}

fn manual(song: &Song, input: Edit) -> Result<Metadata> {
    let mut data = song.music.clone().unwrap_or_default();
    let title = clean(input.title).context("Enter a song title.")?;
    let artist = clean(input.artist);
    let album = clean(input.album).unwrap_or_default();
    let names = input.artists.unwrap_or_default();
    ensure!(names.len() <= 16, "Use up to 16 artists.");
    let mut names: Vec<_> = names.into_iter().filter_map(|s| clean(Some(s))).collect();
    let artist = artist.unwrap_or_else(|| {
        if names.is_empty() {
            "Unknown artist".into()
        } else {
            names.join(", ")
        }
    });
    if names.is_empty() && artist != "Unknown artist" {
        names.push(artist.clone());
    }
    let old = if song.artists.is_empty() {
        vec![song.artist.clone()]
    } else {
        song.artists.clone()
    };
    if artist != song.artist && names == old && artist != "Unknown artist" {
        names = vec![artist.clone()];
    }
    let changed = title != song.title || artist != song.artist || names != old;
    if changed {
        data.recording_id = None;
        data.duration = None;
        data.disambiguation = None;
    }
    if changed
        || album != song.album
        || input.track != data.track
        || input.disc != data.disc
        || clean(input.album_artist.clone()) != data.album_artist
        || input.year != data.year
    {
        data.release_id = None;
        data.release_group_id = None;
        data.tracks.clear();
    }
    data.artists = names
        .into_iter()
        .map(|name| {
            data.artists
                .iter()
                .find(|a| a.name == name)
                .cloned()
                .unwrap_or(Credit {
                    name,
                    ..Default::default()
                })
        })
        .collect();
    data.title = Some(title);
    data.artist = Some(artist);
    data.album_artist = if album.is_empty() {
        None
    } else {
        clean(input.album_artist)
    };
    data.year = input.year.filter(|n| (1..=9999).contains(n));
    data.disc = input.disc.filter(|n| *n > 0 && !album.is_empty());
    data.track = input.track.filter(|n| *n > 0 && !album.is_empty());
    data.album = Some(album);
    data.manual = true;
    Ok(data)
}

async fn edit(
    State(app): State<App>,
    Path(id): Path<String>,
    body: Incoming<Edit>,
) -> crate::Result<Json<Value>> {
    accounts::admin()?;
    let Json(input) = body?;
    let song = read(&app.conn.lock().unwrap(), &id)?;
    if song.status != "ready" {
        return Err(ApiError::bad("This song is not ready yet"));
    }
    if input.action != "search" && song.music_revision != input.revision {
        return Err(ApiError(
            StatusCode::CONFLICT,
            "Song details changed. Reopen the song and try again.".into(),
        ));
    }
    match input.action.as_str() {
        "search" => {
            let mut q = query(&song);
            q["search"] = json!(true);
            q["title"] = json!(clean(input.title).context("Enter a song title.")?);
            q["artist"] = json!(clean(input.artist).unwrap_or_default());
            q["album"] = json!(clean(input.album).unwrap_or_default());
            let response = app.music.lookup(q).await.map_err(ApiError::external)?;
            return Ok(Json(json!({"candidates":response.candidates})));
        }
        "match" => {
            let mut q = query(&song);
            let recording = input
                .recording_id
                .context("Choose a recording.")?
                .to_string();
            q["recordingId"] = json!(recording);
            let release = input.release_id.map(|i| i.to_string());
            if let Some(id) = &release {
                q["releaseId"] = json!(id);
            }
            let m = app
                .music
                .lookup(q)
                .await
                .map_err(ApiError::external)?
                .matched
                .filter(|m| m.recording_id.as_ref() == Some(&recording) && release == m.release_id)
                .context("This match is no longer available.")?;
            let mut source = app.get(&song.id)?.song;
            // An explicit choice can correct a misidentified performer.
            if !m.artists.is_empty() {
                source.artists.clear();
            }
            let mut data = merge(&source, m);
            data.manual = true;
            write(&app, &song, "manual", Some(data), None)?;
        }
        "save" => write(&app, &song, "manual", Some(manual(&song, input)?), None)?,
        "detach" => write(&app, &song, "manual", None, None)?,
        "reset" => write(&app, &song, "reset", None, None)?,
        _ => return Err(ApiError::bad("Unknown metadata action")),
    }
    Ok(Json(json!({"ok":true})))
}

pub fn routes() -> Router<App> {
    Router::new().route("/api/songs/{id}/metadata", post(edit))
}
