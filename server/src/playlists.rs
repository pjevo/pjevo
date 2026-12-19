//! Shared local playlists. Check the revision and replace the ordered
//! membership under one write lock so a stale browser cannot erase edits.
use crate::{
    ApiError, Incoming,
    library::{App, uid, valid_id},
};
use anyhow::{Result, ensure};
use axum::{
    Json, Router,
    extract::{Path, Query, State},
    http::StatusCode,
    routing::{get, patch},
};
use rusqlite::{Connection, TransactionBehavior, params};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::collections::HashSet;

pub fn routes() -> Router<App> {
    Router::new()
        .route("/api/playlists", get(list).post(create))
        .route("/api/playlists/{id}", patch(edit).delete(remove))
}

pub fn schema(c: &Connection) -> Result<()> {
    c.execute_batch(
        "PRAGMA foreign_keys=ON;
         CREATE TABLE IF NOT EXISTS playlists(
            id TEXT PRIMARY KEY, name TEXT NOT NULL, revision INTEGER NOT NULL);
         CREATE TABLE IF NOT EXISTS playlist_songs(
            playlist TEXT NOT NULL REFERENCES playlists(id) ON DELETE CASCADE,
            song TEXT NOT NULL REFERENCES songs(id) ON DELETE CASCADE,
            position INTEGER NOT NULL,
            PRIMARY KEY(playlist,position), UNIQUE(playlist,song));
         CREATE INDEX IF NOT EXISTS playlists_by_song ON playlist_songs(song);
         CREATE TRIGGER IF NOT EXISTS playlist_song_removed BEFORE DELETE ON songs
         BEGIN
            UPDATE playlists SET revision=revision+1
            WHERE id IN (SELECT playlist FROM playlist_songs WHERE song=OLD.id);
         END;",
    )?;
    Ok(())
}

