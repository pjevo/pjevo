mod parties;
use super::*;
use crate::{
    Upload,
    library::{Details, Library, save},
};

fn setup() -> (Upload, App, Details) {
    let temp = Upload(std::env::temp_dir().join(uid()));
    let app = Library::open(&temp.0).unwrap();
    let mut d = Details::fresh();
    d.song.duration = 200.;
    d.ready();
    save(&app.conn.lock().unwrap(), &mut d).unwrap();
    (temp, app, d)
}
fn create(c: &Connection, registered: bool) -> User {
    create_with_id(c, registered, uid())
}
fn create_with_id(c: &Connection, registered: bool, id: String) -> User {
    let mut me = User {
        id,
        session: String::new(),
        registered,
        verified: 0,
        origin: "http://localhost:4787".into(),
        ip: "local".into(),
        device: "test".into(),
    };
    c.execute(
        "INSERT INTO accounts(id,created,registered) VALUES(?,?,?)",
        params![me.id, now(), registered],
    )
    .unwrap();
    rotate(c, &mut me, registered).unwrap();
    me
}
fn balance(c: &Connection, me: &User) -> Value {
    ledger::balance(c, &me.id, now()).unwrap()
}
fn play(
    c: &Connection,
    me: &User,
    song: &str,
    id: &str,
    action: &str,
    elapsed: i64,
) -> Result<Value> {
    let p = serde_json::from_value(json!({"id":id,"song":song,"action":action,"elapsed":elapsed}))?;
    let tx = c.unchecked_transaction()?;
    let b = ledger::event(&tx, me, p)?;
    tx.commit()?;
    Ok(b)
}
#[test]
fn grace_skip_replay_and_concurrent_devices() {
    let (_temp, app, d) = setup();
    let c = app.conn.lock().unwrap();
    let user = create(&c, false);
    let mut second = user.clone();
    second.session = uid();
    let act = |who: &User, id: &str, action: &str, t| play(&c, who, &d.song.id, id, action, t);
    let a = uid();
    let b = uid();
    assert_eq!(act(&user, &a, "start", 0).unwrap()["available"], 4);
    assert_eq!(
        act(&second, &b, "start", 0).unwrap_err().0,
        StatusCode::CONFLICT
    );
    assert!(act(&second, &a, "progress", 5000).is_err());
    assert_eq!(act(&user, &a, "progress", 9999).unwrap()["reserved"], 1);
    assert_eq!(act(&user, &a, "cancel", 9999).unwrap()["available"], 5);
    assert!(act(&user, &a, "start", 0).is_err());
    act(&user, &b, "start", 0).unwrap();
    for action in ["progress", "start", "progress", "end"] {
        let wallet = act(&user, &b, action, 10000).unwrap();
        assert_eq!(wallet["available"], 4);
        assert_eq!(wallet["reserved"], 0);
    }
    act(&user, &b, "end", 10000).unwrap();
    for _ in 0..4 {
        let id = uid();
        act(&user, &id, "start", 0).unwrap();
        act(&user, &id, "end", 11000).unwrap();
    }
    assert_eq!(
        act(&user, &uid(), "start", 0).unwrap_err().0,
        StatusCode::PAYMENT_REQUIRED
    );
    assert_eq!(
        c.query_row(
            "SELECT plays FROM personal_songs WHERE owner=?",
            [user.id],
            |r| r.get::<_, i64>(0)
        )
        .unwrap(),
        5
    );
}

