use super::*;
use std::{
    collections::HashMap,
    sync::{LazyLock, Mutex},
};
use webauthn_rs::prelude::*;

enum Challenge {
    Register(PasskeyRegistration),
    Login(DiscoverableAuthentication),
}
// Single-use state is bound to the initiating browser, with at most one
// outstanding challenge per session. A restart simply cancels the prompt.
static CHALLENGES: LazyLock<Mutex<HashMap<String, (i64, String, Challenge)>>> =
    LazyLock::new(Default::default);

fn verifier(me: &User) -> Result<Webauthn> {
    let origin = Url::parse(&me.origin)?;
    let host = origin.host_str().ok_or_else(unauthorized)?;
    if host == "127.0.0.1" {
        return Err(ApiError::bad(
            "Open Pjevo at localhost instead of 127.0.0.1 to use passkeys.",
        ));
    }
    Ok(WebauthnBuilder::new(host, &origin)?
        .rp_name("Pjevo")
        .build()?)
}
#[derive(Deserialize)]
pub(super) struct Start {
    register: bool,
}
pub(super) async fn start(State(app): State<App>, Json(p): Json<Start>) -> Result<Json<Value>> {
    let me = user()?;
    let web = verifier(&me)?;
    let c = app.conn.lock().unwrap();
    limit(&c, &format!("passkey:{}", me.session), 15, 60_000)?;
    let (options, state) = if p.register {
        me.fresh()?;
        if !me.registered {
            limit(&c, &format!("register:{}", me.ip), 20, 3600_000)?;
        }
        let name: String = c.query_row("SELECT name FROM accounts WHERE id=?", [&me.id], |r| {
            r.get(0)
        })?;
        let mut query = c.prepare("SELECT credential FROM passkeys WHERE owner=?")?;
        let keys = query
            .query_map([&me.id], |r| r.get::<_, Vec<u8>>(0))?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        if keys.len() >= 12 {
            return Err(ApiError::bad("Remove an unused passkey first."));
        }
        let (options, state) = web.start_passkey_registration(
            Uuid::parse_str(&me.id)?,
            &format!("{} · {}", name, &me.id[..6]),
            &name,
            Some(keys.into_iter().map(Into::into).collect()),
        )?;
        let mut options = json!(options)["publicKey"].take();
        options["authenticatorSelection"]["residentKey"] = json!("required");
        options["authenticatorSelection"]["requireResidentKey"] = json!(true);
        (options, Challenge::Register(state))
    } else {
        let (options, state) = web.start_discoverable_authentication()?;
        (json!(options)["publicKey"].take(), Challenge::Login(state))
    };
    let mut pending = CHALLENGES.lock().unwrap();
    pending.retain(|_, (expires, _, _)| *expires > now());
    pending.insert(me.session, (now() + 180_000, me.origin, state));
    Ok(Json(options))
}
fn codes(c: &Connection, id: &str) -> Result<Vec<String>> {
    c.execute("DELETE FROM recovery_codes WHERE owner=?", [id])?;
    let mut result = vec![];
    for _ in 0..6 {
        let code = Uuid::new_v4().to_string();
        c.execute(
            "INSERT INTO recovery_codes VALUES(?,?)",
            params![digest(&code), id],
        )?;
        result.push(code);
    }
    Ok(result)
}
fn response(cookie: String, codes: Vec<String>) -> Response {
    ([(header::SET_COOKIE, cookie)], Json(json!({"codes":codes}))).into_response()
}
pub(super) async fn finish(State(app): State<App>, Json(data): Json<Value>) -> Result<Response> {
    let mut me = user()?;
    let (expires, origin, state) = CHALLENGES
        .lock()
        .unwrap()
        .remove(&me.session)
        .filter(|(at, _, _)| *at > now())
        .ok_or_else(|| ApiError::bad("Passkey prompt expired. Try again."))?;
    if expires <= now() || origin != me.origin {
        return Err(unauthorized());
    }
    let web = verifier(&me)?;
    let mut c = app.conn.lock().unwrap();
    let tx = c.transaction()?;
    me.live(&tx)?;
    party::wake(&app, &tx, &me.id)?;
    let mut recovery = vec![];
    match state {
        Challenge::Register(state) => {
            me.fresh()?;
            let key = web.finish_passkey_registration(&serde_json::from_value(data)?, &state)?;
            let raw: &[u8] = key.cred_id().as_ref();
            tx.execute(
                "INSERT INTO passkeys VALUES(?,?,?,?,?)",
                params![uid(), me.id, raw, serde_json::to_string(&key)?, now()],
            )?;
            if !me.registered {
                tx.execute("UPDATE accounts SET registered=1,name=CASE WHEN name='Guest' THEN 'Singer' ELSE name END WHERE id=?",[&me.id])?;
                me.registered = true;
                recovery = codes(&tx, &me.id)?;
            }
        }
        Challenge::Login(state) => {
            let credential = serde_json::from_value(data)?;
            let (id, raw) = web.identify_discoverable_authentication(&credential)?;
            let id = id.simple().to_string();
            let body: String = tx
                .query_row(
                    "SELECT body FROM passkeys WHERE owner=? AND credential=?",
                    params![id, raw],
                    |r| r.get(0),
                )
                .optional()?
                .ok_or_else(|| ApiError::bad("Unknown passkey."))?;
            let mut key: Passkey = serde_json::from_str(&body)?;
            let verified =
                web.finish_discoverable_authentication(&credential, state, &[(&key).into()])?;
            key.update_credential(&verified);
            tx.execute(
                "UPDATE passkeys SET body=? WHERE credential=?",
                params![serde_json::to_string(&key)?, raw],
            )?;
            sign_in(&tx, &mut me, id)?;
        }
    }
    let cookie = rotate(&tx, &mut me, true)?;
    ledger::balance(&tx, &me.id, now())?;
    tx.commit()?;
    Ok(response(cookie, recovery))
}
fn sign_in(c: &Connection, me: &mut User, id: String) -> Result<()> {
    if me.registered {
        if me.id != id {
            return Err(ApiError::bad("Use a passkey for this account."));
        }
    } else {
        profile::merge(c, me, &id)?;
        me.id = id;
        me.registered = true;
    }
    Ok(())
}
#[derive(Deserialize)]
pub(super) struct Recovery {
    code: String,
}
pub(super) async fn recover(State(app): State<App>, Json(p): Json<Recovery>) -> Result<Response> {
    let mut me = user()?;
    let mut c = app.conn.lock().unwrap();
    limit(&c, &format!("recover:{}", me.ip), 12, 900_000)?;
    let tx = c.transaction()?;
    me.live(&tx)?;
    party::wake(&app, &tx, &me.id)?;
    let id = tx
        .query_row(
            "DELETE FROM recovery_codes WHERE digest=? RETURNING owner",
            [digest(p.code.trim())],
            |r| r.get(0),
        )
        .optional()?
        .ok_or_else(|| ApiError::bad("Invalid or used recovery code."))?;
    sign_in(&tx, &mut me, id)?;
    let cookie = rotate(&tx, &mut me, true)?;
    tx.commit()?;
    Ok(response(cookie, vec![]))
}

