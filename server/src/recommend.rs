//! Queue snapshots remain private. Only the selected song's public metadata
//! can leave this server, and only on an explicit suggestion request.
use crate::{Incoming, library::*, visible_song};
use anyhow::{Context, Result, ensure};
use axum::{
    Json,
    extract::{Query, State},
};
use rusqlite::{Connection, OptionalExtension, params};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{
    collections::{HashMap, HashSet},
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};

use tokio::sync::OnceCell;

pub fn schema(c: &Connection) -> Result<()> {
    c.execute_batch(
        "
        CREATE TABLE IF NOT EXISTS queue_events (
            id TEXT PRIMARY KEY, session TEXT NOT NULL, action TEXT NOT NULL, song TEXT,
            current_song TEXT, snapshot TEXT NOT NULL, created_at INTEGER NOT NULL);
        CREATE TABLE IF NOT EXISTS song_pairs (
            prior TEXT NOT NULL REFERENCES songs(id) ON DELETE CASCADE,
            following TEXT NOT NULL REFERENCES songs(id) ON DELETE CASCADE,
            weight INTEGER NOT NULL, last_event INTEGER NOT NULL,
            PRIMARY KEY(prior,following));
        CREATE TABLE IF NOT EXISTS recommendation_cache (
            song TEXT PRIMARY KEY REFERENCES songs(id) ON DELETE CASCADE,
            seed TEXT NOT NULL, expires INTEGER NOT NULL, body TEXT NOT NULL);
    ",
    )?;
    Ok(())
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Event {
    event_id: String,
    session_id: String,
    action: String,
    song_id: Option<String>,
    current_id: Option<String>,
    queue: Vec<String>,
}

fn record(c: &mut Connection, mut e: Event) -> Result<bool> {
    if let Some(id) = crate::accounts::owner() {
        e.session_id = id;
    }
    ensure!(
        valid_id(&e.event_id) && valid_id(&e.session_id),
        "Invalid event or session ID"
    );
    ensure!(
        e.queue.len() <= 1000 && e.queue.iter().collect::<HashSet<_>>().len() == e.queue.len(),
        "Invalid queue size or repeated ID"
    );
    ensure!(
        matches!(
            e.action.as_str(),
            "add" | "move" | "remove" | "request" | "play" | "clear" | "sync"
        ),
        "Unknown queue action"
    );
    let tx = c.transaction()?;
    if tx
        .prepare("SELECT 1 FROM queue_events WHERE id=?")?
        .exists([&e.event_id])?
    {
        return Ok(false);
    }
    {
        let mut exists = tx.prepare("SELECT 1 FROM songs WHERE id=?")?;
        for id in e.queue.iter().chain(&e.current_id).chain(&e.song_id) {
            ensure!(valid_id(id) && exists.exists([id])?, "Unknown song ID");
        }
    }
    let position = e
        .song_id
        .as_ref()
        .and_then(|id| e.queue.iter().position(|v| v == id));
    match e.action.as_str() {
        "clear" => ensure!(e.queue.is_empty(), "Expected an empty queue"),
        "add" => ensure!(
            position.is_some() && e.song_id.as_ref() == e.queue.last(),
            "Expected a song appended to the queue"
        ),
        "move" => ensure!(position.is_some(), "Moved song missing from queue"),
        "remove" => ensure!(
            e.song_id.is_some() && position.is_none(),
            "Removed song still in queue"
        ),
        _ => {}
    }
    crate::order::snapshot(&tx, &e.session_id, &e.queue)?;
    if e.action == "sync" {
        tx.commit()?;
        return Ok(true);
    }
    tx.execute(
        "INSERT INTO queue_events(id,session,action,song,current_song,snapshot,created_at)
        VALUES(?,?,?,?,?,?,?)",
        params![
            e.event_id,
            e.session_id,
            e.action,
            e.song_id,
            e.current_id,
            serde_json::to_string(&e.queue)?,
            now() as i64
        ],
    )?;
    let sequence = tx.last_insert_rowid();
    // Only the two edges touching a deliberately moved song get a vote.
    // Replayed snapshots and ordinary playback do not reinforce the queue.
    let learn = |from: &str, to: &str| -> Result<()> {
        if from != to {
            tx.execute("INSERT INTO song_pairs(prior,following,weight,last_event) VALUES(?,?,1,?)
                 ON CONFLICT(prior,following) DO UPDATE SET weight=weight+1,last_event=excluded.last_event",
                 params![from,to,sequence])?;
        }
        Ok(())
    };
    if let Some(i) = position
        && (matches!(e.action.as_str(), "move" | "add")
            || (e.action == "request" && i + 1 == e.queue.len()))
    {
        let song = &e.queue[i];
        if let Some(before) = if i > 0 {
            e.queue.get(i - 1)
        } else {
            e.current_id.as_ref()
        } {
            learn(before, song)?;
        }
        if e.action == "move"
            && let Some(next) = e.queue.get(i + 1)
        {
            learn(song, next)?;
        }
    }
    tx.commit()?;
    Ok(true)
}

pub async fn event(State(app): State<App>, body: Incoming<Event>) -> crate::Result<Json<Value>> {
    let e = body?.0;
    let accepted = record(&mut app.conn.lock().unwrap(), e)?;
    if accepted {
        app.notify.notify_one();
    }
    Ok(Json(json!({"accepted":accepted})))
}

#[derive(Deserialize, Default)]
#[serde(default)]
pub struct Options {
    after: Option<String>,
    exclude: String,
    limit: Option<usize>,
    cursor: Option<String>,
}

#[derive(Deserialize, Serialize, Clone)]
#[serde(rename_all = "camelCase")]
struct Track {
    external_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    catalog_source: Option<String>,
    title: String,
    artist: String,
    #[serde(
        default,
        deserialize_with = "artists",
        skip_serializing_if = "Vec::is_empty"
    )]
    artists: Vec<String>,
    #[serde(
        default,
        deserialize_with = "album",
        skip_serializing_if = "Option::is_none"
    )]
    album: Option<String>,
    cover: Option<String>,
    duration: Option<f64>,
    #[serde(
        default,
        deserialize_with = "view_count",
        skip_serializing_if = "Option::is_none"
    )]
    view_count: Option<u64>,
    #[serde(
        default,
        deserialize_with = "count_kind",
        skip_serializing_if = "Option::is_none"
    )]
    count_kind: Option<String>,
}