#[tokio::test]
async fn request_positions_and_completed_history_are_personal() {
    let (_temp, app, mut first) = setup();
    let mut second = Details::fresh();
    let (a, b, visitor) = {
        let c = app.conn.lock().unwrap();
        let users = (create(&c, true), create(&c, true), create(&c, false));
        for (d, user) in [(&mut first, &users.0), (&mut second, &users.1)] {
            d.queue();
            save(&c, d).unwrap();
            PRINCIPAL
                .sync_scope(user.clone(), || remember_request(&c, &mut d.song))
                .unwrap();
        }
        users
    };
    let list = |who| PRINCIPAL.scope(who, crate::songs(State(app.clone())));
    for (who, expected) in [(&a, &first), (&b, &second)] {
        let rows = list(who.clone()).await.unwrap().0;
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].song.id, expected.song.id);
        assert_eq!(rows[0].estimate.as_ref().unwrap().processing_position, 1);
    }
    assert!(list(visitor.clone()).await.unwrap().0.is_empty());
    app.change(&first.song.id, |d| {
        d.ready();
        Ok(())
    })
    .unwrap();
    for (who, mine) in [(a, true), (b, false), (visitor, false)] {
        let rows = list(who).await.unwrap().0;
        let shared = rows.iter().find(|r| r.song.id == first.song.id).unwrap();
        assert_eq!(shared.song.requested_by_me, mine);
    }
    assert_eq!(crate::songs(State(app.clone())).await.unwrap().0.len(), 2);
}

#[test]
fn legacy_request_reservations_restore_ownership_without_overwriting_likes() {
    let (_temp, app, mut d) = setup();
    let c = app.conn.lock().unwrap();
    let user = create(&c, true);
    c.execute_batch("ALTER TABLE personal_songs DROP COLUMN requested")
        .unwrap();
    c.execute(
        "INSERT INTO personal_songs(owner,song,liked) VALUES(?,?,1)",
        params![user.id, d.song.id],
    )
    .unwrap();
    PRINCIPAL
        .sync_scope(user.clone(), || request(&c, &d.song.id))
        .unwrap();
    save(&c, &mut d).unwrap();
    schema(&c).unwrap();
    PRINCIPAL
        .sync_scope(user, || personalize(&c, &mut d.song))
        .unwrap();
    assert!(d.song.requested_by_me && d.song.liked);
}

#[tokio::test]
async fn shared_repairs_only_show_each_reporters_own_feedback() {
    use crate::feedback;
    use axum::extract::Path;
    let (_temp, app, d) = setup();
    let (a, b, visitor) = {
        let c = app.conn.lock().unwrap();
        (create(&c, true), create(&c, false), create(&c, false))
    };
    let path = || Path(d.song.id.clone());
    for (who, reason, position) in [(&a, "early", 4), (&b, "wrong_part", 9)] {
        let vote = serde_json::from_value(json!({
            "rating":"bad", "reasons":[reason], "position":position
        }))
        .unwrap();
        let result = PRINCIPAL
            .scope(
                who.clone(),
                feedback::vote(State(app.clone()), path(), Ok(Json(vote))),
            )
            .await
            .unwrap()
            .0;
        assert_eq!(result["job"]["reasons"], json!([reason]));
        assert_eq!(result["job"]["position"].as_f64(), Some(position as f64));
    }
    let list = |who| PRINCIPAL.scope(who, feedback::list(State(app.clone())));
    let mine = list(a).await.unwrap().0;
    let theirs = list(b).await.unwrap().0;
    assert_eq!(mine[0]["id"], theirs[0]["id"]);
    assert_eq!(mine[0]["reasons"], json!(["early"]));
    assert_eq!(theirs[0]["reasons"], json!(["wrong_part"]));
    assert_eq!(list(visitor).await.unwrap().0, json!([]));
}

