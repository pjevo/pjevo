mod accounts;
mod alignment;
mod blob;
mod eta;
mod feedback;
mod library;
mod lyric_context;
mod models;
mod music;
mod order;
mod origin;
mod playlists;
mod providers;
mod recommend;
mod retry;
mod vocals;
mod worker;
use anyhow::Context;
use axum::{
    Json, Router,
    body::Body,
    extract::{DefaultBodyLimit, Multipart, Path, Query, Request, State, rejection::JsonRejection},
    http::{StatusCode, header},
    middleware,
    response::{IntoResponse, Response},
    routing::{get, post},
};
use library::*;
use serde::Deserialize;
use serde_json::{Value, json};
use std::{env, fs, path::PathBuf};
use tokio::{io::AsyncWriteExt, process::Command};
use tower_http::services::{ServeDir, ServeFile};

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    providers::load_profile()?;
    let data = PathBuf::from(env::var_os("PJEVO_DATA").unwrap_or_else(|| "data".into()));
    // Operator commands do not bind a socket, migrate the database, or start workers.
    let args: Vec<_> = env::args().skip(1).collect();
    match args.as_slice() {
        [] => {}
        [cmd] if cmd == "check-providers" => {
            providers::validate()?;
            providers::check_registry()?;
            return Ok(());
        }
        [cmd, id] if cmd == "analyze-vocals" => {
            println!("{}", vocals::analyze_one(&data, id).await?);
            return Ok(());
        }
        [cmd, id, seconds] if cmd == "repair-lead" => {
            let at = seconds
                .parse::<f64>()
                .context("Expected a time in seconds")?;
            println!("{}", feedback::enqueue_lead(&data, id, at)?);
            return Ok(());
        }
        [cmd, id, options @ ..] if cmd == "repair-catalog" => {
            let queued = match options {
                [] => None,
                [flag, job] if flag == "--queued" => Some(job.as_str()),
                _ => anyhow::bail!("Usage: pjevo repair-catalog SONG_ID [--queued JOB_ID]"),
            };
            let result =
                feedback::catalog_preview::stage(&data, id, queued, std::io::stdin().lock())?;
            println!("{result}");
            return Ok(());
        }
        _ => anyhow::bail!(
            "Usage: pjevo [check-providers | analyze-vocals SONG_ID | repair-lead SONG_ID SECONDS | repair-catalog SONG_ID [--queued JOB_ID]]"
        ),
    }
    let port = env::var("PORT")
        .unwrap_or_else(|_| "4787".into())
        .parse::<u16>()?;
    let socket = tokio::net::TcpListener::bind(("127.0.0.1", port)).await?;
    let port = socket.local_addr()?.port();
    let policy = origin::Policy::new(port)?;
    providers::validate()?;
    providers::initialize().await?;
    blob::endpoint()?;
    let app = Library::open(&data)?;
    let routes = Router::new()
        .merge(music::routes())
        .merge(playlists::routes())
        .merge(accounts::routes())
        .route("/api/health", get(health))
        .route("/api/songs", get(songs))
        .route("/api/songs/{id}", get(details).patch(edit).delete(remove))
        .route("/api/songs/{id}/played", post(played))
        .route("/api/songs/{id}/listening", post(listening))
        .route("/api/songs/{id}/retry", post(retry))
        .route("/api/songs/{id}/cancel", post(cancel))
        .route("/api/songs/{id}/prioritize", post(prioritize))
        .route("/api/songs/{id}/review", post(review))
        .route(
            "/api/songs/{id}/feedback",
            get(feedback::read).post(feedback::vote),
        )
        .route("/api/songs/{id}/feedback/preview", get(feedback::preview))
        .route("/api/songs/{id}/feedback/apply", post(feedback::apply))
        .route("/api/songs/{id}/feedback/keep", post(feedback::keep))
        .route("/api/songs/{id}/feedback/revert", post(feedback::revert))
        .route(
            "/api/requests",
            get(accounts::request_history).post(request),
        )
        .route("/api/search", get(search))
        .route("/api/artwork/{id}", get(artwork))
        .route("/api/repairs", get(feedback::list))
        .route("/api/queue/events", post(recommend::event))
        .route(
            "/api/party",
            post(accounts::party::handle).layer(DefaultBodyLimit::max(128 * 1024)),
        )
        .route("/api/suggestions", get(recommend::suggestions))
        .route(
            "/api/import",
            post(import).layer(DefaultBodyLimit::max(160 * 1024 * 1024)),
        )
        .route("/media/{id}/{file}", get(media))
        .route(
            "/api/{*rest}",
            axum::routing::any(|| async { ApiError::not_found() }),
        )
        .fallback_service(ServeDir::new("web/dist").fallback(ServeFile::new("web/dist/index.html")))
        .layer(middleware::from_fn_with_state(app.clone(), accounts::guard))
        .layer(middleware::from_fn_with_state(policy, origin::guard))
        .with_state(app.clone());
    #[cfg(unix)]
    let shutdown = {
        use tokio::signal::unix::{SignalKind, signal};
        let mut term = signal(SignalKind::terminate())?;
        let mut interrupt = signal(SignalKind::interrupt())?;
        async move {
            tokio::select! {
                _ = term.recv() => {},
                _ = interrupt.recv() => {},
            }
        }
    };
    #[cfg(not(unix))]
    let shutdown = async {
        let _ = tokio::signal::ctrl_c().await;
    };

    let mut background = tokio::task::JoinSet::new();
    background.spawn(accounts::party::worker(app.clone()));
    background.spawn(music::worker(app.clone()));
    background.spawn(vocals::worker(app.clone()));
    background.spawn(alignment::worker(app.clone()));
    background.spawn(feedback::worker(app.clone()));
    background.spawn(feedback::catalog_refresh::worker(app.clone()));
    background.spawn(worker::artwork_worker(app.clone()));
    let processing = tokio::spawn(worker::worker(app.clone()));
    let stopping = app.stopping.clone();
    eprintln!("Pjevo is listening at http://127.0.0.1:{port}");
    let server = axum::serve(
        socket,
        routes.into_make_service_with_connect_info::<std::net::SocketAddr>(),
    )
    .with_graceful_shutdown(async move {
        shutdown.await;
        eprintln!("Pausing processing. Finishing active downloads before exit.");
        stopping.send_replace(true);
        // Interrupted repairs are requeued when the library reopens.
        background.shutdown().await;
    })
    .await;
    app.stopping.send_replace(true);
    processing.await?;
    app.models.shutdown().await;
    server?;
    Ok(())
}

#[derive(Debug)]
struct ApiError(StatusCode, String);
impl ApiError {
    fn bad(msg: impl ToString) -> Self {
        Self(StatusCode::BAD_REQUEST, msg.to_string())
    }
    fn not_found() -> Self {
        Self(StatusCode::NOT_FOUND, "Song or resource not found".into())
    }
    fn cannot_cancel() -> Self {
        Self(
            StatusCode::CONFLICT,
            "This request can no longer be canceled.".into(),
        )
    }
    fn external(e: impl ToString) -> Self {
        Self(StatusCode::BAD_GATEWAY, e.to_string())
    }
}
impl<E: Into<anyhow::Error>> From<E> for ApiError {
    fn from(e: E) -> Self {
        let text = e.into().to_string();
        if text == "Song not found" {
            return Self::not_found();
        }
        Self::bad(text)
    }
}
impl IntoResponse for ApiError {
    fn into_response(self) -> Response {
        (self.0, Json(json!({"error":self.1}))).into_response()
    }
}
type Result<T> = std::result::Result<T, ApiError>;
type Incoming<T> = std::result::Result<Json<T>, JsonRejection>;

