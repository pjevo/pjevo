use super::*;
use tokio::time::{Duration, timeout};

fn room(song: &str) -> Value {
    json!({"action":"create","name":"Phone","song":song,"playing":true,"position":7.5,
        "queue":[],"mix":[10,100,100,100],"volume":0.8})
}

async fn call(app: &App, me: &User, p: Value) -> Result<Value> {
    let request = party::handle(State(app.clone()), Ok(Json(serde_json::from_value(p)?)));
    Ok(PRINCIPAL.scope(me.clone(), request).await?.0)
}

fn credentials(join: &Value) -> Value {
    json!({"code":join["room"]["code"],"token":join["token"],
        "generation":join["room"]["track"]["generation"]})
}
fn command(join: &Value, mut p: Value) -> Value {
    p["code"] = join["room"]["code"].clone();
    p["token"] = join["token"].clone();
    p
}

#[tokio::test]
async fn invite_watch_transfer_queue_and_clock() {
    let (_temp, app, d) = setup();
    let a = create(&app.conn.lock().unwrap(), false);
    let b = create(&app.conn.lock().unwrap(), true);
    let song = &d.song.id;
    let host = call(&app, &a, room(song)).await.unwrap();
    let code = &host["room"]["code"];
    assert_eq!(code.as_str().unwrap().len(), 8);
    assert_eq!(host["room"]["main"], host["self"]);
    assert!(host["room"].get("mainAt").is_none());
    assert_eq!(host["room"]["revision"], 1);
    let watch = |revision| command(&host, json!({"action":"watch","revision":revision}));
    let subscribe = call(&app, &a, watch(1));
    let join = call(&app, &b, json!({"action":"join","name":"TV","code":code}));
    let (observed, joined) = timeout(Duration::from_secs(2), async {
        tokio::join!(biased; subscribe, join)
    })
    .await
    .unwrap();
    let joined = joined.unwrap();
    let observed = observed.unwrap();
    assert_eq!(host["room"]["isHost"], true);
    assert_eq!(observed["room"]["isHost"], true);
    assert_eq!(joined["room"]["isHost"], false);
    let mut guest_view = observed["room"].clone();
    guest_view["isHost"] = json!(false);
    assert_eq!(guest_view, joined["room"]);
    assert!(!joined.to_string().contains(&a.id));
    assert!(observed.get("token").is_none());
    assert_eq!(
        observed["room"]["devices"][1],
        json!({"id":joined["self"], "name":"TV"})
    );
    assert_ne!(joined["token"], host["token"]);
    assert!(!observed.to_string().contains(&a.session));
    assert_eq!(
        call(&app, &b, watch(0)).await.unwrap_err().0,
        StatusCode::NOT_FOUND
    );
    let tv = |p| call(&app, &b, command(&joined, p));
    let phase = |revision, value| json!({"action":"phase","trackRevision":revision,"phase":value});
    assert_eq!(
        tv(phase(1, 0.1)).await.unwrap_err().0,
        StatusCode::FORBIDDEN
    );
    let sync = |p| call(&app, &a, command(&host, p));
    let timed = sync(phase(1, -0.035)).await.unwrap();
    assert_eq!(timed["room"]["phase"], -0.035);
    assert_eq!(timed["room"]["revision"], 3);
    assert_eq!(timed["room"]["track"], host["room"]["track"]);
    assert_eq!(timed["room"]["queueRevision"], 1);
    assert_eq!(
        sync(phase(0, 0.0)).await.unwrap_err().0,
        StatusCode::CONFLICT
    );
    assert_eq!(
        sync(phase(1, 86401.0)).await.unwrap_err().0,
        StatusCode::BAD_REQUEST
    );
    let next = tv(json!({"action":"queue","queueRevision":1,"queue":[song]}))
        .await
        .unwrap();
    assert_eq!(next["room"]["queueRevision"], 2);
    assert_eq!(next["room"]["queue"], json!([song]));
    let select =
        |q| json!({"action":"select","queueRevision":q,"queue":[],"song":song,"trackRevision":1});
    assert_eq!(tv(select(1)).await.unwrap_err().0, StatusCode::CONFLICT);
    assert_eq!(
        tv(json!({"action":"queue","queueRevision":2,"queue":[song,song]}))
            .await
            .unwrap_err()
            .0,
        StatusCode::BAD_REQUEST
    );
    let selected = tv(select(2)).await.unwrap();
    assert!(selected["room"].get("phase").is_none());
    let track = &selected["room"]["track"];
    assert_eq!(track["generation"], 2);
    assert!(track["at"].as_i64().unwrap() > selected["now"].as_i64().unwrap());
    assert_eq!(
        tv(json!({"action":"transport","trackRevision":1,"playing":false,"position":6}))
            .await
            .unwrap_err()
            .0,
        StatusCode::CONFLICT
    );
    let mix = tv(json!({"action":"mix","mix":[0,80,40,20],"volume":0.2}))
        .await
        .unwrap();
    assert_eq!(mix["room"]["mix"][1], 80.0);
    sync(phase(2, 0.025)).await.unwrap();
    let transfer = tv(json!({"action":"main","device":joined["self"]}))
        .await
        .unwrap();
    assert_eq!(transfer["room"]["track"], *track);
    assert_eq!(transfer["room"]["main"], joined["self"]);
    assert_eq!(transfer["room"]["phase"], 0.025);
    assert_eq!(
        sync(phase(2, 0.0)).await.unwrap_err().0,
        StatusCode::FORBIDDEN
    );
    tv(phase(2, 0.045)).await.unwrap();
    assert!(transfer["room"]["mainAt"].as_i64().unwrap() > transfer["now"].as_i64().unwrap());
    let paused = tv(json!({"action":"transport","trackRevision":2,"playing":false,"position":41}))
        .await
        .unwrap();
    assert_eq!(paused["room"]["track"]["position"], 41.0);
    assert_eq!(paused["room"]["track"]["revision"], 3);
    assert_eq!(paused["room"]["track"]["playing"], false);
    assert!(paused["room"].get("phase").is_none());
    assert!(tv(phase(3, 0.1)).await.is_err());
    tv(json!({"action":"leave"})).await.unwrap();
    let remaining = call(&app, &a, watch(0)).await.unwrap();
    assert_eq!(remaining["room"]["main"], host["self"]);
    assert_eq!(remaining["room"]["devices"].as_array().unwrap().len(), 1);
    assert!(remaining["room"]["revision"].as_i64() > paused["room"]["revision"].as_i64());
    assert!(tv(json!({"action":"watch","revision":0})).await.is_err());
    call(&app, &a, command(&host, json!({"action":"leave"})))
        .await
        .unwrap();
    assert_eq!(
        call(
            &app,
            &a,
            json!({"action":"join","code":code,"name":"Again"})
        )
        .await
        .unwrap_err()
        .0,
        StatusCode::NOT_FOUND
    );
}

