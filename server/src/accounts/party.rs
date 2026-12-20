//! The creator sponsors party playback. Each device, including a guest,
//! gets its own session-scoped control token and media ticket.
use super::*;
use serde::Serialize;
use std::{collections::HashSet, time::Duration};

pub(super) const IDLE_MS: i64 = 30_000;
const ROOM_IDLE_MS: i64 = 120_000;

pub(crate) fn init(c: &Connection) -> rusqlite::Result<()> {
    c.execute_batch(include_str!("party.sql"))
}

#[derive(Deserialize)]
pub(crate) struct RequestBody {
    #[serde(default)]
    code: String,
    #[serde(default)]
    token: String,
    #[serde(flatten)]
    action: Action,
}

type Mix = [f64; 4];

#[derive(Deserialize)]
#[serde(
    tag = "action",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
enum Action {
    Clock,
    TvStart,
    TvPair {
        #[serde(default)]
        pair_id: String,
    },
    TvStatus(Receiver),
    TvCancel(Receiver),
    Create {
        name: String,
        queue: Vec<String>,
        mix: Mix,
        volume: f64,
        song: Option<String>,
        playing: bool,
        position: f64,
        play_id: Option<String>,
    },
    Join {
        name: String,
    },
    Resume {
        play_id: Option<String>,
    },
    Watch {
        revision: u32,
    },
    Leave,
    End,
    Main {
        device: String,
    },
    Output {
        device: String,
        output: String,
        #[serde(default, deserialize_with = "present")]
        previous_output: Option<String>,
        sound_ms: i16,
    },
    Timing {
        device: String,
        generation: u32,
        #[serde(default, deserialize_with = "present")]
        stage_output: Option<String>,
        #[serde(default)]
        initialize: bool,
        #[serde(flatten)]
        offsets: StageTiming,
    },
    SoundCheck {
        device: String,
        track_revision: u32,
        #[serde(default, deserialize_with = "present")]
        stage_output: Option<String>,
        #[serde(default)]
        cancel: bool,
        #[serde(default, deserialize_with = "present")]
        at: Option<i64>,
    },
    Phase {
        track_revision: u32,
        phase: f64,
    },
    Mix {
        mix: Mix,
        volume: f64,
    },
    Queue {
        queue: Vec<String>,
        queue_revision: u32,
    },
    Select {
        song: String,
        queue: Vec<String>,
        queue_revision: u32,
        track_revision: u32,
    },
    Transport {
        track_revision: u32,
        playing: bool,
        position: f64,
    },
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Receiver {
    #[serde(default)]
    pair_id: String,
    #[serde(default)]
    receiver: String,
}

// Omission and explicit null have different meanings for optional edits.
fn present<'de, T: Deserialize<'de>, D: serde::Deserializer<'de>>(
    d: D,
) -> std::result::Result<Option<T>, D::Error> {
    T::deserialize(d).map(Some)
}

#[derive(Clone, Copy, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct StageTiming {
    #[serde(
        default,
        deserialize_with = "present",
        skip_serializing_if = "Option::is_none"
    )]
    sound_ms: Option<i16>,
    #[serde(
        default,
        deserialize_with = "present",
        skip_serializing_if = "Option::is_none"
    )]
    lyrics_ms: Option<i16>,
}

impl StageTiming {
    fn is_empty(&self) -> bool {
        self.sound_ms.is_none() && self.lyrics_ms.is_none()
    }

    fn merge(&mut self, offsets: Self, initialize: bool) -> Result<bool> {
        check(!offsets.is_empty())?;
        let before = *self;
        // A late initialization from the stage must preserve remote edits.
        for (setting, value) in [
            (&mut self.sound_ms, offsets.sound_ms),
            (&mut self.lyrics_ms, offsets.lyrics_ms),
        ] {
            if let Some(ms) = value {
                check((-1500..=1500).contains(&ms))?;
                if !initialize || setting.is_none() {
                    *setting = Some(ms);
                }
            }
        }
        Ok(before != *self)
    }
}