// Optional hints from newer providers must not invalidate an otherwise
// usable recording, including when reading older cached results.
fn artists<'de, D: serde::Deserializer<'de>>(input: D) -> Result<Vec<String>, D::Error> {
    Ok(crate::providers::clean_artists(&Value::deserialize(input)?))
}

fn album<'de, D: serde::Deserializer<'de>>(input: D) -> Result<Option<String>, D::Error> {
    Ok(crate::clean(
        Value::deserialize(input)?.as_str().map(str::to_owned),
    ))
}

// This optional public metric may be absent or a formatted string upstream.
// Invalid values should not disqualify an otherwise usable recording.
fn view_count<'de, D: serde::Deserializer<'de>>(input: D) -> Result<Option<u64>, D::Error> {
    Ok(Value::deserialize(input)?.as_u64())
}

// Music results default to plays. Only explicit video views get an override.
fn count_kind<'de, D: serde::Deserializer<'de>>(input: D) -> Result<Option<String>, D::Error> {
    Ok((Value::deserialize(input)? == "views").then(|| "views".into()))
}

fn public_tracks(bytes: &[u8]) -> Result<Vec<Track>> {
    ensure!(bytes.len() < 1024 * 1024, "Unexpected response size");
    let rows: Vec<Value> = serde_json::from_slice(bytes)?;
    let mut tracks = Vec::new();
    let mut seen = HashSet::new();
    for row in rows.into_iter().take(100) {
        let Ok(mut t) = serde_json::from_value::<Track>(row) else {
            continue;
        };
        if !crate::providers::valid_external_id(&t.external_id)
            || t.title.trim().is_empty()
            || t.title.len() > 1024
            || t.artist.len() > 1024
            || !seen.insert(t.external_id.clone())
        {
            continue;
        }
        t.catalog_source = t.catalog_source.filter(|source| source == "video");
        if t.view_count.is_none() {
            t.count_kind = None;
        }
        t.duration = t.duration.filter(|s| *s > 0. && *s <= 86400.);
        t.cover = Some(crate::providers::cover(&t.external_id));
        tracks.push(t);
    }
    Ok(tracks)
}

fn seed(s: &Song) -> Result<String> {
    Ok(serde_json::to_string(
        &json!({"externalId":s.external_id,"title":s.title,"artist":s.artist}),
    )?)
}

fn cached(c: &Connection, id: &str, key: &str) -> Result<Option<Vec<Track>>> {
    let body: Option<String> = c
        .query_row(
            "SELECT body FROM recommendation_cache WHERE song=? AND seed=? AND expires>?",
            params![id, key, now() as i64],
            |r| r.get(0),
        )
        .optional()?;
    body.map(|s| public_tracks(s.as_bytes())).transpose()
}