async fn turn(
    app: &App,
    me: &User,
    join: &Value,
    id: &str,
    action: &str,
    elapsed: i64,
) -> Result<Value> {
    let request = serde_json::from_value(
        json!({"id":id,"song":join["room"]["track"]["song"],"action":action,"elapsed":elapsed,"party":credentials(join)}),
    )?;
    Ok(PRINCIPAL
        .scope(
            me.clone(),
            ledger::playback(State(app.clone()), Json(request)),
        )
        .await?
        .0)
}

#[tokio::test]
async fn same_account_separate_tickets_share_one_charge_and_expire_on_replay() {
    let (_temp, app, d) = setup();
    let song = &d.song.id;
    let (phone, tv, other) = {
        let c = app.conn.lock().unwrap();
        let phone = create(&c, true);
        let mut tv = phone.clone();
        tv.session.clear();
        rotate(&c, &mut tv, true).unwrap();
        (phone, tv, create(&c, false))
    };
    let allowed = |me: &User, id: &str| {
        PRINCIPAL.sync_scope(me.clone(), || {
            authorize(&app.conn.lock().unwrap(), song, Some(id)).is_ok()
        })
    };
    let first = uid();
    let second = uid();
    let third = uid();
    play(&app.conn.lock().unwrap(), &phone, song, &first, "start", 0).unwrap();
    let mut setup = room(song);
    setup["playId"] = json!(first);
    assert_eq!(
        call(&app, &tv, setup.clone()).await.unwrap_err().0,
        StatusCode::CONFLICT
    );
    let host = call(&app, &phone, setup).await.unwrap();
    let add = |me| {
        call(
            &app,
            me,
            json!({"action":"join","code":host["room"]["code"],"name":"Guest"}),
        )
    };
    let screen = add(&tv).await.unwrap();
    let guest = add(&other).await.unwrap();
    assert_eq!(screen["room"]["isHost"], true);
    assert_eq!(guest["room"]["isHost"], false);
    assert!(allowed(&phone, &first));
    assert!(!allowed(&tv, &first));
    assert!(turn(&app, &tv, &host, &second, "start", 0).await.is_err());
    assert_eq!(
        turn(&app, &tv, &screen, &second, "start", 0).await.unwrap()["reserved"],
        1
    );
    assert!(allowed(&tv, &second));
    assert!(!allowed(&phone, &second));
    assert!(!allowed(&other, &second));
    assert_eq!(
        turn(&app, &other, &guest, &third, "start", 0)
            .await
            .unwrap()["available"],
        5
    );
    assert_eq!(
        turn(&app, &tv, &screen, &second, "progress", 5001)
            .await
            .unwrap()["reserved"],
        1
    );
    assert_eq!(
        turn(&app, &phone, &host, &first, "progress", 5001)
            .await
            .unwrap()["reserved"],
        1
    );
    assert_eq!(
        turn(&app, &phone, &host, &first, "cancel", 6000)
            .await
            .unwrap()["reserved"],
        1
    );
    assert!(!allowed(&phone, &first));
    assert!(allowed(&tv, &second));
    let paid = turn(&app, &tv, &screen, &second, "progress", 10001)
        .await
        .unwrap();
    assert_eq!(paid["reserved"], 0);
    assert_eq!(paid["available"], 99);
    assert!(play(&app.conn.lock().unwrap(), &phone, song, &uid(), "start", 0).is_err());
    let again = call(
        &app,
        &tv,
        command(
            &screen,
            json!({"action":"select","trackRevision":1,"queueRevision":1,"song":song,"queue":[]}),
        ),
    )
    .await
    .unwrap();
    assert!(!allowed(&other, &third));
    assert!(!allowed(&tv, &second));
    assert_eq!(balance(&app.conn.lock().unwrap(), &other)["available"], 5);
    assert!(turn(&app, &phone, &host, &uid(), "start", 0).await.is_err());
    let mut replay = screen.clone();
    replay["room"] = again["room"].clone();
    let new_id = uid();
    assert_eq!(
        turn(&app, &tv, &replay, &new_id, "start", 0).await.unwrap()["available"],
        98
    );
    turn(&app, &tv, &screen, &second, "end", 20000)
        .await
        .unwrap();
    assert!(allowed(&tv, &new_id));
    app.conn
        .lock()
        .unwrap()
        .execute(
            "UPDATE party_devices SET touched=0 WHERE id=?",
            [screen["self"].as_str().unwrap()],
        )
        .unwrap();
    assert!(!allowed(&tv, &new_id));
    let state = call(
        &app,
        &phone,
        command(&host, json!({"action":"watch","revision":0})),
    )
    .await
    .unwrap();
    assert_eq!(state["room"]["devices"].as_array().unwrap().len(), 2);
    assert_eq!(balance(&app.conn.lock().unwrap(), &phone)["available"], 99);
    play(&app.conn.lock().unwrap(), &phone, song, &uid(), "start", 0).unwrap();
}