// The server only coordinates a common speaker time. The microphone
// samples and the resulting correction stay on the requesting device.
#[derive(Serialize, Deserialize)]
struct SoundCheck {
    from: String,
    at: i64,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Room {
    #[serde(skip_serializing_if = "Option::is_none")]
    main_at: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    phase: Option<f64>,
    #[serde(default, skip_serializing_if = "StageTiming::is_empty")]
    stage_timing: StageTiming,
    #[serde(skip_serializing_if = "Option::is_none")]
    stage_output: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    sound_check: Option<SoundCheck>,
    queue: Vec<String>,
    queue_revision: u32,
    mix: Mix,
    volume: f64,
    track: Track,
}
#[derive(Serialize, Deserialize)]
struct Track {
    song: Option<String>,
    playing: bool,
    position: f64,
    at: i64,
    generation: u32,
    revision: u32,
}

fn invite() -> String {
    const ALPHABET: &[u8; 32] = b"ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
    // Use only random bytes, skipping the UUID version and variant.
    let bytes = uuid::Uuid::new_v4().into_bytes();
    [0, 1, 2, 3, 4, 5, 9, 10]
        .into_iter()
        .map(|i| ALPHABET[(bytes[i] & 31) as usize] as char)
        .collect()
}
fn check(ok: bool) -> Result<()> {
    if !ok {
        return Err(ApiError::bad("Invalid party settings"));
    }
    Ok(())
}
fn conflict() -> ApiError {
    ApiError(StatusCode::CONFLICT, "Party changed. Try again.".into())
}
fn fresh(expected: u32, actual: u32) -> Result<()> {
    if expected != actual {
        return Err(conflict());
    }
    Ok(())
}
fn valid_output(id: &str) -> bool {
    id.len() == 32 && id.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}
fn guard_output(expected: Option<&str>, room: &Room) -> Result<()> {
    if let Some(output) = expected {
        check(valid_output(output))?;
        if room.stage_output.as_deref() != Some(output) {
            return Err(conflict());
        }
    }
    Ok(())
}
fn validate_mix(mix: &Mix, volume: f64) -> Result<()> {
    check((0.0..=1.0).contains(&volume) && mix.iter().all(|n| (0.0..=100.0).contains(n)))
}
fn validate_queue(queue: &[String]) -> Result<()> {
    let mut ids = HashSet::new();
    check(queue.len() <= 1000 && queue.iter().all(|s| valid_id(s) && ids.insert(s)))
}
fn ready(c: &Connection, song: &str) -> Result<()> {
    // All ready songs, and only ready songs, are visible to every account.
    check(
        valid_id(song)
            && c.prepare_cached(
                "SELECT 1 FROM songs WHERE id=? AND json_extract(body,'$.status')='ready'",
            )?
            .exists([song])?,
    )
}

// Keep one seat for the sponsor. Refreshing a connected device reuses its
// seat, while a TV invitation checks capacity without reserving a seat.
fn check_capacity(
    c: &Connection,
    code: &str,
    host: &str,
    owner: &str,
    device: &str,
    at: i64,
) -> Result<()> {
    let (live, guests): (u32, u32) = c.query_row(
        "SELECT count(*), count(*) FILTER (WHERE s.owner!=?)
         FROM party_devices d LEFT JOIN sessions s ON s.id=d.session
         WHERE d.code=? AND d.active=1 AND d.id!=? AND d.touched>? AND (d.session='' OR s.expires>?)",
        params![host, code, device, at - IDLE_MS, at],
        |r| Ok((r.get(0)?, r.get(1)?)),
    )?;
    if live >= 12 || (owner != host && guests >= 11) {
        return Err(ApiError(StatusCode::CONFLICT, "Party is full".into()));
    }
    Ok(())
}

fn tv_start(c: &Connection, session: &str, at: i64) -> Result<Value> {
    c.execute("DELETE FROM tv_pairings WHERE expires<=?", [at])?;
    if c.prepare_cached("SELECT 1 FROM tv_pairings LIMIT 1 OFFSET 255")?
        .exists([])?
    {
        return Err(ApiError(
            StatusCode::TOO_MANY_REQUESTS,
            "Too many TV invitations".into(),
        ));
    }
    let pair_id = uid();
    let mut receiver = uid();
    while receiver == pair_id {
        receiver = uid();
    }
    let expires = at + 180_000;
    c.execute(
        "INSERT INTO tv_pairings(pair_id,receiver,session,expires) VALUES(?,?,?,?)",
        params![pair_id, receiver, session, expires],
    )?;
    Ok(json!({"pairId":pair_id,"receiver":receiver,"now":at,"expires":expires}))
}

// A scan or poll must not update any room, even if a phone is sleeping.
// Check the room's timeout and sponsorship without running the room sweep.
fn tv_host(c: &Connection, code: &str, at: i64) -> Result<String> {
    c.query_row(
        "SELECT r.host FROM party_rooms r JOIN party_devices d USING(code)
         LEFT JOIN sessions s ON s.id=d.session
         WHERE r.code=? AND (d.session='' OR s.expires>?) GROUP BY r.code
         HAVING max(d.touched)>? AND (r.host='' OR max(s.owner=r.host))",
        params![code, at, at - ROOM_IDLE_MS],
        |r| r.get(0),
    )
    .optional()?
    .ok_or_else(ApiError::not_found)
}

fn tv_pair(
    c: &Connection,
    p: &RequestBody,
    pair_id: &str,
    session: &str,
    at: i64,
) -> Result<Value> {
    // The phone may have gone to sleep while its camera was open. Check its
    // saved membership without reviving it or moving the stage. Only the TV
    // can retrieve the invite and perform a normal join.
    let tv_owner: String = c
        .query_row(
            "SELECT coalesce(s.owner,'') FROM party_devices d
             JOIN tv_pairings t ON t.pair_id=?1 LEFT JOIN sessions s ON s.id=t.session
             WHERE d.code=?2 AND d.token=?3 AND d.session=?4 AND t.code IS NULL
             AND t.expires>?5 AND (t.session='' OR s.expires>?5)",
            params![pair_id, p.code, p.token, session, at],
            |r| r.get(0),
        )
        .optional()?
        .ok_or_else(ApiError::not_found)?;
    let host = tv_host(c, &p.code, at)?;
    check_capacity(c, &p.code, &host, &tv_owner, "", at)?;
    c.execute(
        "UPDATE tv_pairings SET code=? WHERE pair_id=?",
        [&p.code, pair_id],
    )?;
    Ok(json!({"ok":true}))
}

impl Receiver {
    fn status(&self, c: &Connection, session: &str, at: i64, cancel: bool) -> Result<Value> {
        let sql = if cancel {
            "DELETE FROM tv_pairings WHERE pair_id=? AND receiver=? AND session=? AND expires>? RETURNING code"
        } else {
            "SELECT code FROM tv_pairings WHERE pair_id=? AND receiver=? AND session=? AND expires>?"
        };
        let code: Option<String> = c
            .prepare_cached(sql)?
            .query_row(params![self.pair_id, self.receiver, session, at], |r| {
                r.get(0)
            })
            .optional()?
            .ok_or_else(ApiError::not_found)?;
        Ok(if cancel {
            json!({"ok":true})
        } else if let Some(code) = code {
            tv_host(c, &code, at)?;
            json!({"now":at,"code":code})
        } else {
            json!({"now":at})
        })
    }
}

pub(crate) async fn handle(
    State(app): State<App>,
    body: crate::Incoming<RequestBody>,
) -> Result<Json<Value>> {
    let Json(p) = body.map_err(|_| ApiError::bad("Invalid party request"))?;
    if matches!(p.action, Action::Clock) {
        return Ok(Json(json!({"now":now()})));
    }
    let me = current();
    // Subscribe before checking the revision so an intervening update can't
    // be missed. Never sleep with the library locked.
    let mut changes = app.party_events.subscribe();
    let seen = now();
    let reply = apply(&app, me.as_ref(), &p, seen)?;
    if let Action::Watch { revision } = p.action
        && reply["room"]["revision"] == revision
    {
        drop(reply);
        let _ = tokio::time::timeout(Duration::from_secs(8), async {
            while let Ok(code) = changes.recv().await {
                if code == p.code {
                    break;
                }
            }
        })
        .await;
        return Ok(Json(apply(&app, me.as_ref(), &p, seen)?));
    }
    Ok(Json(reply))
}

fn apply(app: &App, me: Option<&User>, p: &RequestBody, seen: i64) -> Result<Value> {
    let mut c = app.conn.lock().unwrap();
    let at = now();
    if let Some(user) = me {
        user.live(&c)?;
    }
    let session = me.map_or("", |u| u.session.as_str());
    if matches!(p.action, Action::Create { .. } | Action::Join { .. }) {
        // Count failed guesses too, outside the room transaction.
        limit(
            &c,
            &format!("party:{}", me.map_or("local", |u| &u.ip)),
            40,
            60_000,
        )?;
    }
    if matches!(p.action, Action::TvStart | Action::TvPair { .. }) {
        let (key, max) = if matches!(p.action, Action::TvStart) {
            ("tvStart", 10)
        } else {
            ("tvPair", 30)
        };
        limit(
            &c,
            &format!("{key}:{}", me.map_or("local", |u| &u.id)),
            max,
            60_000,
        )?;
        if let Some(u) = me {
            limit(&c, &format!("tv:ip:{}", u.ip), 90, 60_000)?;
        }
    }
    match &p.action {
        Action::TvStart => return tv_start(&c, session, at),
        Action::TvPair { pair_id } => return tv_pair(&c, p, pair_id, session, at),
        Action::TvStatus(tv) => return tv.status(&c, session, at, false),
        Action::TvCancel(tv) => return tv.status(&c, session, at, true),
        _ => {}
    }
    expire(app, &c, at)?;
    let tx = c.transaction()?;
    let creating = matches!(p.action, Action::Create { .. });
    let code = if creating {
        if tx
            .prepare_cached("SELECT 1 FROM party_rooms LIMIT 1 OFFSET 255")?
            .exists([])?
        {
            return Err(ApiError(
                StatusCode::TOO_MANY_REQUESTS,
                "Too many parties".into(),
            ));
        }
        loop {
            let code = invite();
            if !tx
                .prepare_cached("SELECT 1 FROM party_rooms WHERE code=?")?
                .exists([&code])?
            {
                break code;
            }
        }
    } else {
        p.code.clone()
    };
    let joining = creating || matches!(p.action, Action::Join { .. });
    let device = if joining {
        uid()
    } else {
        // A delayed watch cannot reactivate a sleeping member or overwrite
        // a newer heartbeat. Only the original session can resume or leave.
        let allow_sleeping = matches!(
            p.action,
            Action::Resume { .. } | Action::Leave | Action::End
        );
        tx.query_row(
            "UPDATE party_devices SET touched=max(touched,?)
             WHERE code=? AND token=? AND session=? AND (active=1 OR ?) RETURNING id",
            params![seen, code, p.token, session, allow_sleeping],
            |r| r.get(0),
        )
        .optional()?
        .ok_or_else(ApiError::not_found)?
    };
    let (reply, changed) = match p.action {
        Action::Leave => {
            tx.execute("DELETE FROM party_devices WHERE id=?", [device])?;
            (json!({}), true)
        }
        Action::End => {
            let owner = me.map_or("", |u| u.id.as_str());
            if tx.execute(
                "DELETE FROM party_rooms WHERE code=? AND host=?",
                [&code, owner],
            )? == 0
            {
                return Err(ApiError(
                    StatusCode::FORBIDDEN,
                    "Only the host can end the party.".into(),
                ));
            }
            (json!({}), true)
        }
        _ => update(&tx, p, &code, &device, session, me, at)?,
    };
    tx.commit()?;
    if changed {
        let _ = app.party_events.send(code);
    }
    Ok(reply)
}

// All tabs may be asleep at once. Release idle media tickets and clean up
// abandoned rooms even when there are no watches to trigger expiry.
pub(crate) async fn worker(app: App) {
    loop {
        tokio::time::sleep(Duration::from_millis(IDLE_MS as u64)).await;
        if let Err(e) = expire(&app, &app.conn.lock().unwrap(), now()) {
            eprintln!("Party cleanup failed: {}", e.1);
        }
    }
}

pub(super) fn expire(app: &App, c: &Connection, at: i64) -> Result<()> {
    c.execute("DELETE FROM tv_pairings WHERE expires<=?", [at])?;
    for (sql, cutoff) in [
        (
            "DELETE FROM party_devices WHERE session!='' AND NOT EXISTS(
            SELECT 1 FROM sessions WHERE id=party_devices.session AND expires>?) RETURNING code",
            at,
        ),
        (
            "DELETE FROM party_rooms WHERE NOT EXISTS(
            SELECT 1 FROM party_devices WHERE code=party_rooms.code AND touched>?) RETURNING code",
            at - ROOM_IDLE_MS,
        ),
        (
            "UPDATE party_devices SET active=0 WHERE active=1 AND touched<=? RETURNING code",
            at - IDLE_MS,
        ),
    ] {
        for code in c.prepare_cached(sql)?.query_map([cutoff], |r| r.get(0))? {
            let _ = app.party_events.send(code?);
        }
    }
    Ok(())
}