async fn health(State(app): State<App>) -> Json<Value> {
    Json(json!({
        "ok": true,
        "name": "Pjevo",
        "website": env!("CARGO_PKG_HOMEPAGE"),
        "accounts":accounts::enabled(),
        "prioritize": accounts::admin().is_ok(),
        "queuePriority": true,
        "playlists": true,
        "resumableUpdates": true,
        "offline": worker::offline(),
        "musicBrainz": music::enabled(),
        "hosted": providers::hosted(),
        "provider": providers::config(),
        "astra": providers::astra_enabled(),
        "importLyrics": worker::import_lyrics(),
        "transcribe": worker::transcribe(),
        "version": env!("CARGO_PKG_VERSION"),
        "modelWorkers": app.models.status(),
        "overlap": env::var("PJEVO_OVERLAP").as_deref() != Ok("0"),
    }))
}
fn require_provider() -> Result<()> {
    if !providers::enabled() {
        return Err(ApiError(
            StatusCode::SERVICE_UNAVAILABLE,
            "Catalog retrieval is unavailable. Use the library or attach audio.".into(),
        ));
    }
    Ok(())
}
fn require_audio(song: &Song) -> Result<()> {
    let surface = providers::surface(song.catalog_source.as_deref() == Some("video"));
    if !song
        .external_id
        .as_deref()
        .is_some_and(|id| providers::can_acquire(id, surface))
    {
        return Err(ApiError::bad(
            "Audio unavailable for this recording. Attach audio instead.",
        ));
    }
    Ok(())
}
fn visible_song(mut song: Song) -> Song {
    // The processing queue projects its own in-flight lyric stage.
    if song.instrumental && song.status == "ready" {
        song.lyrics_stage = Some("instrumental");
    }
    if song
        .cover
        .as_ref()
        .is_some_and(|url| !url.starts_with("/media/"))
    {
        song.cover = song
            .external_id
            .as_deref()
            .filter(|id| providers::enabled() && providers::valid_external_id(id))
            .map(providers::cover);
    }
    song
}
async fn songs(State(app): State<App>) -> Result<Json<Vec<eta::Row>>> {
    let c = app.conn.lock().unwrap();
    let limits = retry::Limits::load(&c)?;
    let mut q = c.prepare(
        "SELECT json_remove(body,'$.lyrics','$.audio','$.credit','$.partFix'), COALESCE(sequence,0),
                COALESCE(total_ms,0), json_extract(body,'$.partFix.version'), acquisition.id IS NOT NULL,
                json_extract(body,'$.lyricsDraft') IS TRUE, p.song IS NOT NULL
         FROM songs LEFT JOIN processing_priority USING(id) LEFT JOIN acquisition USING(id)
         LEFT JOIN pending_requests p ON p.song=songs.id
         LEFT JOIN (SELECT song AS id, SUM(elapsed_ms) AS total_ms FROM listening GROUP BY song)
           USING(id)
         ORDER BY json_extract(body,'$.createdAt') DESC,songs.rowid DESC",
    )?;
    let rows = q.query_map([], |r| {
        Ok((
            r.get::<_, String>(0)?,
            r.get::<_, i64>(1)?,
            r.get::<_, i64>(2)?,
            r.get::<_, Option<String>>(3)?,
            r.get::<_, bool>(4)?,
            r.get::<_, bool>(5)?,
            r.get::<_, bool>(6)?,
        ))
    })?;
    let mut out = vec![];
    for row in rows {
        let (body, priority, listened_ms, fixed_version, authorized, draft, pending) = row?;
        let mut song = visible_song(serde_json::from_str::<Song>(&body)?);
        accounts::personalize(&c, &mut song)?;
        song.can_cancel = pending
            && app.waiting_for_processing(&song)
            && (song.requested_by_me
                || (accounts::request_owner().is_none()
                    && !accounts::shared_request(&c, &song.id)?));
        song.listened_ms = Some(listened_ms);
        song.retry = limits.waiting(&app, &song, authorized);
        if song.status == "ready" {
            song.vocal_version = fixed_version;
        }
        out.push(eta::Row {
            draft: song.status == "ready" && song.has_lyrics && draft,
            song,
            priority,
            estimate: None,
        });
    }
    drop(q);
    music::project_list(&c, &mut out)?;
    let active = app.timing.lock().unwrap().running_ids();
    let scores = order::rank(
        &c,
        out.iter()
            .filter(|r| r.song.status == "processing" && r.song.retry.is_none())
            .map(|r| (r.song.id.as_str(), r.priority)),
        &active,
    )?;
    for row in &mut out {
        row.priority = scores.get(&row.song.id).copied().unwrap_or_default();
    }
    let repairing = active.is_empty() && feedback::priority_pending(&c)?;
    drop(c);
    app.vocals.versions(&mut out);
    app.alignment.versions(&mut out);
    app.timing.lock().unwrap().project(
        &mut out,
        |s| valid_id(&s.id) && worker::has_audio_source(&app.dir.join(&s.id)),
        |s| app.dir.join(&s.id).join("_decoded.wav").is_file(),
        worker::transcribe(),
        &app.models,
    );
    let waiting = if worker::waiting_for_space(&app) {
        Some("Waiting for disk space")
    } else if repairing && accounts::request_owner().is_none() {
        Some("Waiting for repairs")
    } else {
        None
    };
    if let Some(reason) = waiting {
        for row in &mut out {
            if row.estimate.is_some() && row.song.stage == "Queued" && row.song.retry.is_none() {
                row.song.stage = reason.into();
            }
        }
    }
    // Let the forecast account for all workers and songs, then expose only
    // personal positions. Ready recordings stay in the shared catalog.
    if accounts::request_owner().is_some() {
        out.retain(|row| row.song.status == "ready" || row.song.requested_by_me);
        let mut positions: Vec<_> = out
            .iter_mut()
            .filter_map(|row| row.estimate.as_mut())
            .collect();
        positions.sort_by_key(|p| p.processing_position);
        for (index, p) in positions.into_iter().enumerate() {
            p.processing_position = index + 1;
            p.can_prioritize &= index > 0;
        }
    }
    Ok(Json(out))
}
type TimingLine = (f64, f64, Vec<(f64, f64)>);
#[derive(Deserialize)]
struct TimingVersions {
    aligned: Vec<TimingLine>,
    catalog: Vec<TimingLine>,
}
fn catalog_preview(d: &Details, bytes: &[u8]) -> Option<Vec<Line>> {
    let v: TimingVersions = serde_json::from_slice(bytes).ok()?;
    let mut result = d.lyrics.clone();
    if v.aligned.len() != result.len() || v.catalog.len() != result.len() || result.is_empty() {
        return None;
    }
    // Suppress comparisons after manual edits. Both versions use the current text.
    for ((line, aligned), catalog) in result.iter_mut().zip(v.aligned).zip(v.catalog) {
        if line.start != aligned.0
            || line.end != aligned.1
            || aligned.2.len() != line.words.len()
            || catalog.2.len() != line.words.len()
        {
            return None;
        }
        (line.start, line.end) = (catalog.0, catalog.1);
        for ((word, a), c) in line.words.iter_mut().zip(aligned.2).zip(catalog.2) {
            if (word.start, word.end) != a {
                return None;
            }
            (word.start, word.end) = c;
        }
    }
    check_lines(&result).ok()?;
    Some(result)
}

