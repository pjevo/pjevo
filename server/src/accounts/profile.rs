use super::*;
use std::collections::BTreeMap;

pub fn personalize(c: &Connection, song: &mut Song) -> rusqlite::Result<()> {
    if let Some(id) = owner() {
        let (liked, played, plays, requested): (bool, Option<i64>, i64, bool) = c
            .prepare_cached(
                "SELECT liked,played,plays,requested FROM personal_songs WHERE owner=? AND song=?",
            )?
            .query_row(params![id, song.id], |r| {
                Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?))
            })
            .optional()?
            .unwrap_or_default();
        song.liked = liked;
        song.played_at = played.map(|v| v as u64);
        song.plays = plays as u64;
        song.requested_by_me = requested;
        if !requested && !reviewer() {
            song.completed_at = None;
        }
    }
    Ok(())
}
// Resolve current display names only for reviewers. The account ID
// distinguishes guests or members who use the same name.
pub(crate) fn requesters(
    c: &Connection,
    sql: &str,
) -> Result<Option<BTreeMap<String, Vec<Value>>>> {
    if !reviewer() {
        return Ok(None);
    }
    let mut q = c.prepare(sql)?;
    let mut rows = q.query([])?;
    let mut people = BTreeMap::<String, Vec<Value>>::new();
    while let Some(row) = rows.next()? {
        people.entry(row.get(0)?).or_default().push(json!({
            "id":row.get::<_,String>(1)?, "name":row.get::<_,String>(2)?
        }));
    }
    Ok(Some(people))
}
pub async fn request_history(State(app): State<App>) -> Result<Json<Value>> {
    let Json(repairs) = crate::feedback::list(State(app.clone())).await?;
    let c = app.conn.lock().unwrap();
    let mut q = c.prepare(
        "SELECT song FROM personal_songs WHERE owner=?1 AND requested=1
         UNION ALL SELECT id FROM songs WHERE ?1 IS NULL",
    )?;
    let songs = q
        .query_map([request_owner()], |r| r.get::<_, String>(0))?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    let mut result = json!({"songs":songs, "repairs":repairs});
    if let Some(people) = requesters(
        &c,
        "SELECT p.song,a.id,a.name FROM personal_songs p JOIN accounts a ON p.owner=a.id
         WHERE p.requested=1 ORDER BY p.song,a.id",
    )? {
        result["requesters"] = json!(people);
    }
    Ok(Json(result))
}
pub fn require_visible(c: &Connection, owner: &str, song: &str) -> Result<()> {
    if !c
        .prepare_cached(
            "SELECT 1 FROM songs WHERE id=?1 AND (json_extract(body,'$.status')='ready' OR EXISTS(
         SELECT 1 FROM personal_songs WHERE owner=?2 AND song=?1 AND requested=1))",
        )?
        .exists(params![song, owner])?
    {
        return Err(ApiError::not_found());
    }
    Ok(())
}
// Record submissions separately from billing, including saved requests and
// callers joining an existing job. Only annotate the response after save.
pub fn remember_request(c: &Connection, song: &mut Song) -> anyhow::Result<()> {
    if let Some(id) = owner() {
        c.execute(
            "INSERT INTO personal_songs(owner,song,requested) VALUES(?,?,1)
             ON CONFLICT(owner,song) DO UPDATE SET requested=1",
            params![id, song.id],
        )?;
        personalize(c, song)?;
    }
    Ok(())
}
pub(super) fn summary(c: &Connection, me: &User) -> Result<Value> {
    let (name, avatar): (String, String) = c.query_row(
        "SELECT name,avatar FROM accounts WHERE id=?",
        [&me.id],
        |r| Ok((r.get(0)?, r.get(1)?)),
    )?;
    let prefs = settings(c, &me.id)?;
    let balance = ledger::balance(c, &me.id, now())?;
    Ok(
        json!({"id":me.id,"registered":me.registered,"name":name,"avatar":avatar,"session":me.session,
        "reviewer":me.reviewer(),"balance":balance,"preferences":prefs,"verified":me.verified}),
    )
}
pub(super) fn rows(c: &Connection, sql: &str, id: impl rusqlite::ToSql) -> Result<Value> {
    let mut q = c.prepare(sql)?;
    let rows = q.query_map([id], |r| r.get::<_, String>(0))?;
    let mut values = vec![];
    for row in rows {
        values.push(serde_json::from_str::<Value>(&row?)?);
    }
    Ok(Value::Array(values))
}
fn data(c: &Connection, me: &User, export: bool) -> Result<Value> {
    let mut value = summary(c, me)?;
    value["keys"] = rows(
        c,
        "SELECT json_object('id',id,'created',created) FROM passkeys WHERE owner=? ORDER BY created",
        &me.id,
    )?;
    value["sessions"] = rows(
        c,
        "SELECT json_object('id',id,'device',device,'expires',expires) FROM sessions WHERE owner=? AND expires>unixepoch()*1000",
        &me.id,
    )?;
    value["ledger"]=rows(c,&format!("SELECT json_object('id',l.id,'at',l.at,'reason',l.reason,'title',json_extract(s.body,'$.title'),
        'monthly',monthly,'earned',earned,'purchased',purchased,'amount',monthly+earned+purchased,'period',period)
        FROM credit_ledger l LEFT JOIN songs s ON s.id=l.song WHERE owner=? ORDER BY l.rowid DESC {}",if export{""}else{"LIMIT 100"}),&me.id)?;
    value["reports"] = reports::list(c, &me.id, false)?;
    if me.reviewer() && !export {
        value["inbox"] = reports::list(c, &me.id, true)?;
    }
    if export {
        value["songs"] = rows(
            c,
            "SELECT json_object('song',song,'liked',liked,'played',played,'plays',plays,'requestedByMe',requested) FROM personal_songs WHERE owner=?",
            &me.id,
        )?;
        value["playlists"]=rows(c,"SELECT json_object('name',name,'songs',(SELECT json_group_array(song ORDER BY position)
            FROM playlist_songs WHERE playlist=p.id)) FROM playlists p JOIN user_playlists u ON u.playlist=p.id WHERE u.owner=?",&me.id)?;
    }
    Ok(value)
}
pub(super) async fn details(State(app): State<App>) -> Result<Json<Value>> {
    Ok(Json(data(&app.conn.lock().unwrap(), &user()?, false)?))
}
pub(super) async fn export(State(app): State<App>) -> Result<Json<Value>> {
    let me = user()?;
    me.fresh()?;
    Ok(Json(data(&app.conn.lock().unwrap(), &me, true)?))
}
#[derive(Deserialize)]
pub(super) struct Profile {
    name: String,
    avatar: String,
}
pub(super) async fn update(State(app): State<App>, Json(p): Json<Profile>) -> Result<Json<Value>> {
    let me = user()?;
    if !(1..=40).contains(&p.name.trim().chars().count())
        || p.name.chars().any(char::is_control)
        || !["🎤", "🎸", "🎹", "🎧", "🪩", "⭐"].contains(&p.avatar.as_str())
    {
        return Err(ApiError::bad(
            "Choose an avatar and a name up to 40 characters.",
        ));
    }
    let c = app.conn.lock().unwrap();
    c.execute(
        "UPDATE accounts SET name=?,avatar=? WHERE id=?",
        params![p.name.trim(), p.avatar, me.id],
    )?;
    Ok(Json(summary(&c, &me)?))
}