#[tokio::test]
async fn one_device_cannot_renew_anothers_ticket_or_survive_sign_out() {
    let (temp, app, d) = setup();
    let (a, b) = {
        let c = app.conn.lock().unwrap();
        let a = create(&c, true);
        let mut b = a.clone();
        b.session.clear();
        rotate(&c, &mut b, true).unwrap();
        (a, b)
    };
    let first = call(&app, &a, room(&d.song.id)).await.unwrap();
    let second = call(
        &app,
        &b,
        json!({"action":"join","name":"TV","code":first["room"]["code"]}),
    )
    .await
    .unwrap();
    let x = uid();
    let y = uid();
    turn(&app, &a, &first, &x, "start", 0).await.unwrap();
    turn(&app, &b, &second, &y, "start", 0).await.unwrap();
    {
        let c = app.conn.lock().unwrap();
        c.execute("UPDATE party_turns SET touched=0 WHERE ticket=?", [&x])
            .unwrap();
        assert!(
            PRINCIPAL
                .sync_scope(a.clone(), || authorize(&c, &d.song.id, Some(&x)))
                .is_err()
        );
        PRINCIPAL
            .sync_scope(b.clone(), || authorize(&c, &d.song.id, Some(&y)))
            .unwrap();
        c.execute("DELETE FROM sessions WHERE id=?", [&a.session])
            .unwrap();
        assert_eq!(balance(&c, &b)["reserved"], 1);
    }
    let status = command(&second, json!({"action":"watch","revision":0}));
    let observed = call(&app, &b, status.clone()).await.unwrap();
    assert_eq!(observed["room"]["main"], second["self"]);
    assert_eq!(
        turn(&app, &b, &second, &y, "cancel", 1000).await.unwrap()["reserved"],
        0
    );
    turn(&app, &b, &second, &uid(), "start", 0).await.unwrap();
    drop(app);
    let reopened = Library::open(&temp.0).unwrap();
    assert_eq!(balance(&reopened.conn.lock().unwrap(), &b)["reserved"], 0);
    assert_eq!(
        call(&reopened, &b, status).await.unwrap_err().0,
        StatusCode::NOT_FOUND
    );
}