#[tokio::test]
async fn cancellation_follows_the_requester_and_releases_the_hold_once() {
    let (_temp, app, ready) = setup();
    let owner = create(&app.conn.lock().unwrap(), true);
    let other = create(&app.conn.lock().unwrap(), true);
    let submit = |user, external: &str| {
        let body = serde_json::from_value(json!({"externalId":external})).unwrap();
        PRINCIPAL.scope(user, crate::request(State(app.clone()), Ok(Json(body))))
    };
    let Json(saved) = submit(owner.clone(), "abcdefghijk").await.unwrap();
    let Json(duplicate) = submit(other.clone(), "abcdefghijk").await.unwrap();
    assert_eq!(saved.id, duplicate.id);
    let allowed = |user| PRINCIPAL.scope(user, crate::songs(State(app.clone())));
    let visible = |Json(rows): Json<Vec<crate::eta::Row>>| {
        rows.iter()
            .any(|r| r.song.id == saved.id && r.song.can_cancel)
    };
    assert!(visible(allowed(owner.clone()).await.unwrap()));
    assert!(visible(allowed(other.clone()).await.unwrap()));
    let cancel = |user| PRINCIPAL.sync_scope(user, || app.cancel_request(&saved.id, false));
    cancel(other.clone()).unwrap();
    assert_eq!(cancel(other.clone()).unwrap_err().0, StatusCode::NOT_FOUND);
    assert!(visible(allowed(owner.clone()).await.unwrap()));
    assert!(!visible(allowed(other.clone()).await.unwrap()));
    cancel(owner.clone()).unwrap();
    let Json(again) = submit(owner.clone(), "abcdefghijk").await.unwrap();
    assert_ne!(saved.id, again.id);
    assert_eq!(
        submit(other.clone(), "abcdefghijk").await.unwrap().0.id,
        again.id
    );
    let id = &again.id;
    let dir = app.dir.join(id);
    std::fs::create_dir(&dir).unwrap();
    std::fs::write(dir.join("source"), b"audio").unwrap();
    PRINCIPAL.sync_scope(owner.clone(), || {
        let c = app.conn.lock().unwrap();
        let mut d = find(&c, id).unwrap().unwrap();
        request(&c, id).unwrap();
        d.queue();
        save(&c, &mut d).unwrap();
        c.execute("INSERT INTO acquisition VALUES(?)", [id])
            .unwrap();
        assert_eq!(balance(&c, &owner)["reserved"], 10);
    });
    assert_eq!(balance(&app.conn.lock().unwrap(), &other)["reserved"], 0);
    for _ in 0..2 {
        let response = PRINCIPAL
            .scope(
                other.clone(),
                crate::retry(State(app.clone()), axum::extract::Path(id.clone()), None),
            )
            .await
            .unwrap();
        assert_eq!(response.0.id, *id);
    }
    assert_eq!(balance(&app.conn.lock().unwrap(), &other)["reserved"], 10);
    app.prioritize(id).unwrap();
    assert!(app.delete(id).is_err());
    assert!(
        PRINCIPAL
            .sync_scope(owner.clone(), || app.cancel_request(id, true))
            .is_err()
    );
    PRINCIPAL
        .sync_scope(owner.clone(), || app.cancel_request(id, false))
        .unwrap();
    assert!(dir.join("source").exists());
    assert_eq!(app.next().unwrap().as_ref(), Some(id));
    assert!(
        PRINCIPAL
            .sync_scope(owner.clone(), || app.cancel_request(id, false))
            .is_err()
    );
    assert!(
        !allowed(owner.clone())
            .await
            .unwrap()
            .0
            .iter()
            .any(|r| r.song.id == *id)
    );
    assert!(
        allowed(other.clone())
            .await
            .unwrap()
            .0
            .iter()
            .any(|r| r.song.id == *id && r.song.can_cancel)
    );
    {
        let c = app.conn.lock().unwrap();
        assert_eq!(balance(&c, &owner)["reserved"], 0);
        assert_eq!(balance(&c, &owner)["available"], 100);
        assert_eq!(balance(&c, &other)["reserved"], 10);
        assert_eq!(balance(&c, &other)["available"], 90);
    }
    // A released reservation doesn't cover a new request. Repeated submissions
    // after rejoining must still share a single hold and the same queued job.
    for _ in 0..2 {
        let Json(rejoined) = submit(owner.clone(), "abcdefghijk").await.unwrap();
        assert_eq!(rejoined.id, *id);
        assert!(rejoined.requested_by_me);
        assert_eq!(rejoined.stage, "Queued");
    }
    {
        let c = app.conn.lock().unwrap();
        for user in [&owner, &other] {
            assert_eq!(balance(&c, user)["reserved"], 10);
            assert_eq!(balance(&c, user)["available"], 90);
        }
    }
    PRINCIPAL
        .sync_scope(owner.clone(), || app.cancel_request(id, false))
        .unwrap();
    assert_eq!(app.next().unwrap().as_ref(), Some(id));
    PRINCIPAL
        .sync_scope(other.clone(), || app.cancel_request(id, false))
        .unwrap();
    assert!(!dir.exists());
    assert!(app.next().unwrap().is_none());
    assert_eq!(
        app.cancel_request(id, false).unwrap_err().0,
        StatusCode::NOT_FOUND
    );
    assert_eq!(
        app.cancel_request(&ready.song.id, false).unwrap_err().0,
        StatusCode::CONFLICT
    );
    let c = app.conn.lock().unwrap();
    for table in ["pending_requests", "processing_priority", "acquisition"] {
        assert!(
            !c.prepare(&format!("SELECT 1 FROM {table}"))
                .unwrap()
                .exists([])
                .unwrap()
        );
    }
    let b = balance(&c, &owner);
    assert_eq!(b["reserved"], 0);
    assert_eq!(b["available"], 100);
    assert_eq!(balance(&c, &other)["available"], 100);
}

