use super::*;

pub(super) const PLAY_LEASE_MS: i64 = 45_000;

// Use SQLite's UTC calendar for both renewal and expiry, including leap years.
pub(super) fn balance(c: &Connection, owner: &str, at: i64) -> Result<Value> {
    let (period, registered, reset): (String, bool, i64) = c.query_row(
        "SELECT strftime('%Y-%m',?2/1000,'unixepoch')||':'||registered,
         registered,
         unixepoch(?2/1000,'unixepoch','start of month','+1 month')*1000 FROM accounts WHERE id=?1",
        params![owner, at],
        |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
    )?;
    let allowance: i64 = if registered { 100 } else { 5 };
    c.execute(
        "INSERT OR IGNORE INTO credit_ledger(id,owner,at,period,reason,monthly,earned)
        VALUES(?,?,?,?,'Monthly credits',?,0)",
        params![
            format!("grant:{owner}:{period}"),
            owner,
            at,
            period,
            allowance
        ],
    )?;
    c.execute(
        "UPDATE credit_reservations SET state='released',closed=1 WHERE owner=? AND kind='play'
        AND state='held' AND touched<?",
        params![owner, at.saturating_sub(120_000)],
    )?;
    let (monthly, earned, purchased): (i64, i64, i64) = c.query_row(
        "SELECT sum(CASE WHEN period=? THEN monthly ELSE 0 END), sum(earned), sum(purchased)
         FROM credit_ledger WHERE owner=?",
        params![period, owner],
        |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
    )?;
    let reserved: i64 = c.query_row(
        "SELECT COALESCE(sum(monthly+earned+purchased),0)
        FROM credit_reservations WHERE owner=? AND state='held'",
        [owner],
        |r| r.get(0),
    )?;
    let rewards: i64 = c.query_row(
        "SELECT count(*) FROM issue_reports WHERE owner=? AND status='approved'",
        [owner],
        |r| r.get(0),
    )?;
    let unlimited = registered && is_reviewer_id(owner);
    Ok(
        json!({"unlimited":unlimited,"period":period,"allowance":allowance,"reset":reset,"monthly":monthly,"earned":earned,
        "purchased":purchased,"available":monthly+earned+purchased,"reserved":reserved,"rewards":rewards}),
    )
}