fn cache(c: &Connection, id: &str, key: &str, tracks: &[Track]) -> Result<()> {
    let ttl = if tracks.is_empty() {
        60_000
    } else {
        86_400_000
    };
    c.execute(
        "INSERT OR REPLACE INTO recommendation_cache(song,seed,expires,body) VALUES(?,?,?,?)",
        params![
            id,
            key,
            (now() + ttl) as i64,
            serde_json::to_string(tracks)?
        ],
    )?;
    Ok(())
}

async fn remote(app: &App, s: &Song) -> Result<Vec<Track>> {
    if !crate::providers::enabled() {
        return Ok(vec![]);
    }
    let payload = seed(s)?;
    let key = format!(
        "radio-v4:{}:{payload}",
        crate::providers::catalog_cache_key()
    );
    if let Some(rows) = cached(&app.conn.lock().unwrap(), &s.id, &key)? {
        return Ok(rows);
    }
    // Collapse concurrent cache misses and avoid duplicate provider calls.
    let _slot = app.suggestions.lock().await;
    if let Some(rows) = cached(&app.conn.lock().unwrap(), &s.id, &key)? {
        return Ok(rows);
    }
    let rows = crate::providers::request(app, "suggestions", &serde_json::from_str(&payload)?, 15)
        .await
        .and_then(|out| public_tracks(&out))
        .unwrap_or_default();
    cache(&app.conn.lock().unwrap(), &s.id, &key, &rows)?;
    Ok(rows)
}

fn item(song: &Song, source: &str) -> Value {
    let mut v = json!({"id":song.id,"title":song.title,"artist":song.artist,"duration":song.duration,"cover":song.cover,"source":source});
    if let Some(id) = &song.external_id {
        v["externalId"] = json!(id);
        if let Some(origin) = &song.catalog_source {
            v["catalogSource"] = json!(origin);
        }
    }
    v
}

const SESSION_TTL: Duration = Duration::from_secs(30 * 60);
const MAX_SESSIONS: usize = 64;
const MAX_RANKS: usize = 50_000;

// Cursors are immutable positions in a fixed ordering, not a mutable "next"
// pointer. Retrying or sharing a page cannot consume another reader's results.
#[derive(Default)]
pub struct Pages {
    batches: Mutex<HashMap<String, (Instant, Arc<Batch>)>>,
}

fn stale() -> crate::ApiError {
    crate::ApiError(
        axum::http::StatusCode::CONFLICT,
        "Suggestions have expired. Refresh the list.".into(),
    )
}

impl Pages {
    fn remember(&self, batch: Arc<Batch>) {
        let mut pages = self.batches.lock().unwrap();
        pages.retain(|_, (t, _)| t.elapsed() < SESSION_TTL);
        let mut ranks = pages
            .values()
            .map(|(_, b)| b.library.len() + b.learned.len())
            .sum::<usize>()
            + batch.library.len()
            + batch.learned.len();
        while !pages.is_empty() && (pages.len() >= MAX_SESSIONS || ranks > MAX_RANKS) {
            let oldest = pages.iter().min_by_key(|(_, v)| v.0).unwrap().0.clone();
            let (_, removed) = pages.remove(&oldest).unwrap();
            ranks -= removed.library.len() + removed.learned.len();
        }
        pages.insert(batch.token.clone(), (Instant::now(), batch));
    }

    fn resume(&self, cursor: &str, after: Option<&str>) -> crate::Result<(Arc<Batch>, usize)> {
        let (token, offset) = cursor.split_once('-').ok_or_else(stale)?;
        let offset = offset.parse::<usize>().map_err(|_| stale())?;
        let mut batches = self.batches.lock().unwrap();
        let (at, batch) = batches.get_mut(token).ok_or_else(stale)?;
        if at.elapsed() >= SESSION_TTL
            || after != batch.after.as_ref().map(|s| s.id.as_str())
            || offset == 0
            || offset
                > batch.learned.len() + batch.library.len() + batch.radio.get().map_or(0, Vec::len)
        {
            return Err(stale());
        }
        *at = Instant::now();
        Ok((batch.clone(), offset))
    }
}

// Freeze ranking once. Read current song metadata on each page so removed,
// pending and newly queued songs can be skipped without shifting later rows.
struct Batch {
    token: String,
    after: Option<Song>,
    learned: Vec<(String, i64)>,
    library: Vec<String>,
    hidden_videos: HashSet<String>,
    ask_radio: bool,
    radio: OnceCell<Vec<Track>>,
}