// Session rotation and sign-out remove devices through a trigger. Wake
// their rooms before releasing the library lock so watches revalidate.
pub(super) fn wake(app: &App, c: &Connection, owner: &str) -> Result<()> {
    let mut rooms = c.prepare_cached(
        "SELECT DISTINCT code FROM party_devices d JOIN sessions s ON s.id=d.session WHERE s.owner=?",
    )?;
    for code in rooms.query_map([owner], |r| r.get(0))? {
        let _ = app.party_events.send(code?);
    }
    Ok(())
}

fn check_credit(c: &Connection, host: &str, at: i64) -> Result<()> {
    if !host.is_empty() {
        let b = ledger::balance(c, host, at)?;
        if b["unlimited"] != true && b["available"].as_i64().unwrap() < 1 {
            return Err(ApiError(
                StatusCode::PAYMENT_REQUIRED,
                "The party host needs a credit to play this song.".into(),
            ));
        }
    }
    Ok(())
}

fn update(
    c: &Connection,
    p: &RequestBody,
    code: &str,
    device: &str,
    session: &str,
    me: Option<&User>,
    at: i64,
) -> Result<(Value, bool)> {
    let action = &p.action;
    let owner = me.map_or("", |u| u.id.as_str());
    let (mut revision, mut main, mut room, host) = match action {
        Action::Create {
            queue,
            mix,
            volume,
            song,
            playing,
            position,
            ..
        } => {
            validate_mix(mix, *volume)?;
            validate_queue(queue)?;
            check((0.0..=86400.0).contains(position) && (!playing || song.is_some()))?;
            if let Some(song) = song {
                ready(c, song)?;
            }
            c.execute(
                "INSERT INTO party_rooms(code,host,body) VALUES(?,?,'')",
                [code, owner],
            )?;
            (
                0,
                device.to_owned(),
                Room {
                    main_at: None,
                    phase: None,
                    stage_timing: StageTiming::default(),
                    stage_output: None,
                    sound_check: None,
                    queue: queue.clone(),
                    queue_revision: 1,
                    mix: *mix,
                    volume: *volume,
                    track: Track {
                        song: song.clone(),
                        playing: *playing,
                        position: *position,
                        at,
                        generation: 1,
                        revision: 1,
                    },
                },
                owner.to_owned(),
            )
        }
        _ => {
            let (revision, main, body, host): (u32, String, String, String) = c
                .query_row(
                    "SELECT revision,coalesce(main,?),body,host FROM party_rooms WHERE code=?",
                    [device, code],
                    |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
                )
                .optional()?
                .ok_or_else(ApiError::not_found)?;
            (revision, main, serde_json::from_str(&body)?, host)
        }
    };
    let mut reply = json!({"self":device});
    let mut changed = true;
    if room.sound_check.as_ref().is_some_and(|s| s.at + 4500 <= at) {
        room.sound_check = None;
    }
    if matches!(action, Action::Join { .. } | Action::Resume { .. }) {
        check_capacity(c, code, &host, owner, device, at)?;
    }
    match action {
        Action::Create { name, .. } | Action::Join { name } => {
            let name = name.trim();
            check((1..=40).contains(&name.chars().count()) && !name.chars().any(char::is_control))?;
            let token = uid() + &uid();
            c.execute(
                "INSERT INTO party_devices(id,code,session,token,name,touched) VALUES(?,?,?,?,?,?)",
                params![device, code, session, token, name, at],
            )?;
            reply["token"] = json!(token);
            if let Action::Create {
                play_id: Some(id), ..
            } = action
            {
                adopt(
                    c,
                    me.ok_or_else(conflict)?,
                    code,
                    device,
                    id,
                    room.track.song.as_deref().ok_or_else(conflict)?,
                )?;
            }
        }
        Action::Resume { play_id } => {
            changed = c.execute(
                "UPDATE party_devices SET active=1 WHERE id=? AND active=0",
                [device],
            )? == 1;
            reply["token"] = json!(p.token);
            if changed {
                reply["inactive"] = json!(true);
            }
            // A retry after a lost resume reply finds an active device,
            // even though its old ticket expired while it slept.
            if let Some(ticket) = play_id
                && !c
                    .prepare_cached(
                        "SELECT 1 FROM party_turns WHERE device=? AND ticket=? AND touched>=?",
                    )?
                    .exists(params![device, ticket, at - ledger::PLAY_LEASE_MS])?
            {
                reply["needsTicket"] = json!(true);
            }
        }
        Action::Main { device } => {
            check(
                c.prepare_cached("SELECT 1 FROM party_devices WHERE id=? AND code=? AND active=1")?
                    .exists(params![device, code])?,
            )?;
            if main != *device {
                room.stage_timing = StageTiming::default();
                room.stage_output = None;
                room.sound_check = None;
                main.clone_from(device);
            }
            room.main_at = Some(at + 180);
        }
        Action::Output {
            device: target,
            output,
            previous_output,
            sound_ms,
        } => {
            if main != *target {
                return Err(conflict());
            }
            if main != device {
                return Err(ApiError(
                    StatusCode::FORBIDDEN,
                    "Only the main stage can register its output.".into(),
                ));
            }
            check(valid_output(output) && previous_output.as_deref().is_none_or(valid_output))?;
            check((-1500..=1500).contains(sound_ms))?;
            changed = room.stage_output.as_ref() != Some(output);
            if changed {
                if room.stage_output != *previous_output {
                    return Err(conflict());
                }
                // Preserve a phone edit that reached a new stage first, but
                // never carry one speaker's correction over to the next.
                if room.stage_output.is_some() || room.stage_timing.sound_ms.is_none() {
                    room.stage_timing.sound_ms = Some(*sound_ms);
                }
                room.stage_output = Some(output.clone());
                room.sound_check = None;
            }
        }
        Action::Timing {
            device: target,
            generation,
            stage_output,
            initialize,
            offsets,
        } => {
            guard_output(stage_output.as_deref(), &room)?;
            if main != *target || room.track.generation != *generation {
                return Err(conflict());
            }
            if *initialize && main != device {
                return Err(ApiError(
                    StatusCode::FORBIDDEN,
                    "Only the main stage can initialize timing.".into(),
                ));
            }
            check(offsets.lyrics_ms.is_none() || room.track.song.is_some())?;
            let before = room.stage_timing.sound_ms;
            changed = room.stage_timing.merge(*offsets, *initialize)?;
            if room.stage_timing.sound_ms != before {
                room.sound_check = None;
            }
        }
        Action::SoundCheck {
            device: target,
            track_revision,
            stage_output,
            cancel,
            at: expected,
        } => {
            guard_output(stage_output.as_deref(), &room)?;
            check(*cancel || expected.is_none())?;
            // Unconditional cleanup is idempotent. Completing a measurement
            // with its timestamp requires the exact check to still be live.
            if *cancel && expected.is_none() && room.sound_check.is_none() {
                changed = false;
            } else {
                fresh(*track_revision, room.track.revision)?;
                if main != *target
                    || device == main
                    || room.track.playing
                    || room.track.song.is_none()
                {
                    return Err(conflict());
                }
                match (&room.sound_check, *cancel) {
                    (Some(s), true) if s.from == device && expected.is_none_or(|t| t == s.at) => {
                        room.sound_check = None;
                    }
                    (None, false) => {
                        // Keep invite codes out of the persistent rate limiter.
                        limit(c, &format!("soundCheck:{}", digest(code)), 10, 60_000)?;
                        room.sound_check = Some(SoundCheck {
                            from: device.to_owned(),
                            at: at + 2800,
                        });
                    }
                    _ => return Err(conflict()),
                }
            }
        }
        Action::Phase {
            track_revision,
            phase,
        } => {
            if main != device {
                return Err(ApiError(
                    StatusCode::FORBIDDEN,
                    "Only the main stage can sync timing.".into(),
                ));
            }
            fresh(*track_revision, room.track.revision)?;
            if !room.track.playing {
                return Err(conflict());
            }
            check(phase.abs() <= 86400.0)?;
            room.phase = Some(*phase);
        }
        Action::Mix { mix, volume } => {
            validate_mix(mix, *volume)?;
            room.mix = *mix;
            room.volume = *volume;
        }
        Action::Queue {
            queue,
            queue_revision,
        }
        | Action::Select {
            queue,
            queue_revision,
            ..
        } => {
            fresh(*queue_revision, room.queue_revision)?;
            validate_queue(queue)?;
            if let Action::Select {
                song,
                track_revision,
                ..
            } = action
            {
                fresh(*track_revision, room.track.revision)?;
                ready(c, song)?;
                c.execute(
                    "DELETE FROM party_turns WHERE device IN (SELECT id FROM party_devices WHERE code=?)",
                    [code],
                )?;
                c.execute("UPDATE party_rooms SET lease=NULL WHERE code=?", [code])?;
                // This transaction also rolls back the queue and previous
                // tickets if the host cannot pay for another performance.
                check_credit(c, &host, at)?;
                room.phase = None;
                room.stage_timing.lyrics_ms = None;
                room.sound_check = None;
                room.track = Track {
                    song: Some(song.clone()),
                    playing: true,
                    position: 0.0,
                    at: at + 350,
                    generation: room.track.generation + 1,
                    revision: room.track.revision + 1,
                };
            }
            room.queue.clone_from(queue);
            room.queue_revision += 1;
        }
        Action::Transport {
            track_revision,
            playing,
            position,
        } => {
            fresh(*track_revision, room.track.revision)?;
            check(room.track.song.is_some() && (0.0..=86400.0).contains(position))?;
            if *playing
                && !c
                    .prepare_cached("SELECT 1 FROM party_rooms WHERE code=? AND lease IS NOT NULL")?
                    .exists([code])?
            {
                check_credit(c, &host, at)?;
            }
            room.phase = None;
            room.sound_check = None;
            room.track.playing = *playing;
            room.track.position = *position;
            room.track.at = if *playing { at + 180 } else { at };
            room.track.revision += 1;
        }
        Action::Watch { .. } => changed = false,
        Action::Clock
        | Action::Leave
        | Action::End
        | Action::TvStart
        | Action::TvPair { .. }
        | Action::TvStatus(_)
        | Action::TvCancel(_) => unreachable!(),
    }
    if changed {
        revision += 1;
        c.execute(
            "UPDATE party_rooms SET revision=?,main=?,body=? WHERE code=?",
            params![revision, main, serde_json::to_string(&room)?, code],
        )?;
    }
    let devices = c
        .prepare_cached(
            "SELECT id,name FROM party_devices WHERE code=? AND active=1 ORDER BY rowid",
        )?
        .query_map([code], |r| {
            Ok(json!({"id":r.get::<_,String>(0)?,"name":r.get::<_,String>(1)?}))
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    let mut state = serde_json::to_value(room)?;
    state["devices"] = Value::Array(devices);
    state["main"] = json!(main);
    state["isHost"] = json!(owner == host);
    state["code"] = json!(code);
    state["revision"] = json!(revision);
    reply["room"] = state;
    reply["now"] = json!(now());
    Ok((reply, changed))
}

// An existing solo turn can become the first party ticket without restarting
// playback or resetting its elapsed time. The previous session check is
// replaced atomically by the device ticket check in the same transaction.
fn adopt(
    c: &Connection,
    me: &User,
    code: &str,
    device: &str,
    ticket: &str,
    song: &str,
) -> Result<()> {
    if c.execute(
        "UPDATE credit_reservations SET session=NULL WHERE id=? AND owner=? AND session=?
            AND song=? AND kind='play' AND closed=0",
        params![ticket, me.id, me.session, song],
    )? != 1
    {
        return Err(conflict());
    }
    c.execute(
        "UPDATE party_rooms SET lease=? WHERE code=?",
        [ticket, code],
    )?;
    c.execute(
        "INSERT INTO party_turns(ticket,device,lease,touched) VALUES(?1,?2,?1,?3)",
        params![ticket, device, now()],
    )?;
    Ok(())
}

#[derive(Deserialize)]
pub(super) struct Grant {
    code: String,
    token: String,
    generation: Option<u32>,
}

impl Grant {
    pub(super) fn play(&self, c: &Connection, me: &User, mut p: ledger::Play) -> Result<Value> {
        let finish = matches!(p.action.as_str(), "end" | "cancel");
        // A late finish after select or leave must not settle the next play.
        let stale = || {
            if finish {
                Ok(json!({"closed":true}))
            } else {
                Err(conflict())
            }
        };
        let grant: Option<(String, String, Option<String>)> = c
            .query_row(
                "SELECT d.id,r.host,r.lease FROM party_devices d JOIN party_rooms r USING(code)
             WHERE d.code=? AND d.token=? AND d.session=? AND d.active=1 AND d.touched>?
             AND json_extract(r.body,'$.track.song')=?
             AND (?6 IS NULL OR json_extract(r.body,'$.track.generation')=?6)",
                params![
                    self.code,
                    self.token,
                    me.session,
                    now() - IDLE_MS,
                    p.song,
                    self.generation
                ],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )
            .optional()?;
        let Some((device, host, lease)) = grant else {
            return stale();
        };
        let ticket = p.id;
        // The server selects the one reservation for this room and song,
        // even if the guest TV starts playing before the creator does.
        if p.action == "start" {
            p.id = match lease {
                Some(id) => id,
                None => {
                    let id = uid();
                    c.execute(
                        "UPDATE party_rooms SET lease=? WHERE code=?",
                        params![id, self.code],
                    )?;
                    id
                }
            };
            if c.execute(
                "INSERT OR IGNORE INTO party_turns(ticket,device,lease,touched) VALUES(?,?,?,?)
                 ON CONFLICT(device) DO UPDATE SET ticket=excluded.ticket,touched=excluded.touched",
                params![ticket, device, p.id, now()],
            )? != 1
            {
                return Err(conflict());
            }
        } else {
            let Some(id) = c.query_row(
                "UPDATE party_turns SET touched=? WHERE device=? AND ticket=? AND lease=? RETURNING lease",
                params![now(), device, ticket, lease],
                |r| r.get(0),
            ).optional()? else {
                return stale();
            };
            p.id = id;
        }
        ledger::record(c, &host, None, &p)?;
        if finish {
            c.execute("DELETE FROM party_turns WHERE ticket=?", [ticket])?;
        }
        ledger::balance(c, &me.id, now())
    }
}
