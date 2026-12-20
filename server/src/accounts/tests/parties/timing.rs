use super::*;

fn timing(target: &Value, mut edits: Value) -> Value {
    edits["action"] = json!("timing");
    edits["device"] = target["self"].clone();
    edits["generation"] = target["room"]["track"]["generation"].clone();
    edits
}

#[tokio::test]
async fn remote_faders_preserve_the_clock_mix_and_shared_reservation() {
    let (_temp, app, d) = setup();
    let owner = create(&app.conn.lock().unwrap(), true);
    let guest = create(&app.conn.lock().unwrap(), false);
    let phone = call(&app, &owner, room(&d.song.id)).await.unwrap();
    let code = &phone["room"]["code"];
    let tv = call(
        &app,
        &guest,
        json!({"action":"join","name":"TV","code":code}),
    )
    .await
    .unwrap();
    let mobile = |p| call(&app, &owner, command(&phone, p));
    let screen = |p| call(&app, &guest, command(&tv, p));
    let ticket = uid();
    turn(&app, &guest, &tv, &ticket, "start", 0).await.unwrap();
    let held = balance(&app.conn.lock().unwrap(), &owner);
    assert_eq!(held["reserved"], 1);
    let before = balance(&app.conn.lock().unwrap(), &guest);

    // Both guests and the sponsor can adjust the current main device.
    screen(timing(&phone, json!({"lyricsMs":100})))
        .await
        .unwrap();
    let transferred = mobile(json!({"action":"main","device":tv["self"]}))
        .await
        .unwrap();
    assert!(transferred["room"].get("stageTiming").is_none());
    let phase = screen(json!({"action":"phase","trackRevision":1,"phase":0.024}))
        .await
        .unwrap();
    assert_eq!(
        mobile(timing(&phone, json!({"soundMs":200})))
            .await
            .unwrap_err()
            .0,
        StatusCode::CONFLICT
    );
    assert_eq!(
        mobile(timing(&tv, json!({"initialize":true,"soundMs":200})))
            .await
            .unwrap_err()
            .0,
        StatusCode::FORBIDDEN
    );
    let updated = mobile(timing(&tv, json!({"soundMs":-1500}))).await.unwrap();
    assert_eq!(updated["room"]["stageTiming"], json!({"soundMs":-1500}));
    let defaults = timing(
        &tv,
        json!({"initialize":true,"soundMs":100,"lyricsMs":1500}),
    );
    let initial = screen(defaults.clone()).await.unwrap();
    assert_eq!(
        initial["room"]["stageTiming"],
        json!({"soundMs":-1500,"lyricsMs":1500})
    );
    assert_eq!(screen(defaults).await.unwrap()["room"], initial["room"]);
    let watch = screen(json!({"action":"watch","revision":initial["room"]["revision"]}));
    let edit = mobile(timing(&tv, json!({"lyricsMs":0})));
    let (observed, reply) = timeout(Duration::from_secs(2), async {
        tokio::join!(biased; watch, edit)
    })
    .await
    .unwrap();
    let mut expected = phase["room"].clone();
    expected["stageTiming"] = json!({"soundMs":-1500,"lyricsMs":0});
    expected["revision"] = json!(phase["room"]["revision"].as_u64().unwrap() + 3);
    assert_eq!(observed.unwrap()["room"], expected);
    expected["isHost"] = json!(true);
    assert_eq!(reply.unwrap()["room"], expected);
    turn(&app, &guest, &tv, &ticket, "progress", 5000)
        .await
        .unwrap();
    assert_eq!(balance(&app.conn.lock().unwrap(), &owner), held);
    assert_eq!(balance(&app.conn.lock().unwrap(), &guest), before);
}

#[tokio::test]
async fn stage_offsets_have_distinct_song_and_device_lifetimes() {
    let (_temp, app, d) = setup();
    let a = create(&app.conn.lock().unwrap(), true);
    let b = create(&app.conn.lock().unwrap(), false);
    let phone = call(&app, &a, room(&d.song.id)).await.unwrap();
    let mobile = |p| call(&app, &a, command(&phone, p));
    let edits = json!({"lyricsMs":100,"soundMs":90});
    mobile(timing(&phone, edits.clone())).await.unwrap();
    let tv = call(
        &app,
        &b,
        json!({"action":"join","name":"TV","code":phone["room"]["code"]}),
    )
    .await
    .unwrap();
    assert_eq!(tv["room"]["stageTiming"], edits);
    for action in [
        json!({"action":"resume"}),
        json!({"action":"main","device":phone["self"]}),
        json!({"action":"transport","playing":false,"position":5,"trackRevision":1}),
        json!({"action":"transport","playing":true,"position":40,"trackRevision":2}),
    ] {
        assert_eq!(mobile(action).await.unwrap()["room"]["stageTiming"], edits);
    }
    let select =
        json!({"action":"select","song":d.song.id,"queue":[],"queueRevision":1,"trackRevision":3});
    let replay = mobile(select).await.unwrap();
    assert_eq!(replay["room"]["stageTiming"], json!({"soundMs":90}));
    assert_eq!(
        mobile(timing(&phone, edits.clone())).await.unwrap_err().0,
        StatusCode::CONFLICT
    );
    for sleep in [true, false] {
        mobile(json!({"action":"main","device":tv["self"]}))
            .await
            .unwrap();
        let mut current = timing(&tv, edits.clone());
        current["generation"] = json!(2);
        mobile(current).await.unwrap();
        let screen = |p| call(&app, &b, command(&tv, p));
        if sleep {
            app.conn
                .lock()
                .unwrap()
                .execute(
                    "UPDATE party_devices SET touched=0 WHERE id=?",
                    [tv["self"].as_str().unwrap()],
                )
                .unwrap();
        } else {
            screen(json!({"action":"leave"})).await.unwrap();
        }
        let back = mobile(json!({"action":"watch","revision":0}))
            .await
            .unwrap();
        assert_eq!(back["room"]["main"], phone["self"]);
        assert!(back["room"].get("stageTiming").is_none());
        assert_eq!(
            screen(timing(&replay, edits.clone())).await.unwrap_err().0,
            StatusCode::NOT_FOUND
        );
        if sleep {
            screen(json!({"action":"resume"})).await.unwrap();
        }
    }
}

#[tokio::test]
async fn invalid_stage_offsets_are_rejected_together() {
    let (_temp, app, d) = setup();
    let owner = create(&app.conn.lock().unwrap(), true);
    let mut empty = room(&d.song.id);
    empty["song"] = Value::Null;
    empty["playing"] = json!(false);
    let host = call(&app, &owner, empty).await.unwrap();
    let update = |p| call(&app, &owner, command(&host, timing(&host, p)));
    for invalid in [
        json!({}),
        json!({"soundMs":-1501}),
        json!({"soundMs":1501}),
        json!({"soundMs":20,"lyricsMs":0}),
    ] {
        assert_eq!(
            update(invalid).await.unwrap_err().0,
            StatusCode::BAD_REQUEST
        );
    }
    for invalid in [
        json!({"soundMs":0.2}),
        json!({"soundMs":1,"lyricsMs":null}),
        json!({"soundMs":false}),
        json!({"soundMs":0,"initialize":1}),
    ] {
        assert!(serde_json::from_value::<party::RequestBody>(timing(&host, invalid)).is_err());
    }
    let valid = update(json!({"soundMs":0})).await.unwrap();
    assert_eq!(valid["room"]["revision"], 2);
    assert_eq!(valid["room"]["stageTiming"], json!({"soundMs":0}));
}