#[tokio::test]
async fn request_settles_once_survives_delay_and_refunds_on_failure() {
    let (_temp, app, mut d) = setup();
    let c = app.conn.lock().unwrap();
    let user = create(&c, true);
    let other = create(&c, true);
    let guest = create(&c, false);
    let song = d.song.id.clone();
    let charge = |who: User| {
        let tx = c.unchecked_transaction().unwrap();
        PRINCIPAL.sync_scope(who, || request(&tx, &song))?;
        tx.commit()?;
        Ok::<_, ApiError>(())
    };
    assert_eq!(charge(guest).unwrap_err().0, StatusCode::PAYMENT_REQUIRED);
    d.queue();
    save(&c, &mut d).unwrap();
    charge(user.clone()).unwrap();
    charge(other.clone()).unwrap();
    charge(other.clone()).unwrap();
    assert_eq!(balance(&c, &other)["available"], 90);
    d.song.stage = "Retry later".into();
    save(&c, &mut d).unwrap();
    assert_eq!(balance(&c, &user)["reserved"], 10);
    assert_eq!(balance(&c, &other)["reserved"], 10);
    d.song.status = "failed".into();
    for _ in 0..2 {
        save(&c, &mut d).unwrap();
    }
    for who in [&user, &other] {
        let wallet = balance(&c, who);
        assert_eq!(wallet["available"], 100);
        assert_eq!(wallet["reserved"], 0);
        let refunds: i64 = c.query_row(
            "SELECT count(*) FROM credit_ledger WHERE owner=? AND song=? AND reason='request released'",
            params![who.id, song],
            |r| r.get(0),
        ).unwrap();
        assert_eq!(refunds, 1);
    }
    d.queue();
    save(&c, &mut d).unwrap();
    charge(user.clone()).unwrap();
    charge(other.clone()).unwrap();
    d.ready();
    for _ in 0..2 {
        save(&c, &mut d).unwrap();
    }
    assert_eq!(balance(&c, &user)["available"], 90);
    assert_eq!(balance(&c, &user)["reserved"], 0);
    assert_eq!(balance(&c, &other)["available"], 90);
    assert_eq!(balance(&c, &other)["reserved"], 0);
    assert!(
        c.execute("UPDATE credit_ledger SET monthly=999", [])
            .is_err()
    );
}

