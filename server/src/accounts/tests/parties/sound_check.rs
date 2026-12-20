use super::*;

async fn join(app: &App, guest: &User, stage: &Value) -> Value {
    call(
        app,
        guest,
        json!({"action":"join","name":"Guest","code":stage["room"]["code"]}),
    )
    .await
    .unwrap()
}

fn start(stage: &Value, revision: u32) -> Value {
    json!({"action":"soundCheck","device":stage["self"],"trackRevision":revision})
}

#[tokio::test]
async fn one_phone_can_schedule_and_confirm_a_live_measurement_without_playback() {
    let (_temp, app, d) = setup();
    let host = create(&app.conn.lock().unwrap(), true);
    let guest = create(&app.conn.lock().unwrap(), false);
    let mut paused = room(&d.song.id);
    paused["playing"] = json!(false);
    let tv = call(&app, &host, paused).await.unwrap();
    let phone = join(&app, &guest, &tv).await;
    let other = join(&app, &guest, &tv).await;
    let stage = |p| call(&app, &host, command(&tv, p));
    let mobile = |p| call(&app, &guest, command(&phone, p));
    let second = |p| call(&app, &guest, command(&other, p));
    let before = balance(&app.conn.lock().unwrap(), &host);
    let before_guest = balance(&app.conn.lock().unwrap(), &guest);
    let begin = start(&tv, 1);
    let mut cancel = begin.clone();
    cancel["cancel"] = json!(true);
    assert_eq!(
        stage(begin.clone()).await.unwrap_err().0,
        StatusCode::CONFLICT
    );
    for bad in [start(&tv, 2), start(&other, 1)] {
        assert_eq!(mobile(bad).await.unwrap_err().0, StatusCode::CONFLICT);
    }
    let seen = now();
    let (observed, reply) = timeout(Duration::from_secs(2), async {
        let watch = stage(json!({"action":"watch","revision":other["room"]["revision"]}));
        tokio::join!(biased; watch, mobile(begin.clone()))
    })
    .await
    .unwrap();
    let reply = reply.unwrap();
    let probe = &reply["room"]["soundCheck"];
    let at = probe["at"].as_i64().unwrap();
    assert!((seen..=now()).contains(&(at - 2800)));
    assert_eq!(probe, &json!({"from":phone["self"],"at":at}));
    assert_eq!(&observed.unwrap()["room"]["soundCheck"], probe);
    let mut expected = other["room"].clone();
    expected["revision"] = json!(4);
    expected["soundCheck"] = probe.clone();
    assert_eq!(reply["room"], expected);
    for action in [begin.clone(), cancel.clone()] {
        assert_eq!(second(action).await.unwrap_err().0, StatusCode::CONFLICT);
    }
    let mut finish = cancel.clone();
    finish["at"] = json!(at - 1);
    assert_eq!(
        mobile(finish.clone()).await.unwrap_err().0,
        StatusCode::CONFLICT
    );
    finish["at"] = json!(at);
    let done = mobile(finish.clone()).await.unwrap();
    assert_eq!(done["room"]["revision"], 5);
    assert!(done["room"].get("soundCheck").is_none());
    assert_eq!(mobile(finish).await.unwrap_err().0, StatusCode::CONFLICT);
    assert_eq!(mobile(cancel.clone()).await.unwrap()["room"], done["room"]);
    for _ in 1..10 {
        mobile(begin.clone()).await.unwrap();
        mobile(cancel.clone()).await.unwrap();
    }
    assert_eq!(
        second(begin).await.unwrap_err().0,
        StatusCode::TOO_MANY_REQUESTS
    );
    assert_eq!(balance(&app.conn.lock().unwrap(), &host), before);
    assert_eq!(balance(&app.conn.lock().unwrap(), &guest), before_guest);
}

