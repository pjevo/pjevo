use super::*;

fn scan(tv: &Value, phone: &Value) -> Value {
    command(phone, json!({"action":"tvPair","pairId":tv["pairId"]}))
}

fn receive(tv: &Value, action: &str) -> Value {
    json!({"action":action,"pairId":tv["pairId"],"receiver":tv["receiver"]})
}

#[tokio::test]
async fn tv_scan_only_shares_the_invite_and_does_not_interrupt_playback() {
    let (_temp, app, d) = setup();
    let (a, b) = {
        let c = app.conn.lock().unwrap();
        (create(&c, true), create(&c, false))
    };
    let phone = call(&app, &a, room(&d.song.id)).await.unwrap();
    let ticket = uid();
    turn(&app, &a, &phone, &ticket, "start", 0).await.unwrap();
    let before = balance(&app.conn.lock().unwrap(), &a);
    let mut changes = app.party_events.subscribe();
    let tv = call(&app, &b, json!({"action":"tvStart"})).await.unwrap();
    for field in ["pairId", "receiver"] {
        let key = tv[field].as_str().unwrap();
        assert_eq!(key.len(), 32);
        assert!(key.bytes().all(|n| n.is_ascii_hexdigit()));
    }
    assert_ne!(tv["pairId"], tv["receiver"]);
    assert_eq!(
        tv["expires"].as_i64().unwrap() - tv["now"].as_i64().unwrap(),
        180_000
    );
    let poll = || call(&app, &b, receive(&tv, "tvStatus"));
    let pending = poll().await.unwrap();
    assert_eq!(pending, json!({"now":pending["now"]}));
    let pair = || call(&app, &a, scan(&tv, &phone));
    assert_eq!(pair().await.unwrap(), json!({"ok":true}));
    assert_eq!(pair().await.unwrap_err().0, StatusCode::NOT_FOUND);
    let code = &phone["room"]["code"];
    for _ in 0..2 {
        let result = poll().await.unwrap();
        assert_eq!(result, json!({"now":result["now"],"code":code}));
    }
    assert!(matches!(
        changes.try_recv(),
        Err(tokio::sync::broadcast::error::TryRecvError::Empty)
    ));
    let still = call(
        &app,
        &a,
        command(&phone, json!({"action":"watch","revision":0})),
    )
    .await
    .unwrap();
    assert_eq!(still["room"], phone["room"]);
    assert_eq!(balance(&app.conn.lock().unwrap(), &a), before);
    turn(&app, &a, &phone, &ticket, "progress", 5000)
        .await
        .unwrap();
    let joined = call(&app, &b, json!({"action":"join","name":"TV","code":code}))
        .await
        .unwrap();
    assert_eq!(joined["room"]["main"], phone["self"]);
    turn(&app, &b, &joined, &uid(), "start", 0).await.unwrap();
    let main = call(
        &app,
        &b,
        command(&joined, json!({"action":"main","device":joined["self"]})),
    )
    .await
    .unwrap();
    assert_eq!(main["room"]["main"], joined["self"]);
    assert_eq!(main["room"]["track"], phone["room"]["track"]);
    assert_eq!(balance(&app.conn.lock().unwrap(), &a), before);
    assert_eq!(balance(&app.conn.lock().unwrap(), &b)["reserved"], 0);
    call(&app, &a, command(&phone, json!({"action":"end"})))
        .await
        .unwrap();
    assert_eq!(poll().await.unwrap_err().0, StatusCode::NOT_FOUND);
}

#[tokio::test]
async fn tv_and_phone_credentials_are_session_bound_and_expire() {
    let (_temp, app, d) = setup();
    let (a, b, other) = {
        let c = app.conn.lock().unwrap();
        let b = create(&c, true);
        let mut other = b.clone();
        other.session.clear();
        rotate(&c, &mut other, true).unwrap();
        (create(&c, true), b, other)
    };
    let host = call(&app, &a, room(&d.song.id)).await.unwrap();
    let start = || call(&app, &b, json!({"action":"tvStart"}));
    let tv = start().await.unwrap();
    for action in ["tvStatus", "tvCancel"] {
        let mut bad = receive(&tv, action);
        assert_eq!(
            call(&app, &other, bad.clone()).await.unwrap_err().0,
            StatusCode::NOT_FOUND
        );
        bad["receiver"] = tv["pairId"].clone();
        assert_eq!(
            call(&app, &b, bad).await.unwrap_err().0,
            StatusCode::NOT_FOUND
        );
    }
    let mut bad = scan(&tv, &host);
    assert_eq!(
        call(&app, &b, bad.clone()).await.unwrap_err().0,
        StatusCode::NOT_FOUND
    );
    bad["token"] = json!(uid());
    assert_eq!(
        call(&app, &a, bad).await.unwrap_err().0,
        StatusCode::NOT_FOUND
    );
    assert_eq!(
        call(&app, &b, receive(&tv, "tvCancel")).await.unwrap(),
        json!({"ok":true})
    );
    assert_eq!(
        call(&app, &a, scan(&tv, &host)).await.unwrap_err().0,
        StatusCode::NOT_FOUND
    );
    assert_eq!(
        call(&app, &b, receive(&tv, "tvStatus"))
            .await
            .unwrap_err()
            .0,
        StatusCode::NOT_FOUND
    );
    let expired = start().await.unwrap();
    app.conn
        .lock()
        .unwrap()
        .execute("UPDATE tv_pairings SET expires=0", [])
        .unwrap();
    assert_eq!(
        call(&app, &a, scan(&expired, &host)).await.unwrap_err().0,
        StatusCode::NOT_FOUND
    );
    assert_eq!(
        call(&app, &b, receive(&expired, "tvStatus"))
            .await
            .unwrap_err()
            .0,
        StatusCode::NOT_FOUND
    );
    let revoked = start().await.unwrap();
    app.conn
        .lock()
        .unwrap()
        .execute("DELETE FROM sessions WHERE id=?", [&b.session])
        .unwrap();
    assert_eq!(
        call(&app, &a, scan(&revoked, &host)).await.unwrap_err().0,
        StatusCode::NOT_FOUND
    );
}