fn settings(c: &Connection, id: &str) -> Result<BTreeMap<String, String>> {
    let prefs = c
        .prepare("SELECT key,value FROM preferences WHERE owner=?")?
        .query_map([id], |r| {
            Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))
        })?
        .collect::<rusqlite::Result<BTreeMap<_, _>>>()?;
    Ok(prefs)
}
pub(super) async fn read_preferences(
    State(app): State<App>,
) -> Result<Json<BTreeMap<String, String>>> {
    Ok(Json(settings(&app.conn.lock().unwrap(), &user()?.id)?))
}
type Settings = BTreeMap<String, Option<String>>;
#[derive(Deserialize)]
pub(super) struct Patch {
    values: Settings,
    base: Settings,
}
fn setting(key: &str, raw: &str) -> bool {
    let Ok(value) = serde_json::from_str::<Value>(raw) else {
        return false;
    };
    match key {
        "queue" | "history" => value.as_array().is_some_and(|a| {
            a.len() <= if key == "queue" { 1000 } else { 10000 }
                && a.iter().all(|v| v.as_str().is_some_and(valid_id))
        }),
        "historyIndex" => value.is_null() || value.is_u64(),
        "current" | "started" => {
            value.is_null() || value.as_str().is_some_and(|v| v.is_empty() || valid_id(v))
        }
        "roster" => value.is_object() && raw.len() < 4096,
        "level.0" | "level.1" | "level.2" | "level.3" => value.is_number(),
        _ if key.strip_prefix("players.").is_some_and(valid_id) => {
            value.is_object() && raw.len() < 4096
        }
        _ if key.strip_prefix("latency.").is_some_and(valid_id) => value.is_number(),
        _ => false,
    }
}
pub(super) async fn preferences(
    State(app): State<App>,
    Json(p): Json<Patch>,
) -> Result<Json<Value>> {
    let me = user()?;
    let mut c = app.conn.lock().unwrap();
    let tx = c.transaction()?;
    me.live(&tx)?;
    let mut conflicts = Settings::new();
    for (key, value) in p.values {
        if value.as_ref().is_some_and(|v| !setting(&key, v)) {
            return Err(ApiError::bad("Invalid personal setting."));
        }
        let current: Option<String> = tx
            .query_row(
                "SELECT value FROM preferences WHERE owner=? AND key=?",
                params![me.id, key],
                |r| r.get(0),
            )
            .optional()?;
        if current == value {
            continue;
        }
        if current.as_ref() != p.base.get(&key).and_then(Option::as_ref) {
            conflicts.insert(key, current);
            continue;
        }
        if let Some(v) = value {
            tx.execute("INSERT INTO preferences VALUES(?,?,?) ON CONFLICT(owner,key) DO UPDATE SET value=excluded.value",params![me.id,key,v])?;
        } else {
            tx.execute(
                "DELETE FROM preferences WHERE owner=? AND key=?",
                params![me.id, key],
            )?;
        }
    }
    if tx.query_row(
        "SELECT coalesce(sum(length(value)),0) FROM preferences WHERE owner=?",
        [&me.id],
        |r| r.get::<_, i64>(0),
    )? > 1_500_000
    {
        return Err(ApiError::bad("Account settings are too large."));
    }
    tx.commit()?;
    Ok(Json(json!({"conflicts":conflicts})))
}