#[derive(Deserialize)]
pub(super) struct Action {
    action: String,
    id: Option<String>,
}
pub(super) async fn security(State(app): State<App>, Json(p): Json<Action>) -> Result<Response> {
    let me = user()?;
    let mut c = app.conn.lock().unwrap();
    let tx = c.transaction()?;
    me.live(&tx)?;
    let mut recovery = vec![];
    if p.action != "logout" {
        me.fresh()?;
    }
    match p.action.as_str() {
        "codes" if me.registered => recovery = codes(&tx, &me.id)?,
        "remove" if me.registered => {
            let removed = tx.execute(
                "DELETE FROM passkeys WHERE owner=?1 AND id=?2
                 AND (SELECT count(*) FROM passkeys WHERE owner=?1)>1",
                params![me.id, p.id],
            )?;
            if removed == 0 {
                return Err(ApiError::bad("Keep at least one passkey."));
            }
        }
        "revoke" => {
            let session = p.id.ok_or_else(unauthorized)?;
            party::wake(&app, &tx, &me.id)?;
            if session == me.session
                || tx.execute(
                    "DELETE FROM sessions WHERE owner=? AND id=?",
                    params![me.id, session],
                )? != 1
            {
                return Err(unauthorized());
            }
            ledger::close(&tx, &session)?;
        }
        "logout" | "delete" => {
            party::wake(&app, &tx, &me.id)?;
            ledger::close(&tx, &me.session)?;
            tx.execute("DELETE FROM sessions WHERE id=?", [&me.session])?;
            if p.action == "delete" {
                profile::erase(&tx, &me.id)?;
            }
            tx.commit()?;
            let secure = if public_origin().is_some() {
                "; Secure"
            } else {
                ""
            };
            return Ok(response(
                format!(
                    "{}; Path=/; Max-Age=0; HttpOnly; SameSite=Strict{secure}",
                    cookie_name()
                ),
                vec![],
            ));
        }
        _ => return Err(ApiError::bad("Invalid account action")),
    }
    tx.commit()?;
    Ok(Json(json!({"codes":recovery})).into_response())
}