#[derive(Debug, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
struct Playlist {
    id: String,
    name: String,
    song_ids: Vec<String>,
    revision: i64,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Create {
    name: String,
    #[serde(default)]
    song_ids: Vec<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Changes {
    revision: i64,
    name: Option<String>,
    song_ids: Option<Vec<String>>,
}

#[derive(Deserialize)]
struct Delete {
    revision: i64,
}

fn name(input: &str) -> Result<String> {
    let value = input.trim();
    ensure!(
        (1..=80).contains(&value.chars().count()) && !value.chars().any(char::is_control),
        "Use a playlist name of 1 to 80 characters"
    );
    Ok(value.into())
}

fn read(c: &Connection, id: Option<&str>) -> Result<Vec<Playlist>> {
    let mut q = c.prepare_cached(
        "SELECT p.id,p.name,p.revision,
                json_group_array(s.song ORDER BY s.position) FILTER (WHERE s.song IS NOT NULL)
         FROM playlists p LEFT JOIN playlist_songs s ON s.playlist=p.id
         LEFT JOIN user_playlists u ON u.playlist=p.id
         WHERE (?1 IS NULL OR p.id=?1) AND u.owner IS ?2 GROUP BY p.id ORDER BY p.rowid DESC",
    )?;
    let mut rows = q.query(params![id, crate::accounts::owner()])?;
    let mut result = Vec::new();
    while let Some(row) = rows.next()? {
        result.push(Playlist {
            id: row.get(0)?,
            name: row.get(1)?,
            revision: row.get(2)?,
            song_ids: serde_json::from_str(&row.get::<_, String>(3)?)?,
        });
    }
    Ok(result)
}

fn current(c: &Connection, id: &str, revision: i64) -> crate::Result<Playlist> {
    if !valid_id(id) || revision < 1 {
        return Err(ApiError::bad("Invalid playlist ID or revision"));
    }
    let item = read(c, Some(id))?.pop().ok_or_else(ApiError::not_found)?;
    if item.revision != revision {
        return Err(ApiError(
            StatusCode::CONFLICT,
            "This playlist has changed. Refresh it before editing.".into(),
        ));
    }
    Ok(item)
}

fn replace_songs(c: &Connection, id: &str, songs: &[String]) -> Result<()> {
    ensure!(songs.len() <= 1000, "A playlist can hold up to 1,000 songs");
    let mut seen = HashSet::new();
    c.execute("DELETE FROM playlist_songs WHERE playlist=?", [id])?;
    let mut insert = c.prepare_cached(
        "INSERT INTO playlist_songs(playlist,song,position)
         SELECT ?1,id,?2 FROM songs WHERE id=?3",
    )?;
    for (position, song) in songs.iter().enumerate() {
        ensure!(
            seen.insert(song),
            "A song cannot appear twice in a playlist"
        );
        ensure!(
            valid_id(song) && insert.execute(params![id, position as i64, song])? == 1,
            "Unknown song ID"
        );
    }
    Ok(())
}

async fn list(State(app): State<App>) -> crate::Result<Json<Vec<Playlist>>> {
    Ok(Json(read(&app.conn.lock().unwrap(), None)?))
}

async fn create(State(app): State<App>, body: Incoming<Create>) -> crate::Result<Json<Playlist>> {
    let Json(input) = body?;
    let item = Playlist {
        id: uid(),
        name: name(&input.name)?,
        song_ids: input.song_ids,
        revision: 1,
    };
    let mut c = app.conn.lock().unwrap();
    let tx = c.transaction_with_behavior(TransactionBehavior::Immediate)?;
    tx.execute(
        "INSERT INTO playlists(id,name,revision) VALUES(?,?,?)",
        params![item.id, item.name, item.revision],
    )?;
    if let Some(owner) = crate::accounts::owner() {
        tx.execute(
            "INSERT INTO user_playlists VALUES(?,?)",
            params![item.id, owner],
        )?;
    }
    replace_songs(&tx, &item.id, &item.song_ids)?;
    tx.commit()?;
    Ok(Json(item))
}

async fn edit(
    State(app): State<App>,
    Path(id): Path<String>,
    body: Incoming<Changes>,
) -> crate::Result<Json<Playlist>> {
    let Json(input) = body?;
    if input.name.is_none() && input.song_ids.is_none() {
        return Err(ApiError::bad("Choose a name or songs to update"));
    }
    let mut c = app.conn.lock().unwrap();
    let tx = c.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let mut item = current(&tx, &id, input.revision)?;
    if let Some(new_name) = input.name {
        item.name = name(&new_name)?;
    }
    if let Some(songs) = input.song_ids {
        replace_songs(&tx, &id, &songs)?;
        item.song_ids = songs;
    }
    item.revision += 1;
    tx.execute(
        "UPDATE playlists SET name=?,revision=? WHERE id=?",
        params![item.name, item.revision, id],
    )?;
    tx.commit()?;
    Ok(Json(item))
}

async fn remove(
    State(app): State<App>,
    Path(id): Path<String>,
    Query(input): Query<Delete>,
) -> crate::Result<Json<Value>> {
    let mut c = app.conn.lock().unwrap();
    let tx = c.transaction_with_behavior(TransactionBehavior::Immediate)?;
    current(&tx, &id, input.revision)?;
    tx.execute("DELETE FROM playlists WHERE id=?", [id])?;
    tx.commit()?;
    Ok(Json(json!({"ok":true})))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{
        Upload,
        library::{Details, Library, save},
    };

    fn fixture() -> Result<(Upload, App)> {
        let tmp = Upload(std::env::temp_dir().join(uid()));
        let app = Library::open(&tmp.0)?;
        for id in ["first", "second", "waiting"] {
            let mut d = Details::fresh();
            d.song.id = id.into();
            if id == "waiting" {
                d.queue();
            } else {
                d.ready();
            }
            save(&app.conn.lock().unwrap(), &mut d)?;
        }
        Ok((tmp, app))
    }

    fn body<T: serde::de::DeserializeOwned>(data: Value) -> Incoming<T> {
        Ok(Json(serde_json::from_value(data).unwrap()))
    }

    #[tokio::test]
    async fn ordered_updates_survive_restart_and_reject_stale_edits_and_deletes() -> Result<()> {
        let (tmp, app) = fixture()?;
        let original = create(
            State(app.clone()),
            body(json!({
                "name":"  Saturday  ", "songIds":["waiting","second","first"]
            })),
        )
        .await
        .unwrap()
        .0;
        assert_eq!(original.name, "Saturday");
        assert_eq!(original.revision, 1);
        let path = || Path(original.id.clone());
        let renamed = edit(
            State(app.clone()),
            path(),
            body(json!({"revision":1,"name":"Sunday"})),
        )
        .await
        .unwrap()
        .0;
        assert_eq!(renamed.song_ids, original.song_ids);
        let stale = edit(
            State(app.clone()),
            path(),
            body(json!({"revision":1,"songIds":[]})),
        )
        .await
        .unwrap_err();
        assert_eq!(stale.0, StatusCode::CONFLICT);
        let reordered = edit(
            State(app.clone()),
            path(),
            body(json!({
                "revision":2,"songIds":["second","first","waiting"]
            })),
        )
        .await
        .unwrap()
        .0;
        assert_eq!(reordered.name, "Sunday");
        assert_eq!(reordered.revision, 3);
        drop(app);
        let app = Library::open(&tmp.0)?;
        let stale = remove(State(app.clone()), path(), Query(Delete { revision: 2 }))
            .await
            .unwrap_err();
        assert_eq!(stale.0, StatusCode::CONFLICT);
        assert_eq!(list(State(app.clone())).await.unwrap().0, [reordered]);
        let deleted = remove(State(app.clone()), path(), Query(Delete { revision: 3 }))
            .await
            .unwrap();
        assert_eq!(deleted.0, json!({"ok":true}));
        assert!(list(State(app.clone())).await.unwrap().0.is_empty());
        assert_eq!(app.get("waiting")?.song.status, "processing");
        assert!(
            !app.conn
                .lock()
                .unwrap()
                .prepare("SELECT 1 FROM playlist_songs")?
                .exists([])?
        );
        Ok(())
    }

    #[tokio::test]
    async fn deleting_a_song_updates_only_playlists_containing_it() -> Result<()> {
        let (_tmp, app) = fixture()?;
        for input in [
            json!({"name":"Full","songIds":["waiting","second","first"]}),
            json!({"name":"One","songIds":["second"]}),
            json!({"name":"Empty"}),
        ] {
            let _ = create(State(app.clone()), body(input)).await.unwrap();
        }
        app.delete("second")?;
        let rows = list(State(app.clone())).await.unwrap().0;
        assert_eq!(rows.len(), 3);
        assert_eq!(rows[0].revision, 1);
        assert_eq!(rows[1].revision, 2);
        assert!(rows[1].song_ids.is_empty());
        assert_eq!(rows[2].revision, 2);
        assert_eq!(rows[2].song_ids, ["waiting", "first"]);
        Ok(())
    }

    #[tokio::test]
    async fn invalid_membership_or_name_rolls_back_the_whole_write() -> Result<()> {
        let (_tmp, app) = fixture()?;
        for input in [
            json!({"name":"  "}),
            json!({"name":"é".repeat(81)}),
            json!({"name":"Unknown","songIds":["first","missing"]}),
        ] {
            let err = create(State(app.clone()), body(input)).await.unwrap_err();
            assert_eq!(err.0, StatusCode::BAD_REQUEST);
        }
        let original = create(
            State(app.clone()),
            body(json!({
                "name":"é".repeat(80),"songIds":["first","second"]
            })),
        )
        .await
        .unwrap()
        .0;
        let path = || Path(original.id.clone());
        for ids in [
            vec!["second", "second"],
            vec!["waiting", "../bad"],
            vec!["first"; 1001],
        ] {
            let err = edit(
                State(app.clone()),
                path(),
                body(json!({
                    "revision":1,"name":"Replacement","songIds":ids
                })),
            )
            .await
            .unwrap_err();
            assert_eq!(err.0, StatusCode::BAD_REQUEST);
        }
        assert_eq!(list(State(app.clone())).await.unwrap().0, [original]);
        Ok(())
    }
}