// Merge once while consuming a guest session. A guest allowance never
// contributes to the destination account's grant.
pub(super) fn merge(c: &Connection, guest: &User, id: &str) -> Result<()> {
    let old = &guest.id;
    ledger::close(c, &guest.session)?;
    // Both accounts may have requested the same running job. Keep the
    // member's hold and return the guest's earned credits before merging.
    c.execute(
        "UPDATE credit_reservations SET state='released',closed=1
         WHERE owner=? AND kind='request' AND state='held' AND song IN
         (SELECT song FROM credit_reservations WHERE owner=? AND kind='request' AND state='held')",
        [old, id],
    )?;
    let b = ledger::balance(c, old, now())?;
    let earned = b["earned"].as_i64().unwrap();
    if earned > 0 {
        c.execute("INSERT INTO credit_ledger(id,owner,at,period,reason,monthly,earned) VALUES(?,?,?,'','Guest rewards',0,?)",
            params![format!("merge:{old}"),id,now(),earned])?;
    }
    c.execute("INSERT INTO personal_songs(owner,song,liked,played,plays,requested)
        SELECT ?1,song,liked,played,plays,requested FROM personal_songs WHERE owner=?2
        ON CONFLICT(owner,song) DO UPDATE SET liked=max(liked,excluded.liked),plays=plays+excluded.plays,
        requested=max(requested,excluded.requested),
        played=nullif(max(coalesce(played,0),coalesce(excluded.played,0)),0)",[id,old])?;
    for key in ["queue", "history"] {
        let get = |owner: &str| -> Result<Vec<String>> {
            let raw: Option<String> = c
                .query_row(
                    "SELECT value FROM preferences WHERE owner=? AND key=?",
                    [owner, key],
                    |r| r.get(0),
                )
                .optional()?;
            Ok(serde_json::from_str(raw.as_deref().unwrap_or("[]"))?)
        };
        let mut saved = get(id)?;
        let extra = get(old)?;
        if extra.is_empty() {
            continue;
        }
        for song in extra {
            if key == "history" || !saved.contains(&song) {
                saved.push(song);
            }
        }
        if key == "queue" {
            saved.truncate(1000);
        } else if saved.len() > 10000 {
            saved.drain(..saved.len() - 10000);
        }
        c.execute(
            "INSERT OR REPLACE INTO preferences VALUES(?,?,?)",
            params![id, key, serde_json::to_string(&saved)?],
        )?;
    }
    c.execute(
        "UPDATE OR IGNORE preferences SET owner=? WHERE owner=?",
        [id, old],
    )?;
    c.execute("UPDATE user_playlists SET owner=? WHERE owner=?", [id, old])?;
    c.execute(
        "UPDATE pending_requests SET owner=? WHERE owner=?",
        [id, old],
    )?;
    c.execute(
        "UPDATE OR IGNORE issue_reports SET owner=? WHERE owner=?",
        [id, old],
    )?;
    // A held request may still fail. Keep the original reservation's split
    // for the settlement trigger without transferring the guest allowance.
    c.execute(
        "UPDATE credit_reservations SET owner=? WHERE owner=? AND kind='request' AND state='held'",
        [id, old],
    )?;
    c.execute(
        "UPDATE queue_events SET session=? WHERE session=?",
        [id, old],
    )?;
    erase(c, old)
}
pub(super) fn erase(c: &Connection, id: &str) -> Result<()> {
    c.execute("DELETE FROM processing_queues WHERE session=?", [id])?;
    c.execute("DELETE FROM queue_events WHERE session=?", [id])?;
    c.execute(
        "DELETE FROM playlists WHERE id IN (SELECT playlist FROM user_playlists WHERE owner=?)",
        [id],
    )?;
    c.execute(
        "UPDATE issue_reports SET reviewer=NULL WHERE reviewer=?",
        [id],
    )?;
    c.execute("UPDATE repairs SET body=json_set(body,'$.note','') WHERE id IN
        (SELECT repair FROM issue_reports i WHERE i.owner=? AND i.note<>'' AND i.note=json_extract(repairs.body,'$.note'))",[id])?;
    c.execute("DELETE FROM accounts WHERE id=?", [id])?;
    Ok(())
}