fn set_credits(c: &Connection, me: &User, amount: i64) {
    let b = balance(c, me);
    c.execute(
        "INSERT INTO credit_ledger(id,owner,at,period,reason,monthly,earned)
         VALUES(?,?,0,?,'Test',?,0)",
        params![
            uid(),
            me.id,
            b["period"].as_str(),
            amount - b["available"].as_i64().unwrap()
        ],
    )
    .unwrap();
}

#[tokio::test]
async fn empty_guest_can_be_main_and_pay_only_from_host_even_when_first_to_start() {
    let (_temp, app, d) = setup();
    let song = &d.song.id;
    let (a, b, member) = {
        let c = app.conn.lock().unwrap();
        let a = create(&c, true);
        let b = create(&c, false);
        set_credits(&c, &b, 0);
        (a, b, create(&c, true))
    };
    let host = call(&app, &a, room(song)).await.unwrap();
    let join = |me| {
        call(
            &app,
            me,
            json!({"action":"join","name":"TV","code":host["room"]["code"]}),
        )
    };
    let guest = join(&b).await.unwrap();
    let singer = join(&member).await.unwrap();
    let tv = |p| call(&app, &b, command(&guest, p));
    let state = tv(json!({"action":"main","device":guest["self"]}))
        .await
        .unwrap();
    assert_eq!(state["room"]["isHost"], false);
    assert_eq!(state["room"]["main"], guest["self"]);
    let id = uid();
    let start = || turn(&app, &b, &guest, &id, "start", 0);
    for _ in 0..2 {
        let own = start().await.unwrap();
        assert_eq!(own["available"], 0);
        assert_eq!(own["reserved"], 0);
    }
    {
        let c = app.conn.lock().unwrap();
        assert_eq!(balance(&c, &a)["reserved"], 1);
        assert_eq!(balance(&c, &a)["available"], 99);
        PRINCIPAL
            .sync_scope(b.clone(), || authorize(&c, song, Some(&id)))
            .unwrap();
        assert!(
            PRINCIPAL
                .sync_scope(a.clone(), || authorize(&c, song, Some(&id)))
                .is_err()
        );
        assert!(play(&c, &b, song, &id, "progress", 10000).is_err());
    }
    let paid = turn(&app, &b, &guest, &id, "end", 10001).await.unwrap();
    assert_eq!(paid["available"], 0);
    // A gap with no tickets does not convert an already paid song into a replay.
    let second = uid();
    assert_eq!(
        turn(&app, &member, &singer, &second, "start", 0)
            .await
            .unwrap()["available"],
        100
    );
    turn(&app, &member, &singer, &second, "progress", 20000)
        .await
        .unwrap();
    assert_eq!(
        turn(&app, &a, &host, &uid(), "start", 0).await.unwrap()["available"],
        99
    );
    let c = app.conn.lock().unwrap();
    assert_eq!(balance(&c, &a)["reserved"], 0);
    assert_eq!(balance(&c, &b)["available"], 0);
    assert_eq!(balance(&c, &member)["available"], 100);
    assert_eq!(
        c.query_row(
            "SELECT count(*) FROM credit_reservations WHERE kind='play'",
            [],
            |r| r.get::<_, i64>(0)
        )
        .unwrap(),
        1
    );
    assert_eq!(
        c.query_row(
            "SELECT plays FROM personal_songs WHERE owner=?",
            [&a.id],
            |r| r.get::<_, i64>(0)
        )
        .unwrap(),
        1
    );
}