// Called only inside the same write transaction as the play or acquisition.
fn reserve(
    c: &Connection,
    owner: &str,
    session: Option<&str>,
    kind: &str,
    id: &str,
    song: &str,
) -> Result<()> {
    let at = now();
    let b = balance(c, owner, at)?;
    // Keep the normal playback lease, history and request ownership. A
    // reviewer reserves zero from every bucket, even with an empty wallet.
    let cost = if b["unlimited"] == true {
        0
    } else if kind == "play" {
        1
    } else {
        10
    };
    if b["available"].as_i64().unwrap() < cost {
        return Err(ApiError(
            StatusCode::PAYMENT_REQUIRED,
            format!(
                "You need {cost} credit{} to {} this song.",
                if cost == 1 { "" } else { "s" },
                kind
            ),
        ));
    }
    let monthly = cost.min(b["monthly"].as_i64().unwrap());
    let earned = (cost - monthly).min(b["earned"].as_i64().unwrap());
    c.execute("INSERT INTO credit_reservations(id,owner,kind,song,created,touched,session,period,monthly,earned,purchased)
        VALUES(?1,?2,?3,?4,?5,?5,?6,?7,?8,?9,?10)",params![id,owner,kind,song,at,session,b["period"].as_str(),monthly,earned,cost-monthly-earned])?;
    Ok(())
}

pub fn request(c: &Connection, song: &str) -> Result<()> {
    if let Some(me) = current() {
        me.live(c)?;
        if c.prepare_cached(
            "SELECT 1 FROM credit_reservations WHERE song=? AND owner=? AND kind='request' AND state='held'",
        )?.exists(params![song, me.id])? {
            return Ok(());
        }
        limit(c, &format!("request:{}", me.id), 30, 60_000)?;
        reserve(c, &me.id, Some(&me.session), "request", &uid(), song)?;
    }
    Ok(())
}

pub(super) fn close(c: &Connection, session: &str) -> rusqlite::Result<usize> {
    // On guest sign-in, return any unused party credit before transferring
    // earned rewards to the member. A guest has only this one session.
    c.execute("DELETE FROM party_devices WHERE session=?", [session])?;
    c.execute("UPDATE credit_reservations SET closed=1,state=CASE state WHEN 'held' THEN 'released' ELSE state END
        WHERE kind='play' AND session=? AND closed=0",[session])
}

#[derive(Deserialize)]
pub(super) struct Play {
    pub(super) id: String,
    pub(super) song: String,
    pub(super) action: String,
    #[serde(default)]
    elapsed: i64,
    previous: Option<String>,
    party: Option<party::Grant>,
}
pub(super) async fn playback(State(app): State<App>, Json(p): Json<Play>) -> Result<Json<Value>> {
    let me = user()?;
    let mut c = app.conn.lock().unwrap();
    party::expire(&app, &c, now())?;
    let tx = c.transaction()?;
    me.live(&tx)?;
    let value = event(&tx, &me, p)?;
    tx.commit()?;
    Ok(Json(value))
}
pub(super) fn event(c: &Connection, me: &User, mut p: Play) -> Result<Value> {
    if p.id.len() != 32
        || !p.id.bytes().all(|n| n.is_ascii_hexdigit())
        || !valid_id(&p.song)
        || !matches!(p.action.as_str(), "start" | "progress" | "end" | "cancel")
        || !(0..=86_400_000).contains(&p.elapsed)
    {
        return Err(ApiError::bad("Invalid playback session"));
    }
    if let Some(grant) = p.party.take() {
        return grant.play(c, me, p);
    }
    record(c, &me.id, Some(&me.session), &p)?;
    balance(c, &me.id, now())
}

// A party pays from its creator's account. No device receives the creator's
// session or the right to replace an independent play on that account.
pub(super) fn record(c: &Connection, owner: &str, session: Option<&str>, p: &Play) -> Result<()> {
    let at = now();
    let existing: Option<(String, bool, i64)> = c
        .query_row(
            "SELECT state,closed,elapsed FROM credit_reservations
        WHERE id=? AND song=? AND owner=? AND session IS ? AND kind='play'",
            params![p.id, p.song, owner, session],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        )
        .optional()?;
    // Removing the last party ticket closes the shared reservation.
    let finish = session.is_some() && matches!(p.action.as_str(), "end" | "cancel");
    let conflict = || {
        ApiError(
            StatusCode::CONFLICT,
            "Playback session ended. Press play to start again.".into(),
        )
    };
    if let Some((state, closed, elapsed)) = existing {
        if closed {
            if finish {
                return Ok(());
            }
            // Only a live room can retain the server-side ID of its paid
            // performance. Reattaching after the last ticket was dropped
            // must still respect the one-player limit.
            if session.is_some() || p.action != "start" || state != "spent" {
                return Err(conflict());
            }
            claim_player(c, owner, None, p, at)?;
        }
        let elapsed = elapsed.max(p.elapsed);
        // A complete short track also costs a credit. Seeking to the
        // end of a longer track does not count as a complete performance.
        let spent = state == "spent"
            || elapsed >= 10_000
            || (p.action == "end"
                && elapsed > 0
                && c.query_row(
                    "SELECT COALESCE(json_extract(body,'$.duration')*1000 BETWEEN 1 AND ?,0)
                 FROM songs WHERE id=?",
                    params![elapsed + 200, p.song],
                    |r| r.get::<_, bool>(0),
                )?);
        if spent && state == "held" {
            c.execute(
                "INSERT INTO personal_songs(owner,song,played,plays) VALUES(?,?,?,1)
                ON CONFLICT(owner,song) DO UPDATE SET played=excluded.played,plays=plays+1",
                params![owner, p.song, at],
            )?;
        }
        c.execute(
            "UPDATE credit_reservations SET elapsed=?,touched=?,closed=?,state=? WHERE id=?",
            params![
                elapsed,
                at,
                finish,
                if spent {
                    "spent"
                } else if finish {
                    "released"
                } else {
                    "held"
                },
                p.id
            ],
        )?;
    } else {
        if p.action != "start" {
            return Err(conflict());
        }
        if !c
            .prepare_cached(
                "SELECT 1 FROM songs WHERE id=? AND json_extract(body,'$.status')='ready'",
            )?
            .exists([&p.song])?
        {
            return Err(ApiError::bad("Song is not ready"));
        }
        claim_player(c, owner, session, p, at)?;
        limit(c, &format!("play:{owner}"), 20, 60_000)?;
        reserve(c, owner, session, "play", &p.id, &p.song)?;
    }
    Ok(())
}

fn claim_player(
    c: &Connection,
    owner: &str,
    session: Option<&str>,
    p: &Play,
    at: i64,
) -> Result<()> {
    // Only a solo tab holding its previous play ID can immediately switch.
    c.execute("UPDATE credit_reservations SET closed=1,state=CASE state WHEN 'held' THEN 'released' ELSE state END
            WHERE owner=? AND kind='play' AND closed=0 AND (touched<? OR (session=? AND id=?))",
            params![owner,at.saturating_sub(PLAY_LEASE_MS),session,p.previous])?;
    if c.prepare_cached(
        "SELECT 1 FROM credit_reservations WHERE owner=? AND kind='play' AND closed=0",
    )?
    .exists([owner])?
    {
        return Err(ApiError(
            StatusCode::CONFLICT,
            "Another player is active. Stop it or wait 45 seconds.".into(),
        ));
    }
    Ok(())
}

pub fn authorize(c: &Connection, song: &str, play: Option<&str>) -> Result<()> {
    let at = now();
    if let Some(me) = current()
        && !c
            .prepare_cached(
                "SELECT 1 FROM credit_reservations WHERE id=?1 AND owner=?2 AND session=?3
                 AND song=?4 AND kind='play' AND closed=0 AND touched>=?5
                 UNION ALL
                 SELECT 1 FROM party_turns t JOIN party_devices d ON d.id=t.device
                 JOIN sessions s ON s.id=d.session
                 JOIN party_rooms r ON r.code=d.code AND r.lease=t.lease
                 JOIN credit_reservations p ON p.id=t.lease AND p.owner=r.host
                 WHERE t.ticket=?1 AND s.owner=?2 AND d.session=?3 AND s.expires>?7
                 AND t.touched>=?5 AND d.touched>?6 AND d.active=1
                 AND p.song=?4 AND p.session IS NULL AND p.kind='play' AND p.closed=0 AND p.touched>=?5
                 AND EXISTS(SELECT 1 FROM party_devices h JOIN sessions a ON a.id=h.session
                    WHERE h.code=r.code AND a.owner=r.host AND a.expires>?7)",
            )?
            .exists(params![
                play,
                me.id,
                me.session,
                song,
                at.saturating_sub(PLAY_LEASE_MS),
                at.saturating_sub(party::IDLE_MS),
                at
            ])?
    {
        return Err(ApiError(
            StatusCode::FORBIDDEN,
            "Start playback to access audio".into(),
        ));
    }
    Ok(())
}