#[tokio::test]
async fn joining_an_existing_job_charges_once_per_account_after_schema_upgrade() {
    let (_temp, app, mut d) = setup();
    let (a, b, guest) = {
        let c = app.conn.lock().unwrap();
        let a = create(&c, true);
        d.song.external_id = Some("abcdefghijk".into());
        d.queue();
        save(&c, &mut d).unwrap();
        c.execute_batch(
            "DROP INDEX pending_song_owner;
            CREATE UNIQUE INDEX pending_song ON credit_reservations(song)
            WHERE kind='request' AND state='held';",
        )
        .unwrap();
        PRINCIPAL
            .sync_scope(a.clone(), || request(&c, &d.song.id))
            .unwrap();
        schema(&c).unwrap();
        (a, create(&c, true), create(&c, false))
    };
    let submit = |user| {
        let body = serde_json::from_value(json!({"externalId":"abcdefghijk"})).unwrap();
        PRINCIPAL.scope(user, crate::request(State(app.clone()), Ok(Json(body))))
    };
    assert_eq!(
        submit(guest.clone()).await.err().unwrap().0,
        StatusCode::PAYMENT_REQUIRED
    );
    for who in [&a, &b, &b] {
        let Json(song) = submit(who.clone()).await.unwrap();
        assert_eq!(song.id, d.song.id);
        assert!(song.requested_by_me);
        assert_eq!(balance(&app.conn.lock().unwrap(), who)["reserved"], 10);
    }
    {
        let c = app.conn.lock().unwrap();
        assert!(require_visible(&c, &guest.id, &d.song.id).is_err());
        d.ready();
        save(&c, &mut d).unwrap();
        for who in [&a, &b] {
            assert_eq!(balance(&c, who)["available"], 90);
            assert_eq!(balance(&c, who)["reserved"], 0);
        }
    }
    assert_eq!(submit(guest.clone()).await.unwrap().0.id, d.song.id);
    assert_eq!(balance(&app.conn.lock().unwrap(), &guest)["available"], 5);
}

#[test]
fn calendar_and_mixed_funding_release_after_guest_upgrade() {
    let (_temp, app, d) = setup();
    let c = app.conn.lock().unwrap();
    let user = create(&c, false);
    c.execute(
        "INSERT INTO credit_ledger(id,owner,at,period,reason,monthly,earned,purchased)
        VALUES('extra',?,0,'','Test',0,4,3)",
        [&user.id],
    )
    .unwrap();
    PRINCIPAL
        .sync_scope(user.clone(), || request(&c, &d.song.id))
        .unwrap();
    let b = balance(&c, &user);
    assert_eq!(
        (
            b["monthly"].as_i64(),
            b["earned"].as_i64(),
            b["purchased"].as_i64()
        ),
        (Some(0), Some(0), Some(2))
    );
    c.execute("UPDATE accounts SET registered=1 WHERE id=?", [&user.id])
        .unwrap();
    c.execute("DELETE FROM songs WHERE id=?", [&d.song.id])
        .unwrap();
    let b = balance(&c, &user);
    assert_eq!(b["available"], 107);
    let next = b["reset"].as_i64().unwrap();
    for at in [next - 1, next, next + 1] {
        let value = ledger::balance(&c, &user.id, at).unwrap();
        assert_eq!(value["available"], 107);
        assert_eq!(value["reset"] == next, at < next);
    }
}

#[test]
fn issue_verification_is_distinct_from_repair_and_duplicates_pay_once() {
    let (_temp, app, d) = setup();
    let c = app.conn.lock().unwrap();
    let a = create(&c, false);
    let b = create(&c, true);
    let submit = |me: User, version: &str| {
        PRINCIPAL.sync_scope(me, || {
            report(
                &c,
                &d,
                "job",
                version,
                &["missing_lyrics".into(), "wrong_part".into()],
                Some(35.),
                "test",
            )
            .unwrap()
        })
    };
    submit(a.clone(), "v1");
    submit(a.clone(), "v1");
    submit(b.clone(), "v1");
    assert_eq!(balance(&c, &a)["earned"], 0);
    for _ in 0..2 {
        verified(&c, "job").unwrap();
    }
    assert_eq!(balance(&c, &a)["earned"], 2);
    assert_eq!(balance(&c, &b)["earned"], 0);
    let pending = |me: &User| {
        c.query_row(
            "SELECT id FROM issue_reports WHERE owner=? AND status='pending'",
            [&me.id],
            |r| r.get::<_, String>(0),
        )
        .unwrap()
    };
    let first = pending(&a);
    let second = pending(&b);
    assert!(reports::decide(&c, &second, "admin", true).is_err());
    assert!(reports::decide(&c, &first, &a.id, true).is_err());
    reports::decide(&c, &first, "admin", false).unwrap();
    for _ in 0..2 {
        reports::decide(&c, &second, "admin", true).unwrap();
    }
    assert_eq!(balance(&c, &b)["earned"], 2);
    submit(a.clone(), "v2");
    assert!(!pending(&a).is_empty());
    assert_eq!(balance(&c, &a)["earned"], 2);
}

