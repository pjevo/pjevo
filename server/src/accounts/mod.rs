//! The browser authenticates only to the orchestrator. Workers never handle
//! sessions or credits. The legacy, single-user desktop mode remains local.
mod auth;
mod ledger;
pub(crate) mod party;
mod profile;
mod reports;
#[cfg(test)]
mod tests;

use crate::{ApiError, Result, library::*};
use axum::{
    Json, RequestExt, Router,
    extract::{RawPathParams, Request, State},
    http::{StatusCode, header},
    middleware::Next,
    response::{IntoResponse, Response},
    routing::{get, post},
};
pub use ledger::{authorize, request};
pub(crate) use profile::requesters;
pub use profile::{personalize, remember_request, request_history, require_visible};
pub(crate) use reports::authorize_preview;
pub use reports::{report, verified};
use rusqlite::{Connection, OptionalExtension, params};
use serde::Deserialize;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};

fn now() -> i64 {
    crate::library::now() as i64
}

pub fn enabled() -> bool {
    public_origin().is_some() || std::env::var("PJEVO_ACCOUNTS").as_deref() == Ok("1")
}
pub fn public_origin() -> Option<String> {
    std::env::var("PJEVO_PUBLIC_ORIGIN").ok()
}
pub fn schema(c: &Connection) -> anyhow::Result<()> {
    let tx = c.unchecked_transaction()?;
    // Older development snapshots stored the funding split only in the ledger.
    if tx.table_exists(None, "credit_reservations")?
        && !tx
            .prepare("SELECT 1 FROM pragma_table_info('credit_reservations') WHERE name='period'")?
            .exists([])?
    {
        tx.execute_batch("DROP TRIGGER IF EXISTS credit_settle;
            ALTER TABLE credit_reservations ADD COLUMN period TEXT NOT NULL DEFAULT '';
            ALTER TABLE credit_reservations ADD COLUMN monthly INTEGER NOT NULL DEFAULT 0;
            ALTER TABLE credit_reservations ADD COLUMN earned INTEGER NOT NULL DEFAULT 0;
            ALTER TABLE credit_reservations ADD COLUMN purchased INTEGER NOT NULL DEFAULT 0;
            UPDATE credit_reservations AS r SET period=l.period,monthly=-l.monthly,earned=-l.earned,purchased=-l.purchased
            FROM credit_ledger AS l WHERE l.id='hold:'||r.id;")?;
    }
    let migrate_requests = !tx.table_exists(None, "pending_requests")?;
    tx.execute_batch(include_str!("schema.sql"))?;
    if !tx
        .prepare("SELECT 1 FROM pragma_table_info('personal_songs') WHERE name='requested'")?
        .exists([])?
    {
        tx.execute_batch(
            "ALTER TABLE personal_songs ADD COLUMN requested INTEGER NOT NULL DEFAULT 0;
             INSERT INTO personal_songs(owner,song,requested)
             SELECT DISTINCT owner,song,1 FROM credit_reservations
             WHERE kind='request' AND song IN (SELECT id FROM songs)
             ON CONFLICT(owner,song) DO UPDATE SET requested=1;",
        )?;
    }
    // Eligibility belongs to the job. Membership lives in personal_songs.
    if migrate_requests {
        tx.execute_batch(
            "INSERT INTO pending_requests(song)
                SELECT s.id FROM songs s
                WHERE json_extract(s.body,'$.status')='requested' OR
                     (json_extract(s.body,'$.status')='processing' AND json_extract(s.body,'$.stage')='Queued');",
        )?;
    }
    tx.commit()?;
    Ok(())
}
pub fn routes() -> Router<App> {
    if !enabled() {
        return Router::new();
    }
    Router::new()
        .route("/api/account/session", post(bootstrap))
        .route("/api/account", get(profile::details).post(profile::update))
        .route("/api/account/balance", get(wallet))
        .route(
            "/api/account/preferences",
            get(profile::read_preferences).post(profile::preferences),
        )
        .route("/api/account/export", get(profile::export))
        .route("/api/account/passkey/start", post(auth::start))
        .route("/api/account/passkey/finish", post(auth::finish))
        .route("/api/account/recover", post(auth::recover))
        .route("/api/account/security", post(auth::security))
        .route("/api/account/review", post(reports::review))
        .route("/api/account/review/{report}", get(reports::preview))
        .route("/api/playback", post(ledger::playback))
}

#[derive(Clone)]
struct User {
    id: String,
    session: String,
    registered: bool,
    verified: i64,
    origin: String,
    ip: String,
    device: String,
}
tokio::task_local! { static PRINCIPAL: User; }
fn current() -> Option<User> {
    PRINCIPAL.try_with(Clone::clone).ok()
}
fn user() -> Result<User> {
    current().ok_or_else(unauthorized)
}
pub fn owner() -> Option<String> {
    current().map(|u| u.id)
}
pub fn reviewer() -> bool {
    current().is_some_and(|me| me.reviewer())
}
// Both single-user desktop mode and authenticated reviewers see the full queue.
pub fn request_owner() -> Option<String> {
    current().filter(|me| !me.reviewer()).map(|me| me.id)
}
fn unauthorized() -> ApiError {
    ApiError(
        StatusCode::UNAUTHORIZED,
        "Session changed. Reload Pjevo to continue.".into(),
    )
}
fn forbidden() -> ApiError {
    ApiError(
        StatusCode::FORBIDDEN,
        "This action requires a library administrator.".into(),
    )
}
fn is_reviewer_id(id: &str) -> bool {
    std::env::var("PJEVO_REVIEWER_ID").as_deref() == Ok(id)
}
impl User {
    fn live(&self, c: &Connection) -> Result<()> {
        if !c
            .prepare_cached("SELECT 1 FROM sessions WHERE id=? AND owner=? AND expires>?")?
            .exists(params![self.session, self.id, now()])?
        {
            return Err(unauthorized());
        }
        Ok(())
    }
    fn reviewer(&self) -> bool {
        self.registered && is_reviewer_id(&self.id)
    }
    fn fresh(&self) -> Result<()> {
        if self.registered && now().saturating_sub(self.verified) > 300_000 {
            return Err(ApiError(
                StatusCode::FORBIDDEN,
                "Verify your passkey again to continue.".into(),
            ));
        }
        Ok(())
    }
}
pub fn admin() -> Result<()> {
    if current().is_some_and(|me| !me.reviewer()) {
        return Err(forbidden());
    }
    Ok(())
}
pub fn allow_cancellation(c: &Connection, song: &str) -> rusqlite::Result<()> {
    c.execute(
        "INSERT OR REPLACE INTO pending_requests(song) VALUES(?)",
        [song],
    )?;
    Ok(())
}

pub fn shared_request(c: &Connection, song: &str) -> rusqlite::Result<bool> {
    c.prepare_cached("SELECT 1 FROM personal_songs WHERE song=? AND requested=1 LIMIT 1 OFFSET 1")?
        .exists([song])
}

// Called with the library locked against new requests and worker claims.
// Return true only if the caller should remove the job and release its hold.
pub fn cancel_last_request(c: &mut Connection, song: &str, review: bool) -> Result<bool> {
    if !c
        .prepare_cached("SELECT 1 FROM pending_requests WHERE song=?")?
        .exists([song])?
    {
        return Err(ApiError::cannot_cancel());
    }
    let shared = shared_request(c, song)?;
    if let Some(me) = current() {
        me.live(c)?;
        let mine = c
            .prepare_cached(
                "SELECT 1 FROM personal_songs WHERE owner=? AND song=? AND requested=1",
            )?
            .exists(params![me.id, song])?;
        // Never reinterpret a replayed personal withdrawal as a reviewer action.
        if review {
            if !me.reviewer() || mine {
                return Err(forbidden());
            }
        } else if !mine {
            return Err(ApiError::not_found());
        } else if shared {
            let tx = c.transaction()?;
            tx.execute(
                "UPDATE personal_songs SET requested=0 WHERE owner=? AND song=?",
                params![me.id, song],
            )?;
            tx.execute(
                "UPDATE credit_reservations SET state='released',closed=1
                 WHERE owner=? AND song=? AND kind='request' AND state='held'",
                params![me.id, song],
            )?;
            tx.commit()?;
            return Ok(false);
        }
    }
    if shared {
        return Err(ApiError::cannot_cancel());
    }
    Ok(true)
}
pub(crate) fn digest(s: &str) -> String {
    format!("{:x}", Sha256::digest(s.as_bytes()))
}
fn limit(c: &Connection, key: &str, max: i64, ms: i64) -> Result<()> {
    let at = now();
    c.execute("DELETE FROM account_limits WHERE expires<=?", [at])?;
    let count: i64 = c.query_row(
        "INSERT INTO account_limits(key,count,expires) VALUES(?,1,?)
        ON CONFLICT(key) DO UPDATE SET count=count+1 RETURNING count",
        params![key, at + ms],
        |r| r.get(0),
    )?;
    if count > max {
        return Err(ApiError(
            StatusCode::TOO_MANY_REQUESTS,
            "Too many attempts. Try again later.".into(),
        ));
    }
    Ok(())
}

fn context(c: &Connection, req: &Request) -> Result<(User, Option<String>)> {
    let h = req.headers();
    let value = |k: &str| h.get(k).and_then(|v| v.to_str().ok()).unwrap_or_default();
    let origin = public_origin().unwrap_or_else(|| {
        if value("origin").is_empty() {
            format!("http://{}", value("host"))
        } else {
            value("origin").to_owned()
        }
    });
    let ip = crate::origin::client_ip(req);
    let device = value("user-agent").chars().take(150).collect::<String>();
    let token = value("cookie")
        .split(';')
        .find_map(|s| s.trim().strip_prefix(cookie_name()))
        .unwrap_or("");
    let row = c.query_row(
        "SELECT a.id,s.id,a.registered,s.verified FROM sessions s JOIN accounts a ON a.id=s.owner
         WHERE digest=? AND expires>?",
        params![digest(token), now()],
        |r| Ok(User {
            id: r.get(0)?,
            session: r.get(1)?,
            registered: r.get(2)?,
            verified: r.get(3)?,
            origin, ip: ip.clone(), device: device.clone(),
        }),
    ).optional()?;
    if req.uri().path() == "/api/account/session" && req.method() == "POST" {
        if let Some(me) = row {
            return Ok((me, None));
        }
        limit(c, &format!("guest:{ip}"), 60, 3600_000)?;
        let tx = c.unchecked_transaction()?;
        tx.execute("DELETE FROM sessions WHERE expires<=?", [now()])?;
        let id = uid();
        tx.execute(
            "INSERT INTO accounts(id,created) VALUES(?,?)",
            params![id, now()],
        )?;
        let mut me = User {
            id,
            session: String::new(),
            registered: false,
            verified: 0,
            origin: public_origin().unwrap_or_else(|| format!("http://{}", value("host"))),
            ip,
            device,
        };
        let cookie = rotate(&tx, &mut me, false)?;
        tx.commit()?;
        return Ok((me, Some(cookie)));
    }
    let me = row.ok_or_else(unauthorized)?;
    if (h.contains_key("x-pjevo-account") || (req.method() != "GET" && req.method() != "HEAD"))
        && value("x-pjevo-account") != me.id
    {
        return Err(unauthorized());
    }
    Ok((me, None))
}

pub async fn guard(State(app): State<App>, mut req: Request, next: Next) -> Result<Response> {
    let path = req.uri().path();
    if !enabled()
        || !(path.starts_with("/api/") || path.starts_with("/media/"))
        || path == "/api/health"
    {
        return Ok(next.run(req).await);
    }
    let (me, cookie) = context(&app.conn.lock().unwrap(), &req)?;
    if matches!(path, "/api/import" | "/api/requests") && req.method() == "POST" {
        limit(
            &app.conn.lock().unwrap(),
            &format!("submissions:{}", me.id),
            40,
            60_000,
        )?;
    }
    if (path.ends_with("/feedback/apply")
        || path.ends_with("/feedback/revert")
        || path.ends_with("/feedback/keep")
        || path.ends_with("/review") && path.starts_with("/api/songs/")
        || path.ends_with("/prioritize"))
        && !me.reviewer()
    {
        return Err(forbidden());
    }
    if !me.reviewer() && (path.starts_with("/api/songs/") || path.starts_with("/media/")) {
        let params = req
            .extract_parts::<RawPathParams>()
            .await
            .map_err(|_| ApiError::not_found())?;
        if let Some((_, id)) = params.iter().find(|(name, _)| *name == "id") {
            require_visible(&app.conn.lock().unwrap(), &me.id, id)?;
        }
    }
    let mut response = PRINCIPAL.scope(me, next.run(req)).await;
    if let Some(value) = cookie {
        response
            .headers_mut()
            .insert(header::SET_COOKIE, value.parse()?);
    }
    response
        .headers_mut()
        .entry(header::CACHE_CONTROL)
        .or_insert(header::HeaderValue::from_static("private, no-store"));
    Ok(response)
}
fn cookie_name() -> &'static str {
    if public_origin().is_some() {
        "__Host-pjevo="
    } else {
        "pjevo_session="
    }
}
fn rotate(c: &Connection, me: &mut User, verified: bool) -> Result<String> {
    let token = uid() + &uid();
    let secure = if public_origin().is_some() {
        "; Secure"
    } else {
        ""
    };
    let ttl = if me.registered { 30 } else { 180 } * 86400i64;
    let session = uid();
    if !me.session.is_empty() {
        c.execute("DELETE FROM sessions WHERE id=?", [&me.session])?;
        c.execute("UPDATE credit_reservations SET session=? WHERE session=? AND closed=0 AND kind='play' AND owner=?",params![session,me.session,me.id])?;
    }
    me.session = session;
    me.verified = if verified { now() } else { 0 };
    c.execute(
        "INSERT INTO sessions(id,owner,digest,device,expires,verified) VALUES(?,?,?,?,?,?)",
        params![
            me.session,
            me.id,
            digest(&token),
            me.device,
            now() + ttl * 1000,
            me.verified
        ],
    )?;
    Ok(format!(
        "{}{token}; Path=/; HttpOnly; SameSite=Strict; Max-Age={ttl}{secure}",
        cookie_name()
    ))
}
async fn bootstrap(State(app): State<App>) -> Result<Json<Value>> {
    let me = user()?;
    let mut c = app.conn.lock().unwrap();
    let tx = c.transaction()?;
    let data = profile::summary(&tx, &me)?;
    tx.commit()?;
    Ok(Json(data))
}
async fn wallet(State(app): State<App>) -> Result<Json<Value>> {
    let me = user()?;
    Ok(Json(ledger::balance(
        &app.conn.lock().unwrap(),
        &me.id,
        now(),
    )?))
}