#[tokio::test]
async fn exhausted_host_never_falls_back_to_guest_or_consumes_queue() {
    let (_temp, app, d) = setup();
    let song = &d.song.id;
    let (a, b) = {
        let c = app.conn.lock().unwrap();
        let a = create(&c, false);
        set_credits(&c, &a, 0);
        (a, create(&c, true))
    };
    let mut setup = room(song);
    setup["queue"] = json!([song]);
    setup["playing"] = json!(false);
    let host = call(&app, &a, setup).await.unwrap();
    let guest = call(
        &app,
        &b,
        json!({"action":"join","name":"TV","code":host["room"]["code"]}),
    )
    .await
    .unwrap();
    let tv = |p| call(&app, &b, command(&guest, p));
    let play = json!({"action":"transport","trackRevision":1,"playing":true,"position":0});
    assert_eq!(
        tv(play.clone()).await.unwrap_err().0,
        StatusCode::PAYMENT_REQUIRED
    );
    let id = uid();
    assert_eq!(
        turn(&app, &b, &guest, &id, "start", 0).await.unwrap_err().0,
        StatusCode::PAYMENT_REQUIRED
    );
    set_credits(&app.conn.lock().unwrap(), &a, 1);
    tv(play).await.unwrap();
    turn(&app, &b, &guest, &id, "start", 0).await.unwrap();
    turn(&app, &b, &guest, &id, "progress", 12000)
        .await
        .unwrap();
    let select =
        json!({"action":"select","queueRevision":1,"trackRevision":2,"song":song,"queue":[]});
    assert_eq!(
        tv(select).await.unwrap_err().0,
        StatusCode::PAYMENT_REQUIRED
    );
    let state = tv(json!({"action":"watch","revision":0})).await.unwrap();
    assert_eq!(state["room"]["queue"], json!([song]));
    assert_eq!(state["room"]["queueRevision"], 1);
    assert_eq!(state["room"]["track"]["generation"], 1);
    // A seek within the paid performance still works.
    tv(json!({"action":"transport","trackRevision":2,"playing":true,"position":45}))
        .await
        .unwrap();
    turn(&app, &b, &guest, &id, "progress", 14000)
        .await
        .unwrap();
    let c = app.conn.lock().unwrap();
    assert_eq!(balance(&c, &a)["available"], 0);
    assert_eq!(balance(&c, &b)["available"], 100);
}

#[tokio::test]
async fn last_host_departure_invalidates_guest_media_and_releases_unspent_hold() {
    for reason in ["leave", "idle", "expired", "logout"] {
        let (_temp, app, d) = setup();
        let song = &d.song.id;
        let (a, b) = {
            let c = app.conn.lock().unwrap();
            (create(&c, true), create(&c, false))
        };
        let host = call(&app, &a, room(song)).await.unwrap();
        let guest = call(
            &app,
            &b,
            json!({"action":"join","name":"TV","code":host["room"]["code"]}),
        )
        .await
        .unwrap();
        let id = uid();
        turn(&app, &b, &guest, &id, "start", 0).await.unwrap();
        let watch = |revision| {
            call(
                &app,
                &b,
                command(&guest, json!({"action":"watch","revision":revision})),
            )
        };
        if matches!(reason, "idle" | "expired") {
            {
                let c = app.conn.lock().unwrap();
                c.execute(
                    if reason == "idle" {
                        "UPDATE party_devices SET touched=0 WHERE session=?"
                    } else {
                        "UPDATE sessions SET expires=0 WHERE id=?"
                    },
                    [&a.session],
                )
                .unwrap();
                assert!(
                    PRINCIPAL
                        .sync_scope(b.clone(), || authorize(&c, song, Some(&id)))
                        .is_err()
                );
            }
            assert_eq!(watch(0).await.unwrap_err().0, StatusCode::NOT_FOUND);
        } else {
            let depart = async {
                if reason == "leave" {
                    call(&app, &a, command(&host, json!({"action":"leave"})))
                        .await
                        .unwrap();
                } else {
                    let p = serde_json::from_value(json!({"action":"logout"})).unwrap();
                    PRINCIPAL
                        .scope(a.clone(), auth::security(State(app.clone()), Json(p)))
                        .await
                        .unwrap();
                }
            };
            let (watch, ()) = timeout(Duration::from_secs(2), async {
                tokio::join!(biased; watch(2), depart)
            })
            .await
            .unwrap();
            assert_eq!(watch.unwrap_err().0, StatusCode::NOT_FOUND);
        }
        assert!(
            turn(&app, &b, &guest, &id, "progress", 10000)
                .await
                .is_err()
        );
        assert!(turn(&app, &b, &guest, &uid(), "start", 0).await.is_err());
        let c = app.conn.lock().unwrap();
        assert!(
            PRINCIPAL
                .sync_scope(b.clone(), || authorize(&c, song, Some(&id)))
                .is_err()
        );
        assert_eq!(balance(&c, &a)["reserved"], 0);
        assert_eq!(balance(&c, &a)["available"], 100);
        assert_eq!(balance(&c, &b)["available"], 5);
    }
}