#[tokio::test]
async fn checks_expire_and_follow_stage_and_track_changes() {
    let (_temp, app, d) = setup();
    let host = create(&app.conn.lock().unwrap(), true);
    let guest = create(&app.conn.lock().unwrap(), false);
    let tv = call(&app, &host, room(&d.song.id)).await.unwrap();
    let phone = join(&app, &guest, &tv).await;
    let stage = |p| call(&app, &host, command(&tv, p));
    let mobile = |p| call(&app, &guest, command(&phone, p));
    assert_eq!(
        mobile(start(&tv, 1)).await.unwrap_err().0,
        StatusCode::CONFLICT
    );
    let pause = |revision| json!({"action":"transport","trackRevision":revision,"position":1,"playing":false});
    stage(pause(1)).await.unwrap();
    let begin = || mobile(start(&tv, 2));
    begin().await.unwrap();
    app.conn
        .lock()
        .unwrap()
        .execute(
            "UPDATE party_rooms SET body=json_set(body,'$.soundCheck.at',?)",
            [now() - 4500],
        )
        .unwrap();
    let watch = || stage(json!({"action":"watch","revision":0}));
    assert!(watch().await.unwrap()["room"].get("soundCheck").is_none());
    let live = begin().await.unwrap();
    let timing = |field: &str| {
        let mut p = json!({"action":"timing","device":tv["self"],"generation":1});
        p[field] = json!(100);
        stage(p)
    };
    let lyrics = timing("lyricsMs").await.unwrap();
    assert_eq!(lyrics["room"]["soundCheck"], live["room"]["soundCheck"]);
    let edited = timing("soundMs").await.unwrap();
    assert!(edited["room"].get("soundCheck").is_none());
    begin().await.unwrap();
    let changed = stage(json!({"action":"main","device":phone["self"]}))
        .await
        .unwrap();
    assert!(changed["room"].get("soundCheck").is_none());
    stage(json!({"action":"main","device":tv["self"]}))
        .await
        .unwrap();
    begin().await.unwrap();
    assert!(
        stage(pause(2)).await.unwrap()["room"]
            .get("soundCheck")
            .is_none()
    );
    mobile(start(&tv, 3)).await.unwrap();
    let next = stage(
        json!({"action":"select","song":d.song.id,"queue":[],"queueRevision":1,"trackRevision":3}),
    )
    .await
    .unwrap();
    assert!(next["room"].get("soundCheck").is_none());
}

#[tokio::test]
async fn empty_stage_and_malformed_requests_do_not_schedule_tones() {
    let (_temp, app, d) = setup();
    let host = create(&app.conn.lock().unwrap(), true);
    let mut empty = room(&d.song.id);
    empty["song"] = Value::Null;
    empty["playing"] = json!(false);
    let tv = call(&app, &host, empty).await.unwrap();
    let phone = join(&app, &host, &tv).await;
    let mobile = |p| call(&app, &host, command(&phone, p));
    let mut request = start(&tv, 1);
    assert_eq!(
        mobile(request.clone()).await.unwrap_err().0,
        StatusCode::CONFLICT
    );
    request["at"] = json!(1);
    assert_eq!(
        mobile(request.clone()).await.unwrap_err().0,
        StatusCode::BAD_REQUEST
    );
    request["cancel"] = json!(true);
    for bad in [Value::Null, json!(1.5), json!(false)] {
        request["at"] = bad;
        assert!(serde_json::from_value::<party::RequestBody>(request.clone()).is_err());
    }
}

#[tokio::test]
async fn sleeping_or_leaving_stops_checks_only_for_the_involved_devices() {
    let (_temp, app, d) = setup();
    let host = create(&app.conn.lock().unwrap(), true);
    let guest = create(&app.conn.lock().unwrap(), false);
    let mut paused = room(&d.song.id);
    paused["playing"] = json!(false);
    let tv = call(&app, &host, paused).await.unwrap();
    let phone = join(&app, &guest, &tv).await;
    let other = join(&app, &guest, &tv).await;
    let stage = |p| call(&app, &host, command(&tv, p));
    let mobile = |p| call(&app, &guest, command(&phone, p));
    let begin = || mobile(start(&tv, 1));
    let watch = json!({"action":"watch","revision":0});
    let first = begin().await.unwrap();
    call(&app, &guest, command(&other, json!({"action":"leave"})))
        .await
        .unwrap();
    assert_eq!(
        stage(watch.clone()).await.unwrap()["room"]["soundCheck"],
        first["room"]["soundCheck"]
    );
    let sleep = |member: &Value| {
        app.conn
            .lock()
            .unwrap()
            .execute(
                "UPDATE party_devices SET touched=0 WHERE id=?",
                [member["self"].as_str().unwrap()],
            )
            .unwrap();
    };
    sleep(&phone);
    assert!(
        stage(watch.clone()).await.unwrap()["room"]
            .get("soundCheck")
            .is_none()
    );
    assert_eq!(begin().await.unwrap_err().0, StatusCode::NOT_FOUND);
    mobile(json!({"action":"resume"})).await.unwrap();
    begin().await.unwrap();
    sleep(&tv);
    assert!(
        mobile(watch.clone()).await.unwrap()["room"]
            .get("soundCheck")
            .is_none()
    );
    stage(json!({"action":"resume"})).await.unwrap();
    stage(json!({"action":"main","device":tv["self"]}))
        .await
        .unwrap();
    begin().await.unwrap();
    mobile(json!({"action":"leave"})).await.unwrap();
    assert!(
        stage(watch).await.unwrap()["room"]
            .get("soundCheck")
            .is_none()
    );
}