#[test]
fn reviewer_has_zero_cost_plays_and_requests_even_with_an_empty_wallet() {
    let Ok(id) = std::env::var("PJEVO_UNLIMITED_TEST") else {
        let id = uid();
        let status = std::process::Command::new(std::env::current_exe().unwrap())
            .args(["--exact", std::thread::current().name().unwrap()])
            .env("PJEVO_UNLIMITED_TEST", &id)
            .env("PJEVO_REVIEWER_ID", &id)
            .status()
            .unwrap();
        assert!(status.success());
        return;
    };
    let (_temp, app, mut d) = setup();
    let c = app.conn.lock().unwrap();
    let me = create_with_id(&c, true, id);
    let other = create(&c, true);
    let b = balance(&c, &me);
    assert_eq!(b["unlimited"], true);
    assert_eq!(balance(&c, &other)["unlimited"], false);
    c.execute(
        "INSERT INTO credit_ledger(id,owner,at,period,reason,monthly,earned)
        VALUES('used',?,0,?,'Test',-100,0)",
        params![me.id, b["period"].as_str()],
    )
    .unwrap();
    let id = uid();
    let song = d.song.id.clone();
    let first = play(&c, &me, &song, &id, "start", 0).unwrap();
    assert_eq!(first["reserved"], 0);
    assert_eq!(first["available"], 0);
    PRINCIPAL.sync_scope(me.clone(), || {
        assert!(authorize(&c, &song, None).is_err());
        authorize(&c, &song, Some(&id)).unwrap();
    });
    play(&c, &me, &song, &id, "end", 12_000).unwrap();
    assert_eq!(
        c.query_row(
            "SELECT plays FROM personal_songs WHERE owner=?",
            [&me.id],
            |r| r.get::<_, i64>(0)
        )
        .unwrap(),
        1
    );
    d.queue();
    save(&c, &mut d).unwrap();
    PRINCIPAL
        .sync_scope(me.clone(), || request(&c, &song))
        .unwrap();
    assert_eq!(balance(&c, &me)["reserved"], 0);
    d.ready();
    save(&c, &mut d).unwrap();
    assert_eq!(balance(&c, &me)["available"], 0);
    assert_eq!(
        c.query_row(
            "SELECT COUNT(*) FROM credit_ledger WHERE owner=?",
            [&me.id],
            |r| r.get::<_, i64>(0)
        )
        .unwrap(),
        2
    );
    assert_eq!(
        play(&c, &other, &song, &uid(), "start", 0).unwrap()["available"],
        99
    );
}