struct LibraryView {
    songs: Vec<Song>,
    by_id: HashMap<String, usize>,
    by_video: HashMap<String, usize>,
    excluded: HashSet<String>,
    limit: usize,
}

impl LibraryView {
    fn load(c: &Connection, opts: &Options) -> Result<Self> {
        let limit = opts.limit.unwrap_or(8);
        ensure!((1..=24).contains(&limit), "Limit must be between 1 and 24");
        let mut excluded = HashSet::new();
        for id in opts
            .exclude
            .split(',')
            .filter(|s| !s.is_empty())
            .chain(opts.after.as_deref())
        {
            ensure!(
                crate::providers::valid_external_id(id) && excluded.len() <= 1000,
                "Invalid exclusion list"
            );
            excluded.insert(id.to_string());
        }
        let mut q=c.prepare("SELECT json_remove(body,'$.lyrics','$.audio','$.credit') FROM songs
            ORDER BY json_extract(body,'$.liked') DESC,json_extract(body,'$.plays') DESC,rowid DESC")?;
        let mut songs = vec![];
        for raw in q.query_map([], |r| r.get::<_, String>(0))? {
            let mut song = visible_song(serde_json::from_str(&raw?)?);
            crate::accounts::personalize(c, &mut song)?;
            if song.status != "ready"
                && !song.requested_by_me
                && crate::accounts::request_owner().is_some()
            {
                continue;
            }
            songs.push(song);
        }

        let by_id = songs
            .iter()
            .enumerate()
            .map(|(i, s)| (s.id.clone(), i))
            .collect();
        let by_video = songs
            .iter()
            .enumerate()
            .flat_map(|(i, s)| {
                s.external_id
                    .iter()
                    .chain(&s.requested_external_id)
                    .cloned()
                    .map(move |k| (k, i))
            })
            .collect();
        Ok(Self {
            songs,
            by_id,
            by_video,
            excluded,
            limit,
        })
    }
    fn eligible(&self, id: &str) -> Option<&Song> {
        let s = &self.songs[*self.by_id.get(id)?];
        (s.status == "ready"
            && !self.excluded.contains(id)
            && !s
                .external_id
                .as_ref()
                .is_some_and(|v| self.excluded.contains(v)))
        .then_some(s)
    }
    fn learned(&self, c: &Connection, after: &str) -> Result<Vec<(String, i64)>> {
        let mut q=c.prepare("SELECT following,weight FROM song_pairs WHERE prior=? ORDER BY weight DESC,last_event DESC,following")?;
        let mut items = vec![];
        for row in q.query_map([after], |r| {
            Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1)?))
        })? {
            let (id, count) = row?;
            if self.eligible(&id).is_some() {
                items.push((id, count));
            }
        }
        Ok(items)
    }
    fn batch(&self, c: &Connection, after: Option<&str>, online: bool) -> Result<Batch> {
        let mut learned = vec![];
        let seed = if let Some(id) = after {
            learned = self.learned(c, id)?;
            Some(self.songs[*self.by_id.get(id).context("Song not found")?].clone())
        } else {
            None
        };
        let learned_ids: HashSet<_> = learned.iter().map(|(id, _)| id).collect();
        let mut library = vec![];
        let mut hidden_videos = self.excluded.clone();
        for s in &self.songs {
            if self.eligible(&s.id).is_some() && !learned_ids.contains(&s.id) {
                library.push(s.id.clone());
            } else if let Some(video) = &s.external_id {
                hidden_videos.insert(video.clone());
            }
        }
        let radio = if online && seed.is_some() {
            OnceCell::new()
        } else {
            OnceCell::from(vec![])
        };
        Ok(Batch {
            token: uid(),
            after: seed,
            learned,
            library,
            hidden_videos,
            ask_radio: !radio.initialized(),
            radio,
        })
    }
}

struct Page {
    source: &'static str,
    items: Vec<Value>,
    more: Option<usize>,
}
impl Page {
    fn finish(self, batch: &Batch) -> Json<Value> {
        let cursor = self.more.map(|n| format!("{}-{n}", batch.token));
        Json(
            json!({"source":self.source,"items":self.items,"hasMore":cursor.is_some(),"nextCursor":cursor}),
        )
    }
}