async fn details(State(app): State<App>, Path(id): Path<String>) -> Result<Json<Details>> {
    let mut d = app.details_with_listening(&id)?;
    accounts::personalize(&app.conn.lock().unwrap(), &mut d.song)?;
    music::project(&app.conn.lock().unwrap(), &mut d.song)?;
    d.song = visible_song(d.song);
    if valid_id(&id)
        && let Ok(data) = tokio::fs::read(app.dir.join(&id).join("timing-versions.json")).await
    {
        d.catalog_lyrics = catalog_preview(&d, &data);
    }
    feedback::catalog_preview::attach_legacy_credit(&app, &mut d);
    vocals::attach(&app, &mut d);
    d.part_fix = None;
    alignment::attach(&app, &mut d);
    Ok(Json(d))
}
#[derive(Deserialize)]
struct Changes {
    liked: Option<bool>,
    lyrics: Option<Vec<Line>>,
    title: Option<String>,
    artist: Option<String>,
}
async fn edit(
    State(app): State<App>,
    Path(id): Path<String>,
    body: Incoming<Changes>,
) -> Result<Json<Details>> {
    let Json(p) = body?;
    if let Some(owner) = accounts::owner() {
        if p.lyrics.is_some() || p.title.is_some() || p.artist.is_some() {
            accounts::admin()?;
        }
        if let Some(liked) = p.liked {
            app.conn.lock().unwrap().execute(
                "INSERT INTO personal_songs(owner,song,liked) VALUES(?,?,?)
                ON CONFLICT(owner,song) DO UPDATE SET liked=excluded.liked",
                rusqlite::params![owner, id, liked],
            )?;
            if p.lyrics.is_none() && p.title.is_none() && p.artist.is_none() {
                return details(State(app), Path(id)).await;
            }
        }
    }
    if let Some(lines) = &p.lyrics {
        check_lines(lines)?;
    }
    let mut resume_parts = false;
    let mut updated = app.change(&id, |d| {
        if let Some(v) = p.liked
            && accounts::owner().is_none()
        {
            d.song.liked = v;
        }
        if let Some(v) = p.lyrics {
            resume_parts = d.song.instrumental;
            d.lyrics = v;
            d.lyrics_draft = false;
            d.lyrics_edited = true;
        }
        if let Some(title) = clean(p.title) {
            d.song.title = title;
        }
        if let Some(artist) = clean(p.artist) {
            if d.song.artist != artist {
                d.song.artists.clear();
            }
            d.song.artist = artist;
        }
        Ok(())
    })?;
    if resume_parts {
        app.vocals.refresh(&id);
    }
    music::project(&app.conn.lock().unwrap(), &mut updated.song)?;
    updated.song = visible_song(updated.song);
    vocals::attach(&app, &mut updated);
    updated.part_fix = None;
    alignment::attach(&app, &mut updated);
    Ok(Json(updated))
}
async fn remove(State(app): State<App>, Path(id): Path<String>) -> Result<Json<Value>> {
    accounts::admin()?;
    app.delete(&id)?;
    app.vocals.forget(&id);
    app.alignment.forget(&id);
    Ok(Json(json!({"ok":true})))
}
async fn played(State(app): State<App>, Path(id): Path<String>) -> Result<Json<Song>> {
    let mut song = if accounts::owner().is_some() {
        let mut song = app.get(&id)?.song;
        accounts::personalize(&app.conn.lock().unwrap(), &mut song)?;
        song
    } else {
        app.change(&id, |d| {
            anyhow::ensure!(d.song.status == "ready", "This song is not ready yet");
            d.song.played_at = Some(now());
            d.song.plays += 1;
            Ok(())
        })?
        .song
    };
    music::project(&app.conn.lock().unwrap(), &mut song)?;
    Ok(Json(visible_song(song)))
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Listening {
    session: String,
    elapsed_ms: u64,
}
async fn listening(
    State(app): State<App>,
    Path(id): Path<String>,
    body: Incoming<Listening>,
) -> Result<Json<Value>> {
    let Json(report) = body?;
    let total = app.record_listening(&id, &report.session, report.elapsed_ms)?;
    Ok(Json(json!({"listenedMs": total})))
}
async fn prioritize(State(app): State<App>, Path(id): Path<String>) -> Result<Json<Value>> {
    app.prioritize(&id)?;
    Ok(Json(json!({"ok":true})))
}
#[derive(Deserialize)]
struct Cancel {
    #[serde(default)]
    review: bool,
}
async fn cancel(
    State(app): State<App>,
    Path(id): Path<String>,
    input: Option<Json<Cancel>>,
) -> Result<Json<Value>> {
    app.cancel_request(&id, input.is_some_and(|Json(s)| s.review))?;
    Ok(Json(json!({"ok":true})))
}
#[derive(Deserialize, Default)]
struct Retry {
    #[serde(default)]
    acquire: bool,
}
async fn retry(
    State(app): State<App>,
    Path(id): Path<String>,
    input: Option<Json<Retry>>,
) -> Result<Json<Song>> {
    let mut conn = app.conn.lock().unwrap();
    let c = conn.transaction()?;
    let mut d = find(&c, &id)?.context("Song not found")?;
    let acquire = input.is_some_and(|Json(s)| s.acquire);
    // Another requester may have started this saved song since the last poll.
    if d.song.status == "processing" {
        accounts::personalize(&c, &mut d.song)?;
        if d.song.requested_by_me {
            accounts::request(&c, &id)?;
            c.commit()?;
            return Ok(Json(visible_song(d.song)));
        }
    }
    let missing_source = !worker::has_audio_source(&app.dir.join(&id));
    if acquire || missing_source {
        require_provider()?;
        require_audio(&d.song)?;
    }
    match d.song.status.as_str() {
        "requested" if !acquire => {
            return Err(ApiError::bad(
                "Confirm that you can retrieve this recording or attach local audio",
            ));
        }
        "requested" | "failed" => {}
        _ => {
            return Err(ApiError::bad(
                "Only failed and pending requests can be retried",
            ));
        }
    }
    // Retrying a failed local attachment does not turn its existing source
    // into an authorized catalog acquisition.
    if acquire && missing_source {
        c.execute("INSERT OR IGNORE INTO acquisition(id) VALUES (?)", [&id])?;
    }
    accounts::request(&c, &id)?;
    if d.song.status == "requested" {
        accounts::allow_cancellation(&c, &id)?;
    }
    d.queue();
    save(&c, &mut d)?;
    // A reviewer retrying another user's request does not become its author.
    accounts::personalize(&c, &mut d.song)?;
    c.commit()?;
    app.notify.notify_one();
    Ok(Json(visible_song(d.song)))
}

const CATALOG_LINK_ERROR: &str =
    "Paste an HTTPS link to a single song or video from the connected catalog";

async fn resolve_link(app: &App, raw: &str) -> Result<Value> {
    let url = raw.trim();
    if !providers::can_resolve(url) {
        return Err(ApiError::bad(CATALOG_LINK_ERROR));
    }
    let _slot = app.search.acquire().await?;
    let out = providers::request(app, "resolve", &json!({"url":url}), 22)
        .await
        .map_err(ApiError::external)?;
    let mut rows = search_rows(&out, false)?;
    rows.pop().ok_or_else(|| ApiError::bad(CATALOG_LINK_ERROR))
}

// Only registered plugins interpret external links. A search result already
// carries its canonical identity, so requesting it requires no second lookup.
async fn recording(
    app: &App,
    url: Option<String>,
    id: Option<String>,
    source: Option<String>,
) -> Result<(String, bool)> {
    match (url, id, source.as_deref()) {
        (Some(url), None, None) => {
            let row = resolve_link(app, &url).await?;
            Ok((
                row["externalId"]
                    .as_str()
                    .context(CATALOG_LINK_ERROR)?
                    .into(),
                row["catalogSource"] == "video",
            ))
        }
        (None, Some(id), None | Some("music" | "video")) if providers::valid_external_id(&id) => {
            Ok((id, source.as_deref() == Some("video")))
        }
        _ => Err(ApiError::bad(CATALOG_LINK_ERROR)),
    }
}
fn clean(v: Option<String>) -> Option<String> {
    v.map(|s| {
        s.trim()
            .chars()
            .filter(|c| !c.is_control())
            .take(250)
            .collect::<String>()
    })
    .filter(|s| !s.is_empty())
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct NewRequest {
    url: Option<String>,
    external_id: Option<String>,
    catalog_source: Option<String>,
    title: Option<String>,
    artist: Option<String>,
    album: Option<String>,
    #[serde(default)]
    artists: Value,
    duration: Option<f64>,
    #[serde(default)]
    acquire: bool,
}
async fn artwork(State(app): State<App>, Path(id): Path<String>) -> Result<Response> {
    require_provider()?;
    if !providers::valid_external_id(&id) {
        return Err(ApiError::not_found());
    }
    let image = providers::artwork(&app, &id)
        .await
        .map_err(|_| ApiError::not_found())?;
    let content_type = match image[0] {
        0xff => "image/jpeg",
        0x89 => "image/png",
        _ => "image/webp",
    };
    Ok(([("content-type", content_type)], image).into_response())
}

// A duplicate submission joins the existing job in the same transaction
// as its reservation. Already playable recordings incur no request charge.
fn join_request(c: &rusqlite::Connection, song: &mut Song) -> Result<()> {
    if song.status == "processing" {
        accounts::request(c, &song.id)?;
    }
    accounts::remember_request(c, song)?;
    Ok(())
}

async fn request(State(app): State<App>, body: Incoming<NewRequest>) -> Result<Json<Song>> {
    let Json(p) = body?;
    let title = clean(p.title);
    let artist = clean(p.artist);
    if p.acquire || providers::hosted() {
        require_provider()?;
    }
    let (id, regular) = recording(&app, p.url, p.external_id, p.catalog_source).await?;
    let mut conn = app.conn.lock().unwrap();
    let c = conn.transaction()?;
    let mut d = if let Some(mut d) = find_video(&c, &id)? {
        // Repeated request submissions are idempotent. Only Retry may restart a failure.
        if !p.acquire || d.song.status != "requested" {
            join_request(&c, &mut d.song)?;
            music::project(&c, &mut d.song)?;
            c.commit()?;
            return Ok(Json(visible_song(d.song)));
        }
        d
    } else {
        let mut d = Details::fresh();
        d.song.external_id = Some(id.clone());
        d.song.catalog_source = regular.then(|| "video".into());
        d.song.title = title.or_else(|| d.song.catalog_placeholder()).unwrap();
        d.song.artist = artist.unwrap_or_else(|| "Unknown artist".into());
        if providers::enabled() {
            d.song.cover = Some(providers::cover(&id));
        }
        d.song.status = "requested".into();
        d.song.stage = "Waiting for audio".into();
        d
    };
    if d.song.album.is_empty() {
        d.song.album = clean(p.album).unwrap_or_default();
    }
    if d.song.artists.is_empty() {
        d.song.artists = providers::clean_artists(&p.artists);
    }
    if let Some(duration) = p.duration.filter(|&n| n > 0. && n <= 1200.)
        && d.song.duration <= 0.
    {
        d.song.duration = duration;
    }
    if p.acquire {
        require_audio(&d.song)?;
        accounts::request(&c, &d.song.id)?;
        c.execute(
            "INSERT OR IGNORE INTO acquisition(id) VALUES (?)",
            [&d.song.id],
        )?;
        d.queue();
    }
    save(&c, &mut d)?;
    accounts::remember_request(&c, &mut d.song)?;
    accounts::allow_cancellation(&c, &d.song.id)?;
    c.commit()?;
    if p.acquire {
        app.notify.notify_one();
    }
    Ok(Json(visible_song(d.song)))
}
#[derive(Deserialize)]
struct Search {
    #[serde(default)]
    q: String,
    source: Option<String>,
}

fn search_rows(bytes: &[u8], regular: bool) -> Result<Vec<Value>> {
    let mut rows: Vec<Value> = serde_json::from_slice(bytes)
        .map_err(|_| ApiError::external("Unexpected catalog response"))?;
    rows.retain(|row| {
        row["externalId"]
            .as_str()
            .is_some_and(providers::valid_external_id)
            && row["title"].is_string()
            && row["artist"].is_string()
    });
    rows.truncate(100);
    for row in &mut rows {
        let is_video = regular || row["catalogSource"] == "video";
        let cover = providers::cover(row["externalId"].as_str().unwrap());
        let album = clean(row["album"].as_str().map(str::to_string));
        let artists = providers::clean_artists(&row["artists"]);
        if let Some(fields) = row.as_object_mut() {
            fields.retain(|key, _| {
                matches!(
                    key.as_str(),
                    "externalId" | "title" | "artist" | "duration" | "viewCount" | "countKind"
                )
            });
        }
        if !artists.is_empty() {
            row["artists"] = json!(artists);
        }
        if let Some(album) = album {
            row["album"] = json!(album);
        }
        row["cover"] = json!(cover);
        if is_video {
            row["catalogSource"] = json!("video");
        }
    }
    Ok(rows)
}
async fn search(State(app): State<App>, Query(search): Query<Search>) -> Result<Json<Value>> {
    require_provider()?;
    let Some(q) = clean(Some(search.q.clone())) else {
        return Ok(Json(json!([])));
    };
    if q.contains("://") {
        return Ok(Json(Value::Array(vec![
            resolve_link(&app, &search.q).await?,
        ])));
    }
    if q.chars().count() > 150 {
        return Err(ApiError::bad("Use a search term up to 150 characters"));
    }
    let _slot = app.search.acquire().await?;
    let regular = search.source.as_deref() == Some("video");
    let body = json!({"q":q,"surface":providers::surface(regular)});
    let out = providers::request(&app, "search", &body, 22)
        .await
        .map_err(ApiError::external)?;
    Ok(Json(Value::Array(search_rows(&out, regular)?)))
}
async fn review(State(app): State<App>, Path(id): Path<String>) -> Result<Json<Value>> {
    if !providers::astra_enabled() {
        return Err(ApiError(
            StatusCode::SERVICE_UNAVAILABLE,
            "Lyric review is disabled".into(),
        ));
    }
    let d = app.get(&id)?;
    if d.lyrics.is_empty() {
        return Err(ApiError::bad("Add timed lyrics before reviewing them"));
    }
    let _slot = app
        .review
        .try_acquire()
        .map_err(|_| ApiError::bad("Another lyric review is in progress"))?;
    let body = serde_json::to_vec(
        &json!({"title":d.song.title,"artist":d.song.artist,"lyrics":d.lyrics}),
    )?;
    let out = worker::run(
        Command::new("python").arg("tools/review.py"),
        "Lyric review",
        150,
        Some(body),
    )
    .await
    .map_err(ApiError::external)?;
    let data: Value = serde_json::from_slice(&out)?;
    let lyrics: Vec<Line> = serde_json::from_value(data["lyrics"].clone())?;
    check_lines(&lyrics)?;
    Ok(Json(json!({"lyrics":lyrics})))
}

async fn media(
    State(app): State<App>,
    Path((id, file)): Path<(String, String)>,
    mut req: Request,
) -> Result<Response> {
    let Some((name, ext)) = file.split_once('.') else {
        return Err(ApiError::not_found());
    };
    if !valid_id(&id)
        || !valid_id(name)
        || !matches!(
            ext,
            "wav"
                | "mp3"
                | "flac"
                | "m4a"
                | "aac"
                | "opus"
                | "ogg"
                | "jpg"
                | "jpeg"
                | "png"
                | "webp"
        )
    {
        return Err(ApiError::not_found());
    }
    let link = format!("/media/{id}/{file}");
    if let Some(report) = req.headers().get("x-pjevo-review") {
        accounts::authorize_preview(&app, report.to_str().unwrap_or_default(), &id, &link)?;
    } else {
        let d = app.get(&id)?;
        if ![
            Some(&d.audio.original),
            d.audio.lead.as_ref(),
            d.audio.backing.as_ref(),
            d.audio.instrumental.as_ref(),
            d.song.cover.as_ref(),
        ]
        .contains(&Some(&link))
            && !vocals::authorized(&app, &d, &file)
            && !feedback::preview_media(&app, &id, &link)?
        {
            return Err(ApiError::not_found());
        }
        if !matches!(ext, "jpg" | "jpeg" | "png" | "webp") {
            accounts::authorize(
                &app.conn.lock().unwrap(),
                &id,
                req.headers()
                    .get("x-pjevo-play")
                    .and_then(|v| v.to_str().ok()),
            )?;
        }
    }
    let folder = app.dir.join(&id);
    let path = folder.join(&file);
    if folder.is_symlink() || path.is_symlink() || !path.is_file() {
        return Err(ApiError::not_found());
    }
    // Check access before any restore. Recheck the file after the helper's atomic swap.
    if ext == "flac" {
        blob::hydrate(&id, &file).await.map_err(|_| {
            ApiError(
                StatusCode::SERVICE_UNAVAILABLE,
                "Audio temporarily unavailable".into(),
            )
        })?;
        if folder.is_symlink() || path.is_symlink() || !path.is_file() {
            return Err(ApiError::not_found());
        }
    }
    if !req.headers().contains_key(header::RANGE)
        || req.headers().contains_key("x-pjevo-review")
        || matches!(ext, "jpg" | "jpeg" | "png" | "webp")
    {
        return Ok(ServeFile::new(path).try_call(req).await?.map(Body::new));
    }

    // A repaired local recording can keep its URL. Only validate after
    // authorization and hydration, using finer precision than Last-Modified.
    let meta = tokio::fs::metadata(&path).await?;
    let modified = meta.modified()?.duration_since(std::time::UNIX_EPOCH)?;
    let etag = format!("\"{:x}-{:x}\"", meta.len(), modified.as_nanos());
    let cached = req
        .headers()
        .get(header::IF_NONE_MATCH)
        .and_then(|v| v.to_str().ok())
        .is_some_and(|tags| {
            tags.split(',')
                .map(str::trim)
                .any(|tag| tag == "*" || tag.strip_prefix("W/").unwrap_or(tag) == etag)
        });
    let mut response = if cached {
        StatusCode::NOT_MODIFIED.into_response()
    } else {
        if req.headers().contains_key(header::IF_NONE_MATCH) {
            req.headers_mut().remove(header::IF_MODIFIED_SINCE);
        }
        ServeFile::new(path).try_call(req).await?.map(Body::new)
    };
    if matches!(
        response.status(),
        StatusCode::PARTIAL_CONTENT | StatusCode::NOT_MODIFIED
    ) {
        let headers = response.headers_mut();
        headers.insert(header::ETAG, etag.parse()?);
        headers.insert(header::VARY, "Cookie, X-Pjevo-Review".parse()?);
        headers.insert(
            header::CACHE_CONTROL,
            "private, no-cache, must-revalidate".parse()?,
        );
    }
    Ok(response)
}

struct Upload(PathBuf);
impl Drop for Upload {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}
async fn import(State(app): State<App>, mut form: Multipart) -> Result<Json<Song>> {
    let staging = Upload(app.dir.join(format!(".upload-{}", uid())));
    tokio::fs::create_dir(&staging.0).await?;
    let (mut title, mut artist, mut file_title, mut request_id) = (None, None, None, None);
    use sha2::{Digest, Sha256};
    let (mut album, mut artists) = (None, Vec::new());
    let mut fingerprint = accounts::owner().map(|_| Sha256::new());
    let (mut link, mut catalog_id, mut catalog_source) = (None, None, None);
    while let Some(mut f) = form.next_field().await? {
        let field = f.name().unwrap_or("").to_string();
        match field.as_str() {
            "file" | "cover" => {
                let is_file = field == "file";
                let path = staging.0.join(if is_file { "source" } else { "artwork" });
                if is_file {
                    file_title = f
                        .file_name()
                        .and_then(|s| std::path::Path::new(s).file_stem())
                        .and_then(|s| s.to_str())
                        .map(str::to_string);
                }
                let mut dest = tokio::fs::File::create_new(path).await?;
                let mut len = 0usize;
                while let Some(chunk) = f.chunk().await? {
                    len += chunk.len();
                    if len
                        > if is_file {
                            150 * 1024 * 1024
                        } else {
                            8 * 1024 * 1024
                        }
                    {
                        return Err(ApiError::bad(
                            "Audio is limited to 150 MB and artwork to 8 MB",
                        ));
                    }
                    if is_file && let Some(hash) = &mut fingerprint {
                        hash.update(&chunk);
                    }
                    dest.write_all(&chunk).await?;
                }
                dest.flush().await?;
                if len == 0 {
                    return Err(ApiError::bad("The selected file is empty"));
                }
            }
            "title" | "artist" | "album" | "artists" | "requestId" | "catalogLink"
            | "catalogId" | "catalogSource" | "lyrics" => {
                let mut bytes = Vec::new();
                while let Some(chunk) = f.chunk().await? {
                    if bytes.len() + chunk.len()
                        > if field == "lyrics" {
                            1024 * 1024
                        } else if field == "artists" {
                            32 * 1024
                        } else {
                            1000
                        }
                    {
                        return Err(ApiError::bad("Song metadata or lyrics are too long"));
                    }
                    bytes.extend_from_slice(&chunk);
                }
                let s = String::from_utf8(bytes).context("Save the lyric file as UTF-8")?;
                match field.as_str() {
                    "title" => title = clean(Some(s)),
                    "artist" => artist = clean(Some(s)),
                    "album" => album = clean(Some(s)),
                    "artists" => artists = providers::clean_artists(&serde_json::from_str(&s)?),
                    "requestId" => request_id = clean(Some(s)),
                    "catalogLink" => link = Some(s),
                    "catalogId" => catalog_id = Some(s),
                    "catalogSource" => catalog_source = Some(s),
                    _ => {
                        if !s.trim().is_empty() {
                            if worker::parse_lrc(&s, 86400.).is_empty() {
                                return Err(ApiError::bad(
                                    "Use a timestamped LRC file, for example [00:01.00]First line",
                                ));
                            }
                            tokio::fs::write(staging.0.join("lyrics.lrc"), s).await?;
                        }
                    }
                }
            }
            _ => {}
        }
    }
    if !worker::has_audio_source(&staging.0) {
        return Err(ApiError::bad("Choose an audio file"));
    }
    let catalog_link = if link.is_some() || catalog_id.is_some() || catalog_source.is_some() {
        Some(recording(&app, link, catalog_id, catalog_source).await?)
    } else {
        None
    };
    let mut conn = app.conn.lock().unwrap();
    let c = conn.transaction()?;
    if let (Some(id), Some(owner)) = (&request_id, accounts::request_owner()) {
        accounts::require_visible(&c, &owner, id)?;
    }
    // Plain imports have no provider identifier. Fingerprint the stream once
    // to make repeated uploads (including a lost response) idempotent.
    let digest = fingerprint.map(|hash| format!("{:x}", hash.finalize()));
    if let Some(key) = &digest
        && catalog_link.is_none()
        && request_id.is_none()
    {
        use rusqlite::OptionalExtension;
        if let Some(id) = c
            .query_row(
                "SELECT song FROM uploaded_recordings WHERE digest=?",
                [key],
                |r| r.get::<_, String>(0),
            )
            .optional()?
        {
            let mut found = find(&c, &id)?.context("Song not found")?;
            if !matches!(found.song.status.as_str(), "requested" | "failed") {
                join_request(&c, &mut found.song)?;
                music::project(&c, &mut found.song)?;
                c.commit()?;
                return Ok(Json(visible_song(found.song)));
            }
            request_id = Some(id);
        }
    }
    // Catalog discovery has no side effects until audio is attached. Resolve
    // concurrent submissions under the same transaction as the credit hold.
    if let Some((id, _)) = &catalog_link {
        if request_id.is_some() {
            return Err(ApiError::bad("Choose a request or a catalog link"));
        }
        request_id = find_video(&c, id)?.map(|d| d.song.id);
    }
    let mut d = if let Some(id) = request_id {
        let mut d = find(&c, &id)?.context("Song not found")?;
        if catalog_link.is_some() && d.song.status == "processing" && accounts::owner().is_some() {
            accounts::personalize(&c, &mut d.song)?;
            if !d.song.requested_by_me {
                join_request(&c, &mut d.song)?;
                c.commit()?;
                return Ok(Json(visible_song(d.song)));
            }
        }
        if !matches!(d.song.status.as_str(), "requested" | "failed") {
            return Err(ApiError::bad(
                "This request is already being processed or ready",
            ));
        }
        if d.song.catalog_placeholder().as_ref() == Some(&d.song.title) {
            d.song.title.clear();
        }
        d.lyrics.clear();
        d.lyrics_draft = false;
        d.lyrics_edited = false;
        d.credit = None;
        d.transcription_model = None;
        d.repair_credit = None;
        d.part_fix = None; // A replacement upload is a different recording.
        d
    } else {
        let mut d = Details::fresh();
        if let Some((id, regular)) = catalog_link {
            d.song.external_id = Some(id);
            d.song.catalog_source = regular.then(|| "video".into());
        }
        d
    };
    if let Some(title) = title {
        d.song.title = title;
    }
    if d.song.title.is_empty() {
        d.song.title = clean(file_title).unwrap_or_else(|| "Untitled".into());
        fs::write(staging.0.join("use-title-tag"), [])?;
    }
    if let Some(album) = album {
        d.song.album = album;
    }
    if let Some(artist) = artist {
        if artist != d.song.artist {
            d.song.artists.clear();
        }
        d.song.artist = artist;
    }
    if !artists.is_empty() {
        d.song.artists = artists;
    }
    if d.song.artist.is_empty() {
        d.song.artist = "Unknown artist".into();
    }
    let first_request = d.song.status != "failed";
    accounts::request(&c, &d.song.id)?;
    let folder = app.dir.join(&d.song.id);
    c.execute("DELETE FROM acquisition WHERE id=?", [&d.song.id])?;
    let backup = Upload(app.dir.join(format!(".replaced-{}", uid())));
    if folder.exists() {
        fs::rename(&folder, &backup.0)?;
    }
    d.queue();
    if let Err(e) = fs::rename(&staging.0, &folder)
        .map_err(anyhow::Error::from)
        .and_then(|_| save(&c, &mut d))
        .and_then(|_| {
            accounts::remember_request(&c, &mut d.song)?;
            if first_request {
                accounts::allow_cancellation(&c, &d.song.id)?;
            }
            if let Some(key) = digest {
                c.execute("DELETE FROM uploaded_recordings WHERE song=?", [&d.song.id])?;
                c.execute(
                    "INSERT OR IGNORE INTO uploaded_recordings VALUES(?,?)",
                    [&key, &d.song.id],
                )?;
            }
            Ok(c.commit()?)
        })
    {
        if folder.exists() {
            let _ = fs::rename(&folder, &staging.0);
        }
        if backup.0.exists() {
            fs::rename(&backup.0, &folder)?;
        }
        return Err(e.into());
    }
    app.notify.notify_one();
    Ok(Json(visible_song(d.song)))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[tokio::test]
    async fn listening_counts_each_song_and_session_once_across_restarts() -> anyhow::Result<()> {
        let folder = Upload(env::temp_dir().join(uid()));
        let db = Library::open(&folder.0)?;
        for id in ["one", "two"] {
            let mut d = Details::fresh();
            d.song.id = id.into();
            d.song.duration = 10.;
            d.song.plays = 5;
            d.song.played_at = Some(42);
            d.ready();
            save(&db.conn.lock().unwrap(), &mut d)?;
        }
        let first = uuid::Uuid::new_v4();
        let session = first.to_string();
        let other = uid();
        let Json(initial) = details(State(db.clone()), Path("one".into()))
            .await
            .unwrap();
        assert_eq!(serde_json::to_value(initial)?["listenedMs"], 0);
        let Json(rows) = songs(State(db.clone())).await.unwrap();
        assert!(rows.iter().all(|r| r.song.listened_ms == Some(0)));
        let before = db.get("one")?;
        for elapsed in [15_000, 15_000, 2_500, 0] {
            let report = serde_json::from_value(json!({"session": session, "elapsedMs": elapsed}))?;
            let Json(response) = listening(State(db.clone()), Path("one".into()), Ok(Json(report)))
                .await
                .unwrap();
            assert_eq!(response, json!({"listenedMs": 15_000}));
        }
        assert_eq!(
            db.record_listening("one", &first.simple().to_string(), 18_000)?,
            18_000
        );
        assert_eq!(db.record_listening("two", &session, 90)?, 90);
        assert_eq!(db.record_listening("one", &other, 2_000)?, 20_000);
        assert_eq!(db.get("one")?, before);
        drop(db);

        let db = Library::open(&folder.0)?;
        assert_eq!(db.record_listening("one", &session, 5_000)?, 20_000);
        let Json(rows) = songs(State(db.clone())).await.unwrap();
        for row in rows {
            let expected = if row.song.id == "one" { 20_000 } else { 90 };
            assert_eq!(row.song.listened_ms, Some(expected));
            let Json(d) = details(State(db.clone()), Path(row.song.id)).await.unwrap();
            assert_eq!(d.song.plays, 5);
            assert_eq!(d.song.played_at, Some(42));
            assert_eq!(serde_json::to_value(d)?["listenedMs"], expected);
        }
        let Json(played_song) = played(State(db.clone()), Path("one".into())).await.unwrap();
        assert_eq!(played_song.plays, 6);
        assert_eq!(db.record_listening("one", &other, 2_100)?, 20_100);
        db.delete("one")?;
        assert_eq!(
            db.conn
                .lock()
                .unwrap()
                .query_row("SELECT COUNT(*) FROM listening", [], |r| r.get::<_, i64>(0))?,
            1
        );
        Ok(())
    }

    #[test]
    fn invalid_listening_reports_do_not_change_totals() -> anyhow::Result<()> {
        let folder = Upload(env::temp_dir().join(uid()));
        let db = Library::open(&folder.0)?;
        let session = uid();
        let mut d = Details::fresh();
        d.queue();
        save(&db.conn.lock().unwrap(), &mut d)?;
        assert!(db.record_listening(&d.song.id, &session, 1).is_err());
        assert!(db.record_listening("missing", &session, 1).is_err());
        d.ready();
        save(&db.conn.lock().unwrap(), &mut d)?;
        for value in [json!(-1), json!(1.5), json!("100"), Value::Null] {
            assert!(
                serde_json::from_value::<Listening>(
                    json!({"session": session, "elapsedMs": value})
                )
                .is_err()
            );
        }
        for invalid in ["", "not-a-session", "00000000-0000-0000-0000-000000000000"] {
            assert!(db.record_listening(&d.song.id, invalid, 1).is_err());
        }
        assert!(db.record_listening(&d.song.id, &session, u64::MAX).is_err());
        assert_eq!(db.record_listening(&d.song.id, &session, 1)?, 1);
        assert!(
            db.record_listening(&d.song.id, &uid(), (1 << 53) - 1)
                .is_err()
        );
        assert_eq!(
            db.details_with_listening(&d.song.id)?.song.listened_ms,
            Some(1)
        );
        Ok(())
    }
    #[tokio::test]
    async fn cancellation_rechecks_worker_claims_before_removing_audio() -> anyhow::Result<()> {
        let folder = Upload(env::temp_dir().join(uid()));
        let app = Library::open(&folder.0)?;
        let mut d = Details::fresh();
        d.queue();
        let id = d.song.id.clone();
        {
            let c = app.conn.lock().unwrap();
            save(&c, &mut d)?;
            accounts::allow_cancellation(&c, &id)?;
        }
        let Json(rows) = songs(State(app.clone())).await.unwrap();
        assert!(rows[0].song.can_cancel);
        let blocked = || {
            assert_eq!(
                app.cancel_request(&id, false).unwrap_err().0,
                StatusCode::CONFLICT
            )
        };
        app.timing.lock().unwrap().decoding_ahead(Some(id.clone()));
        blocked();
        app.timing.lock().unwrap().decoding_ahead(None);
        app.timing.lock().unwrap().matching_ahead = Some(id.clone());
        blocked();
        app.timing.lock().unwrap().matching_ahead = None;
        assert_eq!(app.claim_processing()?.as_ref(), Some(&id));
        assert_eq!(app.get(&id)?.song.stage, "Queued");
        blocked();
        drop(app);
        let app = Library::open(&folder.0)?;
        let Json(rows) = songs(State(app.clone())).await.unwrap();
        assert!(!rows[0].song.can_cancel);
        assert!(app.cancel_request(&id, false).is_err());
        assert!(app.get(&id).is_ok());
        Ok(())
    }
    #[tokio::test]
    async fn manual_priority_survives_restart_without_changing_library_order() -> anyhow::Result<()>
    {
        let folder = Upload(env::temp_dir().join(uid()));
        let db = Library::open(&folder.0)?;
        let ids = ["active", "first", "second", "third", "fourth"];
        for id in ids {
            let mut d = Details::fresh();
            d.song.id = id.into();
            d.song.created_at = 42; // Exercise the FIFO rowid tiebreaker.
            d.song.duration = 130.;
            d.queue();
            save(&db.conn.lock().unwrap(), &mut d)?;
        }
        assert_eq!(db.claim_processing()?.as_deref(), Some("active"));
        assert!(db.prioritize("active").is_err());
        assert!(db.prioritize("../song").is_err());
        assert!(db.prioritize("missing").is_err());
        for id in ["third", "fourth", "third"] {
            let Json(response) = prioritize(State(db.clone()), Path(id.into()))
                .await
                .unwrap();
            assert_eq!(response["ok"], true);
        }
        let Json(rows) = songs(State(db.clone())).await.unwrap();
        let view = serde_json::to_value(rows)?;
        for (i, (id, position)) in ids.iter().rev().zip([3, 2, 5, 4, 1]).enumerate() {
            let row = &view[i];
            assert_eq!(row["id"], *id);
            assert_eq!(row["processingPosition"], position);
            assert_eq!(row["canPrioritize"], position > 2);
            assert_eq!(row["createdAt"], 42);
            assert!(row.get("priority").is_none());
        }
        assert!(view[1]["etaSeconds"].as_u64() < view[0]["etaSeconds"].as_u64());
        db.change("active", |d| {
            d.ready();
            Ok(())
        })?;
        drop(db);
        let db = Library::open(&folder.0)?;
        assert!(db.prioritize("active").is_err());
        assert_eq!(db.next()?.as_deref(), Some("third"));
        db.change("third", |d| {
            d.song.status = "failed".into();
            Ok(())
        })?;
        assert!(db.prioritize("third").is_err());
        db.change("third", |d| {
            d.queue();
            Ok(())
        })?;
        for id in ["fourth", "first", "second", "third"] {
            assert_eq!(db.next()?.as_deref(), Some(id));
            db.change(id, |d| {
                d.ready();
                Ok(())
            })?;
        }
        assert!(db.next()?.is_none());
        Ok(())
    }

    #[test]
    fn a_promoted_transfer_or_decode_is_never_claimed_twice() -> anyhow::Result<()> {
        let folder = Upload(env::temp_dir().join(uid()));
        let db = Library::open(&folder.0)?;
        for id in ["waiting", "downloading", "decoding"] {
            let mut d = Details::fresh();
            d.song.id = id.into();
            d.queue();
            save(&db.conn.lock().unwrap(), &mut d)?;
        }
        {
            let mut timing = db.timing.lock().unwrap();
            timing
                .downloads
                .insert("downloading".into(), std::time::Instant::now());
            timing.decoding = Some("decoding".into());
        }
        db.prioritize("downloading")?;
        assert!(db.claim_processing()?.is_none());
        db.prioritize("decoding")?;
        assert!(db.claim_processing()?.is_none());
        db.timing.lock().unwrap().decoding = None;
        assert_eq!(db.claim_processing()?.as_deref(), Some("decoding"));
        assert!(db.claim_processing()?.is_none());
        assert!(db.prioritize("decoding").is_err());
        Ok(())
    }
    #[test]
    fn only_a_pending_authorized_download_can_hold_the_front_slot() -> anyhow::Result<()> {
        if crate::providers::run_with_service()? {
            return Ok(());
        }
        let folder = Upload(env::temp_dir().join(uid()));
        let db = Library::open(&folder.0)?;
        let mut d = Details::fresh();
        d.song.external_id = Some("testvideo00".into());
        d.queue();
        save(&db.conn.lock().unwrap(), &mut d)?;
        let id = d.song.id.as_str();
        // A missing source without retrieval permission needs an error,
        // otherwise a waiting job would hold the whole queue forever.
        assert_eq!(db.claim_processing()?.as_deref(), Some(id));
        db.timing.lock().unwrap().clear();
        db.conn
            .lock()
            .unwrap()
            .execute("INSERT INTO acquisition VALUES (?)", [id])?;
        assert_eq!(db.claim_processing()?.is_none(), !worker::offline());
        db.timing.lock().unwrap().clear();
        db.change(id, |song| {
            song.song.stage = "Retrieving audio".into();
            Ok(())
        })?;
        assert_eq!(db.claim_processing()?.as_deref(), Some(id));
        assert_eq!(db.get(id)?.song.stage, "Retrieving audio");
        Ok(())
    }
    #[test]
    fn source_is_attached_to_search_results_without_changing_popularity() {
        let payload = br#"[{"externalId":"abcdefghijk","title":"Clip","artist":"Artist","artists":["Artist",null," Guest "],"album":" Debut ","viewCount":123,"countKind":"views"},{"externalId":"bad/id","title":"Bad","artist":"Artist"}]"#;
        let regular = search_rows(payload, true).unwrap();
        assert_eq!(regular.len(), 1);
        assert_eq!(regular[0]["catalogSource"], "video");
        assert_eq!(regular[0]["viewCount"], 123);
        assert_eq!(regular[0]["album"], "Debut");
        assert_eq!(regular[0]["artists"], json!(["Artist", "Guest"]));
        assert_eq!(regular[0]["countKind"], "views");
        let music = search_rows(payload, false).unwrap();
        assert!(music[0].get("catalogSource").is_none());
        assert!(search_rows(b"{}", false).is_err());
    }

    #[tokio::test]
    async fn requesting_the_same_video_keeps_its_first_source_across_restarts() -> anyhow::Result<()>
    {
        let folder = Upload(env::temp_dir().join(uid()));
        for (id, regular_first) in [("abcdefghijk", true), ("lmnopqrstuv", false)] {
            let app = Library::open(&folder.0)?;
            let body = |regular| {
                Ok(Json(NewRequest {
                    url: None,
                    external_id: Some(id.to_string()),
                    catalog_source: Some(providers::surface(regular).to_owned()),
                    title: Some("Fixture".into()),
                    artist: None,
                    artists: Value::Null,
                    album: None,
                    duration: None,
                    acquire: false,
                }))
            };
            let first = request(State(app.clone()), body(regular_first))
                .await
                .unwrap()
                .0;
            drop(app);
            let app = Library::open(&folder.0)?;
            let again = request(State(app.clone()), body(!regular_first))
                .await
                .unwrap()
                .0;
            assert_eq!(first, again);
            assert_eq!(again.status, "requested");
            let serialized = serde_json::to_value(&again)?;
            if regular_first {
                assert_eq!(serialized["catalogSource"], "video");
                assert_eq!(
                    again.catalog_placeholder(),
                    Some(format!("Video catalog · {id}"))
                );
            } else {
                assert!(serialized.get("catalogSource").is_none());
                assert_eq!(
                    again.catalog_placeholder(),
                    Some(format!("Music catalog · {id}"))
                );
            }
            assert!(app.next()?.is_none());
        }
        Ok(())
    }
    #[test]
    fn timestamps() {
        let l = worker::parse_lrc(
            "[ar:test]\n[00:02.30][00:12]Hi\n[00:05]Yo\n[00:19]Late\n[offset:100]",
            16.,
        );
        assert_eq!(l.len(), 3);
        assert_eq!(l[0].end, 4.9);
        assert_eq!(l[2].start, 11.9);
        assert_eq!(l[2].end, 16.);
        assert!(check_lines(&l).is_ok());
    }
    #[test]
    fn startup() {
        let folder = Upload(env::temp_dir().join(uid()));
        let mut d = Details::fresh();
        let id = d.song.id.clone();
        let seed = folder.0.join("songs").join(&id);
        d.audio.original = format!("/media/{id}/original.flac");
        let store = || {
            fs::create_dir_all(&seed).unwrap();
            fs::write(seed.join("song.json"), serde_json::to_string(&d).unwrap()).unwrap();
        };
        store();
        let db = Library::open(&folder.0).unwrap();
        assert_eq!(db.get(&id).unwrap().song.status, "ready");
        db.change(&id, |x| {
            x.queue();
            Ok(())
        })
        .unwrap();
        drop(db);
        let db = Library::open(&folder.0).unwrap();
        assert_eq!(db.next().unwrap().as_ref(), Some(&id));
        db.change(&id, |x| {
            x.ready();
            Ok(())
        })
        .unwrap();
        db.delete(&id).unwrap();
        drop(db);
        store();
        let db = Library::open(&folder.0).unwrap();
        assert!(db.get(&id).is_err());
    }
}