#[tokio::test]
async fn only_the_host_reviewers_exemption_applies() {
    // Reviewer status comes from process configuration. Isolate that setting
    // from tests that are running in parallel.
    let Ok(id) = std::env::var("PJEVO_PARTY_REVIEWER_TEST") else {
        let id = uid();
        let status = std::process::Command::new(std::env::current_exe().unwrap())
            .args(["--exact", std::thread::current().name().unwrap()])
            .env("PJEVO_PARTY_REVIEWER_TEST", &id)
            .env("PJEVO_REVIEWER_ID", &id)
            .status()
            .unwrap();
        assert!(status.success());
        return;
    };
    let (_temp, app, d) = setup();
    let (reviewer, guest) = {
        let c = app.conn.lock().unwrap();
        let reviewer = create_with_id(&c, true, id);
        let guest = create(&c, false);
        set_credits(&c, &guest, 0);
        set_credits(&c, &reviewer, 0);
        (reviewer, guest)
    };
    for (a, b) in [(&guest, &reviewer), (&reviewer, &guest)] {
        let host = call(&app, a, room(&d.song.id)).await.unwrap();
        let link = call(
            &app,
            b,
            json!({"action":"join","name":"TV","code":host["room"]["code"]}),
        )
        .await
        .unwrap();
        let ticket = uid();
        let first = turn(&app, b, &link, &ticket, "start", 0).await;
        if a.reviewer() {
            assert_eq!(first.unwrap()["unlimited"], false);
            turn(&app, b, &link, &ticket, "end", 11000).await.unwrap();
            assert_eq!(balance(&app.conn.lock().unwrap(), a)["available"], 0);
        } else {
            assert_eq!(first.unwrap_err().0, StatusCode::PAYMENT_REQUIRED);
        }
    }
}

#[tokio::test]
async fn guest_host_sign_in_releases_unused_rewards_before_merge() {
    let (_temp, app, d) = setup();
    let (a, b) = {
        let c = app.conn.lock().unwrap();
        let a = create(&c, false);
        set_credits(&c, &a, 0);
        c.execute(
            "INSERT INTO credit_ledger(id,owner,at,period,reason,monthly,earned)
             VALUES('reward',?,0,'','Test',0,2)",
            [&a.id],
        )
        .unwrap();
        (a, create(&c, true))
    };
    let host = call(&app, &a, room(&d.song.id)).await.unwrap();
    let tv = call(
        &app,
        &b,
        json!({"action":"join","name":"TV","code":host["room"]["code"]}),
    )
    .await
    .unwrap();
    turn(&app, &b, &tv, &uid(), "start", 0).await.unwrap();
    let c = app.conn.lock().unwrap();
    assert_eq!(balance(&c, &a)["earned"], 1);
    let tx = c.unchecked_transaction().unwrap();
    profile::merge(&tx, &a, &b.id).unwrap();
    tx.commit().unwrap();
    assert_eq!(balance(&c, &b)["earned"], 2);
    assert!(
        !c.prepare("SELECT 1 FROM party_rooms")
            .unwrap()
            .exists([])
            .unwrap()
    );
}