impl Batch {
    // One source per page preserves the original response contract. Defer the
    // external lookup until a client requests the first page after learned rows.
    fn page(&self, view: &LibraryView, offset: usize) -> Option<Page> {
        let mut items = vec![];
        let mut source = "library";
        for (i, (id, count)) in self.learned.iter().enumerate().skip(offset) {
            if let Some(s) = view.eligible(id) {
                if items.len() == view.limit {
                    return Some(Page {
                        source,
                        items,
                        more: Some(i),
                    });
                }
                source = "local";
                let mut v = item(s, source);
                v["count"] = json!(count);
                items.push(v);
            }
        }
        let start = self.learned.len();
        if self.ask_radio && !items.is_empty() {
            return Some(Page {
                source,
                items,
                more: Some(start),
            });
        }
        let radio = self.radio.get()?;
        let videos: HashSet<_> = radio.iter().map(|t| &t.external_id).collect();
        for (i, t) in radio.iter().enumerate().skip(offset.saturating_sub(start)) {
            if self.hidden_videos.contains(&t.external_id) || view.excluded.contains(&t.external_id)
            {
                continue;
            }
            let local = if let Some(&j) = view.by_video.get(&t.external_id) {
                let Some(s) = view.eligible(&view.songs[j].id) else {
                    continue;
                };
                Some(s)
            } else {
                None
            };
            if !items.is_empty() && (source != "catalog" || items.len() == view.limit) {
                return Some(Page {
                    source,
                    items,
                    more: Some(start + i),
                });
            }
            source = "catalog";
            items.push(if let Some(s) = local {
                let mut v = item(s, source);
                if let Some(count) = t.view_count {
                    v["viewCount"] = json!(count);
                    if let Some(kind) = &t.count_kind {
                        v["countKind"] = json!(kind);
                    }
                }
                v
            } else {
                let mut v = json!(t);
                v["source"] = json!(source);
                v
            });
        }
        let start = start + radio.len();
        for (i, id) in self
            .library
            .iter()
            .enumerate()
            .skip(offset.saturating_sub(start))
        {
            let Some(s) = view.eligible(id) else { continue };
            if s.external_id.as_ref().is_some_and(|v| videos.contains(v)) {
                continue;
            }
            if !items.is_empty() && (source != "library" || items.len() == view.limit) {
                return Some(Page {
                    source,
                    items,
                    more: Some(start + i),
                });
            }
            source = "library";
            items.push(item(s, source));
        }
        Some(Page {
            source,
            items,
            more: None,
        })
    }
}