#[test]
fn self_review_requires_a_local_opt_in_and_rewards_once() {
    // Keep deployment flags isolated from concurrent tests.
    let Ok(mode) = std::env::var("PJEVO_SELF_REVIEW_TEST") else {
        for mode in ["default", "local", "hosted"] {
            let mut child = std::process::Command::new(std::env::current_exe().unwrap());
            child
                .args(["--exact", std::thread::current().name().unwrap()])
                .env("PJEVO_SELF_REVIEW_TEST", mode)
                .env("PJEVO_ACCOUNTS", "1")
                .env("PJEVO_REVIEWER_ID", uid())
                .env_remove("PJEVO_ALLOW_SELF_REVIEW")
                .env_remove("PJEVO_PUBLIC_ORIGIN");
            if mode != "default" {
                child.env("PJEVO_ALLOW_SELF_REVIEW", "1");
            }
            if mode == "hosted" {
                child.env("PJEVO_PUBLIC_ORIGIN", "https://pjevo.test");
            }
            assert!(child.status().unwrap().success(), "{mode}");
        }
        return;
    };
    let (_temp, app, d) = setup();
    let c = app.conn.lock().unwrap();
    let me = create_with_id(&c, true, std::env::var("PJEVO_REVIEWER_ID").unwrap());
    let allowed = mode == "local";
    PRINCIPAL.sync_scope(me.clone(), || {
        report(&c, &d, "repair", "v1", &["other".into()], Some(5.), "").unwrap();
        let own = reports::list(&c, &me.id, false).unwrap();
        let id = own[0]["id"].as_str().unwrap();
        let inbox = reports::list(&c, &me.id, true).unwrap();
        assert_eq!(inbox.as_array().unwrap().len(), usize::from(allowed));
        for _ in 0..2 {
            assert_eq!(reports::decide(&c, id, &me.id, true).is_ok(), allowed);
        }
        assert_eq!(balance(&c, &me)["earned"], if allowed { 2 } else { 0 });
        assert_eq!(balance(&c, &me)["monthly"], 100);
        assert_eq!(reports::list(&c, &me.id, true).unwrap(), json!([]));
    });
}

#[test]
fn merging_two_requesters_keeps_only_the_members_hold() {
    let (_temp, app, mut d) = setup();
    let c = app.conn.lock().unwrap();
    let guest = create(&c, false);
    let member = create(&c, true);
    c.execute("INSERT INTO credit_ledger(id,owner,at,period,reason,monthly,earned) VALUES('reward',?,0,'','Test',0,8)", [&guest.id]).unwrap();
    d.queue();
    save(&c, &mut d).unwrap();
    let tx = c.unchecked_transaction().unwrap();
    for who in [&guest, &member] {
        PRINCIPAL
            .sync_scope(who.clone(), || request(&tx, &d.song.id))
            .unwrap();
    }
    profile::merge(&tx, &guest, &member.id).unwrap();
    tx.commit().unwrap();
    assert_eq!(balance(&c, &member)["reserved"], 10);
    assert_eq!(balance(&c, &member)["available"], 98);
    d.ready();
    save(&c, &mut d).unwrap();
    assert_eq!(balance(&c, &member)["reserved"], 0);
    assert_eq!(balance(&c, &member)["available"], 98);
}

#[test]
fn guest_merge_moves_rewards_and_pending_holds_without_monthly_topup() {
    let (_temp, app, d) = setup();
    let c = app.conn.lock().unwrap();
    let guest = create(&c, false);
    let member = create(&c, true);
    let song = d.song.id.clone();
    let id = uid();
    play(&c, &member, &song, &id, "start", 0).unwrap();
    play(&c, &member, &song, &id, "end", 12000).unwrap();
    c.execute("INSERT INTO credit_ledger(id,owner,at,period,reason,monthly,earned) VALUES('reward',?,0,'','Test',0,8)",[&guest.id]).unwrap();
    c.execute(
        "INSERT INTO preferences VALUES(?,'queue','[\"one\"]'),(?,'queue','[\"two\"]')",
        [&member.id, &guest.id],
    )
    .unwrap();
    PRINCIPAL
        .sync_scope(guest.clone(), || request(&c, &song))
        .unwrap();
    let tx = c.unchecked_transaction().unwrap();
    profile::merge(&tx, &guest, &member.id).unwrap();
    tx.commit().unwrap();
    assert!(guest.live(&c).is_err());
    assert_eq!(balance(&c, &member)["available"], 102);
    assert_eq!(
        profile::summary(&c, &member).unwrap()["preferences"]["queue"],
        "[\"one\",\"two\"]"
    );
    c.execute("DELETE FROM songs WHERE id=?", [song]).unwrap();
    assert_eq!(balance(&c, &member)["available"], 107);
}