#[tokio::test]
async fn tv_scan_from_a_sleeping_phone_checks_receiver_capacity_without_waking_phone() {
    let (_temp, app, d) = setup();
    let (a, b) = {
        let c = app.conn.lock().unwrap();
        (create(&c, true), create(&c, false))
    };
    let host = call(&app, &a, room(&d.song.id)).await.unwrap();
    let code = &host["room"]["code"];
    let join = || {
        call(
            &app,
            &b,
            json!({"action":"join","name":"Device","code":code}),
        )
    };
    let stage = join().await.unwrap();
    for _ in 0..10 {
        join().await.unwrap();
    }
    let tv = call(&app, &b, json!({"action":"tvStart"})).await.unwrap();
    let pair = || call(&app, &a, scan(&tv, &host));
    assert_eq!(pair().await.unwrap_err().0, StatusCode::CONFLICT);
    idle(&app, &host, 45_000);
    // Eleven guests still leave the final seat for the host.
    assert_eq!(pair().await.unwrap_err().0, StatusCode::CONFLICT);
    call(&app, &b, command(&stage, json!({"action":"leave"})))
        .await
        .unwrap();
    pair().await.unwrap();
    assert_eq!(
        call(&app, &b, receive(&tv, "tvStatus")).await.unwrap()["code"],
        *code
    );
    assert_eq!(
        call(
            &app,
            &a,
            command(&host, json!({"action":"watch","revision":0}))
        )
        .await
        .unwrap_err()
        .0,
        StatusCode::NOT_FOUND
    );
    call(&app, &b, receive(&tv, "tvCancel")).await.unwrap();
    assert_eq!(
        call(&app, &b, receive(&tv, "tvStatus"))
            .await
            .unwrap_err()
            .0,
        StatusCode::NOT_FOUND
    );
}

#[tokio::test]
async fn local_tv_pairing_uses_the_private_receiver_even_without_accounts() {
    let (_temp, app, d) = setup();
    let local = |p| {
        party::handle(
            State(app.clone()),
            Ok(Json(serde_json::from_value(p).unwrap())),
        )
    };
    let host = local(room(&d.song.id)).await.unwrap().0;
    let tv = local(json!({"action":"tvStart"})).await.unwrap().0;
    assert_eq!(local(scan(&tv, &host)).await.unwrap().0, json!({"ok":true}));
    assert_eq!(
        local(json!({"action":"tvStatus","pairId":tv["pairId"]}))
            .await
            .unwrap_err()
            .0,
        StatusCode::NOT_FOUND
    );
    assert_eq!(
        local(receive(&tv, "tvStatus")).await.unwrap().0["code"],
        host["room"]["code"]
    );
}

#[tokio::test]
async fn scans_are_throttled_and_polls_do_not_extend_an_abandoned_room() {
    let (_temp, app, d) = setup();
    let a = create(&app.conn.lock().unwrap(), true);
    let host = call(&app, &a, room(&d.song.id)).await.unwrap();
    let start = || call(&app, &a, json!({"action":"tvStart"}));
    let tv = start().await.unwrap();
    let pair = || call(&app, &a, scan(&tv, &host));
    pair().await.unwrap();
    for _ in 1..10 {
        start().await.unwrap();
    }
    assert_eq!(start().await.unwrap_err().0, StatusCode::TOO_MANY_REQUESTS);
    for _ in 1..30 {
        assert_eq!(pair().await.unwrap_err().0, StatusCode::NOT_FOUND);
    }
    assert_eq!(pair().await.unwrap_err().0, StatusCode::TOO_MANY_REQUESTS);
    let poll = || call(&app, &a, receive(&tv, "tvStatus"));
    idle(&app, &host, 45_000);
    assert_eq!(poll().await.unwrap()["code"], host["room"]["code"]);
    idle(&app, &host, 120_000);
    assert_eq!(poll().await.unwrap_err().0, StatusCode::NOT_FOUND);
}