pub async fn suggestions(
    State(app): State<App>,
    Query(opts): Query<Options>,
) -> crate::Result<Json<Value>> {
    let (batch, offset, page) = {
        let c = app.conn.lock().unwrap();
        let view = LibraryView::load(&c, &opts)?;
        let (batch, offset) = if let Some(cursor) = &opts.cursor {
            app.pages.resume(cursor, opts.after.as_deref())?
        } else {
            (
                Arc::new(view.batch(&c, opts.after.as_deref(), crate::providers::enabled())?),
                0,
            )
        };
        let page = batch.page(&view, offset);
        (batch, offset, page)
    };
    let page = if let Some(page) = page {
        page
    } else {
        let song = batch.after.as_ref().context("Song not found")?;
        batch
            .radio
            .get_or_init(|| async { remote(&app, song).await.unwrap_or_default() })
            .await;
        let view = LibraryView::load(&app.conn.lock().unwrap(), &opts)?;
        batch
            .page(&view, offset)
            .context("Could not read suggestions")?
    };
    if page.more.is_some() && opts.cursor.is_none() {
        app.pages.remember(batch.clone());
    }
    Ok(page.finish(&batch))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::Upload;
    fn fixture() -> Result<(Upload, App)> {
        let tmp = Upload(std::env::temp_dir().join(uid()));
        let app = Library::open(&tmp.0)?;
        for id in ["a", "b", "c", "d"] {
            let mut d = Details::fresh();
            d.song.id = id.into();
            d.song.title = format!("Song {id}");
            d.song.artist = "Artist".into();
            d.song.external_id = Some(id.repeat(11));
            if id == "d" {
                d.queue();
            } else {
                d.ready();
            }
            save(&app.conn.lock().unwrap(), &mut d)?;
        }
        Ok((tmp, app))
    }
    fn event_data(action: &str, song: &str, queue: &[&str]) -> Event {
        Event {
            event_id: uid(),
            session_id: "party".into(),
            action: action.into(),
            song_id: Some(song.into()),
            current_id: Some("a".into()),
            queue: queue.iter().map(|s| s.to_string()).collect(),
        }
    }
    fn options() -> Options {
        Options {
            after: Some("a".into()),
            ..Default::default()
        }
    }

    #[tokio::test]
    async fn deduplicated_order_survives_restart() -> Result<()> {
        let (tmp, app) = fixture()?;
        {
            let mut c = app.conn.lock().unwrap();
            let append = event_data("add", "b", &["b"]);
            let mut replay = event_data("add", "b", &["b"]);
            replay.event_id = append.event_id.clone();
            assert!(record(&mut c, append)?);
            assert!(!record(&mut c, replay)?);
            assert!(record(&mut c, event_data("add", "c", &["b", "c"]))?);
            assert!(record(&mut c, event_data("play", "c", &["c"]))?);
            assert!(record(&mut c, event_data("remove", "b", &["c"]))?);
            assert!(record(&mut c, event_data("request", "d", &["d"]))?);
            assert!(record(&mut c, event_data("add", "x", &["x"])).is_err());
            assert!(record(&mut c, event_data("add", "c", &["b", "b", "c"])).is_err());
            assert!(record(&mut c, event_data("move", "c", &["b"])).is_err());
            assert_eq!(
                c.query_row("SELECT count(*) FROM queue_events", [], |r| r
                    .get::<_, i64>(0))?,
                5
            );
            let view = LibraryView::load(&c, &options())?;
            assert_eq!(view.learned(&c, "b")?[0].0, "c");
            assert!(view.learned(&c, "c")?.is_empty());
        }
        drop(app);
        let app = Library::open(&tmp.0)?;
        for _ in 0..2 {
            let res = suggestions(State(app.clone()), Query(options()))
                .await
                .unwrap()
                .0;
            assert_eq!(res["source"], "local");
            assert_eq!(res["items"].as_array().unwrap().len(), 1);
            assert_eq!(res["items"][0]["id"], "b");
            assert_eq!(res["items"][0]["count"], 1);
        }
        let mut c = app.conn.lock().unwrap();
        record(&mut c, event_data("move", "c", &["c", "b"]))?;
        let view = LibraryView::load(&c, &options())?;
        assert_eq!(view.learned(&c, "c")?[0].0, "b");
        assert_eq!(view.learned(&c, "a")?[0].0, "c");
        record(&mut c, event_data("add", "b", &["b"]))?;
        assert_eq!(view.learned(&c, "a")?[0].1, 2);
        let filtered = LibraryView::load(
            &c,
            &Options {
                exclude: "b,d".into(),
                ..options()
            },
        )?;
        assert_eq!(filtered.learned(&c, "a")?[0].0, "c");
        Ok(())
    }

    #[test]
    fn radio_keeps_ordered_artist_and_album_hints_when_available() -> Result<()> {
        let rows = json!([
            {"externalId":"one","title":"One","artist":"Group, Inc. & Solo",
             "artists":[" Group, Inc. ",false,"","Solo"],"album":" Album "},
            {"externalId":"two","title":"Two","artist":"Band","artists":{},"album":false},
            {"externalId":"three","title":"Three","artist":"Legacy"}
        ]);
        let tracks = public_tracks(&serde_json::to_vec(&rows)?)?;
        let cached = serde_json::to_value(public_tracks(&serde_json::to_vec(&tracks)?)?)?;
        assert_eq!(cached[0]["artists"], json!(["Group, Inc.", "Solo"]));
        assert_eq!(cached[0]["album"], "Album");
        for i in [1, 2] {
            assert!(cached[i]["artist"].is_string());
            assert!(cached[i].get("artists").is_none());
            assert!(cached[i].get("album").is_none());
        }
        Ok(())
    }

    #[test]
    fn radio_views_survive_caching_and_local_matching_without_affecting_pair_counts() -> Result<()>
    {
        let (_tmp, app) = fixture()?;
        let mut c = app.conn.lock().unwrap();
        record(&mut c, event_data("add", "b", &["b"]))?;
        let views = [
            json!(9000000000_u64),
            json!(0),
            json!(-1),
            json!(1.5),
            json!("9M"),
            Value::Null,
            json!(true),
            json!({}),
            json!(u64::MAX),
        ];
        let mut rows: Vec<_> = "cefghijkl".chars().zip(views).map(|(ch, n)| json!({
            "externalId": ch.to_string().repeat(11), "title":"Test", "artist":"Fixture", "viewCount":n
        })).collect();
        rows[0]["countKind"] = json!("views");
        rows[1]["countKind"] = json!("unexpected");
        rows[2]["countKind"] = json!("views");
        rows[3]["countKind"] = json!(false);
        rows[8]["countKind"] = json!("views");
        let tracks = public_tracks(&serde_json::to_vec(&rows)?)?;
        assert_eq!(tracks.len(), 9);
        cache(&c, "a", "fixture", &tracks)?;
        let view = LibraryView::load(
            &c,
            &Options {
                limit: Some(12),
                ..options()
            },
        )?;
        let batch = view.batch(&c, Some("a"), true)?;
        batch
            .radio
            .set(cached(&c, "a", "fixture")?.unwrap())
            .unwrap_or_else(|_| panic!("new batch"));
        let local = batch.page(&view, 0).unwrap();
        assert_eq!(local.items[0]["count"], 1);
        assert!(local.items[0].get("viewCount").is_none());
        let radio = batch.page(&view, local.more.unwrap()).unwrap().items;
        assert_eq!(radio.len(), 9);
        assert_eq!(radio[0]["id"], "c");
        assert_eq!(radio[0]["viewCount"], 9000000000_u64);
        assert_eq!(radio[0]["countKind"], "views");
        assert_eq!(radio[1]["viewCount"], 0);
        assert!(radio[1..8].iter().all(|i| i.get("countKind").is_none()));
        assert!(radio[2..8].iter().all(|i| i.get("viewCount").is_none()));
        assert_eq!(radio[8]["viewCount"], u64::MAX);
        assert_eq!(radio[8]["countKind"], "views");
        assert!(radio.iter().all(|i| i.get("count").is_none()));
        Ok(())
    }

    #[test]
    fn public_metadata_only_and_local_fallback() -> Result<()> {
        let (_tmp, app) = fixture()?;
        let a = app.get("a")?;
        let key = seed(&a.song)?;
        assert_eq!(
            serde_json::from_str::<Value>(&key)?,
            json!({"title":"Song a","artist":"Artist","externalId":"aaaaaaaaaaa"})
        );
        let tracks=public_tracks(&serde_json::to_vec(&["a","d","c","b","e","e","@"]

          .map(|x|json!({"externalId":x.repeat(11),"artist":"Artist","title":"Catalog","cover":"https://malicious.test/img"})))?)?;
        assert_eq!(tracks.len(), 5);
        let c = app.conn.lock().unwrap();
        cache(&c, "a", &key, &tracks)?;
        let rows = cached(&c, "a", &key)?.unwrap();
        assert!(cached(&c, "a", "other title")?.is_none());
        let view = LibraryView::load(
            &c,
            &Options {
                exclude: "c".into(),
                ..options()
            },
        )?;
        let batch = view.batch(&c, Some("a"), true)?;
        batch
            .radio
            .set(rows)
            .unwrap_or_else(|_| panic!("new batch"));
        let items = batch.page(&view, 0).unwrap().finish(&batch).0;
        assert_eq!(items["source"], "catalog");
        assert_eq!(items["items"].as_array().unwrap().len(), 2);
        assert_eq!(items["items"][0]["id"], "b");
        assert_eq!(items["items"][0]["title"], "Song b");
        assert_eq!(items["items"][1]["externalId"], "eeeeeeeeeee");
        assert_eq!(
            items["items"][1]["cover"],
            crate::providers::cover(items["items"][1]["externalId"].as_str().unwrap())
        );
        let offline = view.batch(&c, Some("a"), false)?;
        let local = offline.page(&view, 0).unwrap().finish(&offline).0;
        assert_eq!(local["source"], "library");
        assert_eq!(local["items"].as_array().unwrap().len(), 1);
        assert_eq!(local["items"][0]["id"], "b");
        c.execute("UPDATE recommendation_cache SET expires=0", [])?;
        assert!(cached(&c, "a", &key)?.is_none());
        Ok(())
    }

    fn tracks(ids: &str) -> Result<Vec<Track>> {
        let rows:Vec<_>=ids.chars().map(|ch|json!({"externalId":ch.to_string().repeat(11),"artist":"Artist","title":format!("Song {ch}")})).collect();
        public_tracks(&serde_json::to_vec(&rows)?)
    }

    #[tokio::test]
    async fn retries_and_independent_clients_preserve_rank_and_seed() -> Result<()> {
        let (_tmp, app) = fixture()?;
        {
            let mut c = app.conn.lock().unwrap();
            record(&mut c, event_data("add", "b", &["b"]))?;
            record(&mut c, event_data("add", "c", &["c"]))?;
        }
        let get = |cursor: Option<String>| {
            suggestions(
                State(app.clone()),
                Query(Options {
                    cursor,
                    limit: Some(1),
                    ..options()
                }),
            )
        };
        let first = get(None).await.unwrap().0;
        assert_eq!(first["items"][0]["id"], "c");
        assert_eq!(first["hasMore"], true);
        let cursor = first["nextCursor"].as_str().unwrap();
        let other = get(None).await.unwrap().0;
        assert_ne!(other["nextCursor"], cursor);
        record(
            &mut app.conn.lock().unwrap(),
            event_data("add", "b", &["b"]),
        )?;
        let (one, two) = tokio::join!(get(Some(cursor.into())), get(Some(cursor.into())));
        let one = one.unwrap().0;
        assert_eq!(one, two.unwrap().0);
        assert_eq!(one["items"][0]["id"], "b");
        assert_eq!(one["items"][0]["count"], 1);
        assert_eq!(get(None).await.unwrap().0["items"][0]["id"], "b");
        let wrong = suggestions(
            State(app.clone()),
            Query(Options {
                cursor: Some(cursor.into()),
                after: Some("c".into()),
                ..options()
            }),
        )
        .await
        .unwrap_err();
        assert_eq!(wrong.0, axum::http::StatusCode::CONFLICT);
        app.pages
            .batches
            .lock()
            .unwrap()
            .get_mut(cursor.split_once('-').unwrap().0)
            .unwrap()
            .0 -= SESSION_TTL;
        assert_eq!(
            get(Some(cursor.into())).await.unwrap_err().0,
            axum::http::StatusCode::CONFLICT
        );
        Ok(())
    }

    #[test]
    fn learned_then_radio_then_library_without_duplicates() -> Result<()> {
        let (_tmp, app) = fixture()?;
        let mut c = app.conn.lock().unwrap();
        record(&mut c, event_data("add", "b", &["b"]))?;
        let opts = Options {
            limit: Some(2),
            ..options()
        };
        let view = LibraryView::load(&c, &opts)?;
        let batch = view.batch(&c, Some("a"), true)?;
        let local = batch.page(&view, 0).unwrap();
        let at = local.more.unwrap();
        assert_eq!(local.items[0]["id"], "b");
        assert!(batch.page(&view, at).is_none());
        batch
            .radio
            .set(tracks("abdexeyz")?)
            .unwrap_or_else(|_| panic!("missing pool"));
        assert_eq!(batch.page(&view, 0).unwrap().more, Some(at));
        let catalog_page = batch.page(&view, at).unwrap();
        assert_eq!(catalog_page.items.len(), 2);
        assert_eq!(catalog_page.items[0]["externalId"], "e".repeat(11));
        assert_eq!(catalog_page.items[1]["externalId"], "x".repeat(11));
        let changed = LibraryView::load(
            &c,
            &Options {
                exclude: "y".repeat(11),
                ..opts
            },
        )?;
        let last = batch.page(&changed, catalog_page.more.unwrap()).unwrap();
        assert_eq!(last.items.len(), 1);
        assert_eq!(last.items[0]["externalId"], "z".repeat(11));
        let library = batch
            .page(&changed, last.more.unwrap())
            .unwrap()
            .finish(&batch)
            .0;
        assert_eq!(library["source"], "library");
        assert_eq!(library["items"][0]["id"], "c");
        assert!(library["nextCursor"].is_null());
        assert_eq!(library["hasMore"], false);
        Ok(())
    }

    #[test]
    fn offline_exclusions_and_deletions_do_not_shift_pages() -> Result<()> {
        let (_tmp, app) = fixture()?;
        let opts = Options {
            limit: Some(1),
            ..options()
        };
        let batch = {
            let c = app.conn.lock().unwrap();
            let view = LibraryView::load(&c, &opts)?;
            let batch = view.batch(&c, Some("a"), false)?;
            let page = batch.page(&view, 0).unwrap();
            assert_eq!(page.items[0]["id"], "c");
            assert_eq!(page.more, Some(1));
            batch
        };
        app.delete("c")?;
        let c = app.conn.lock().unwrap();
        let view = LibraryView::load(&c, &opts)?;
        let page = batch.page(&view, 1).unwrap();
        assert_eq!(page.items[0]["id"], "b");
        assert!(page.more.is_none());
        let excluded = LibraryView::load(
            &c,
            &Options {
                exclude: "b".into(),
                ..opts
            },
        )?;
        let none = batch.page(&excluded, 1).unwrap();
        assert!(none.items.is_empty() && none.more.is_none());
        for _ in 0..MAX_SESSIONS + 2 {
            app.pages
                .remember(Arc::new(view.batch(&c, Some("a"), false)?));
        }
        assert_eq!(app.pages.batches.lock().unwrap().len(), MAX_SESSIONS);
        Ok(())
    }
}
