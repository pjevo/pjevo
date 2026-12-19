//! A browser profile gets one turn per round, regardless of tab count or
//! request volume. Queue membership is a hint, never a prerequisite for work.
use crate::{
    library::{Details, Library, now},
    retry::{Limits, Retry},
};
use anyhow::Result;
use rusqlite::{Connection, params};
use std::cmp::Reverse;
use std::collections::{HashMap, HashSet, VecDeque};

const QUEUE_LIFETIME: u64 = 15 * 60 * 1000;

pub fn schema(c: &Connection) -> Result<()> {
    c.execute_batch(
        "CREATE TABLE IF NOT EXISTS processing_queues(
          session TEXT PRIMARY KEY, snapshot TEXT NOT NULL, updated_at INTEGER NOT NULL,
          served INTEGER NOT NULL DEFAULT 0);",
    )?;
    Ok(())
}

pub fn snapshot(c: &Connection, session: &str, ids: &[String]) -> Result<()> {
    let at = now();
    c.execute(
        "DELETE FROM processing_queues WHERE updated_at<?",
        [at.saturating_sub(QUEUE_LIFETIME) as i64],
    )?;
    if ids.is_empty() {
        c.execute("DELETE FROM processing_queues WHERE session=?", [session])?;
    } else {
        c.execute(
            "INSERT INTO processing_queues(session,snapshot,updated_at) VALUES (?,?,?)
             ON CONFLICT(session) DO UPDATE SET snapshot=excluded.snapshot,updated_at=excluded.updated_at",
            params![session,serde_json::to_string(ids)?,at as i64],
        )?;
    }
    Ok(())
}

type Queue = (i64, VecDeque<String>);

fn live_queues(c: &Connection, available: &HashSet<&str>) -> Result<Vec<Queue>> {
    let mut q = c.prepare_cached(
        "SELECT rowid,snapshot FROM processing_queues WHERE updated_at>=? ORDER BY served,rowid",
    )?;
    let mut queues = Vec::new();
    for row in q.query_map([now().saturating_sub(QUEUE_LIFETIME) as i64], |r| {
        Ok((r.get::<_, i64>(0)?, r.get::<_, String>(1)?))
    })? {
        let (index, json) = row?;
        let mut ids: VecDeque<String> = serde_json::from_str(&json)?;
        ids.retain(|id| available.contains(id.as_str()));
        if !ids.is_empty() {
            queues.push((index, ids));
        }
    }
    Ok(queues)
}

// Only a completed import consumes a turn. Save the turn in the same
// transaction as the recording so a restart cannot skip or repeat a turn.
// A shared recording serves every queue where it was the next eligible song.
pub fn complete(c: &Connection, lib: &Library, song: &str) -> Result<()> {
    let jobs = load_jobs(c, lib)?;
    let available = jobs
        .iter()
        .filter(|j| j.wait.is_none())
        .map(|j| j.details.song.id.as_str())
        .collect();
    let turn: i64 = c.query_row(
        "SELECT COALESCE(MAX(served),0)+1 FROM processing_queues",
        [],
        |row| row.get(0),
    )?;
    for (row, ids) in live_queues(c, &available)? {
        if ids.front().is_some_and(|id| id == song) {
            c.execute(
                "UPDATE processing_queues SET served=? WHERE rowid=?",
                [turn, row],
            )?;
        }
    }
    Ok(())
}

// Return descending weights for the existing stable FIFO sort. Filtering
// before taking turns skips ready songs and temporarily blocked providers.
pub fn rank<'a>(
    c: &Connection,
    eligible: impl Iterator<Item = (&'a str, i64)>,
    running: &[String],
) -> Result<HashMap<String, i64>> {
    let mut manual = Vec::new();
    let mut available = HashSet::new();
    for (id, priority) in eligible {
        available.insert(id);
        let flight = running.iter().position(|key| key == id);
        if priority > 0 || flight.is_some() {
            // Reserve turns in completion order while a mix and a split
            // overlap. Each actual completion still commits its own turn.
            manual.push((flight.map(Reverse), priority, id));
        }
    }
    manual.sort_unstable_by_key(|item| Reverse(*item));
    let mut ahead = manual.into_iter().map(|(_, _, id)| id.to_owned());
    let mut queues = live_queues(c, &available)?;
    let mut result = HashMap::new();
    // Simulate each successful turn for estimates and work ahead. Several
    // queues may have the same head. Rotate those together in rowid order.
    while let Some(id) = ahead.next().or_else(|| queues.first()?.1.front().cloned()) {
        let score = (available.len() - result.len()) as i64;
        result.insert(id.clone(), score);
        let mut served = Vec::new();
        let mut waiting = Vec::new();
        for (index, mut queue) in queues {
            let turn = queue.front() == Some(&id);
            while queue.front().is_some_and(|song| result.contains_key(song)) {
                queue.pop_front();
            }
            if !queue.is_empty() {
                if turn {
                    served.push((index, queue))
                } else {
                    waiting.push((index, queue))
                }
            }
        }
        served.sort_unstable_by_key(|(index, _)| *index);
        waiting.extend(served);
        queues = waiting;
    }
    Ok(result)
}

pub struct Pending {
    pub details: Details,
    pub authorized: bool,
    pub wait: Option<Retry>,
    priority: i64,
}

fn load_jobs(c: &Connection, lib: &Library) -> Result<Vec<Pending>> {
    let limits = Limits::load(c)?;
    let mut query = c.prepare_cached(
        "SELECT songs.body, acquisition.id IS NOT NULL, COALESCE(sequence,0)
         FROM songs LEFT JOIN processing_priority USING(id) LEFT JOIN acquisition USING(id)
         WHERE json_extract(body,'$.status')='processing'
         ORDER BY json_extract(body,'$.createdAt'), songs.rowid",
    )?;
    let mut rows = query.query([])?;
    let mut jobs = vec![];
    while let Some(row) = rows.next()? {
        let details: Details = serde_json::from_str(row.get_ref(0)?.as_str()?)?;
        let authorized = row.get(1)?;
        jobs.push(Pending {
            wait: limits.waiting(lib, &details.song, authorized),
            details,
            authorized,
            priority: row.get(2)?,
        });
    }
    Ok(jobs)
}

pub fn pending(c: &Connection, lib: &Library, running: &[String]) -> Result<Vec<Pending>> {
    let mut jobs = load_jobs(c, lib)?;
    let scores = rank(
        c,
        jobs.iter()
            .filter(|j| j.wait.is_none())
            .map(|j| (j.details.song.id.as_str(), j.priority)),
        running,
    )?;
    jobs.sort_by_key(|j| {
        (
            j.wait.as_ref().map(|w| w.retry_at),
            Reverse(scores.get(&j.details.song.id).copied().unwrap_or_default()),
        )
    });
    Ok(jobs)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{
        Upload,
        library::{App, save, uid},
    };

    fn setup() -> Result<(Upload, App)> {
        let tmp = Upload(std::env::temp_dir().join(uid()));
        let app = Library::open(&tmp.0)?;
        let c = app.conn.lock().unwrap();
        for id in ["old", "b2", "b1", "a2", "a1", "shared", "c1"] {
            let mut d = Details::fresh();
            d.song.id = id.into();
            d.queue();
            save(&c, &mut d)?;
        }
        drop(c);
        Ok((tmp, app))
    }
    fn put(app: &App, session: &str, ids: &[&str]) -> Result<()> {
        snapshot(
            &app.conn.lock().unwrap(),
            session,
            &ids.iter().map(|s| s.to_string()).collect::<Vec<_>>(),
        )
    }
    fn order(app: &App, active: Option<&str>) -> Result<Vec<String>> {
        Ok(pending(
            &app.conn.lock().unwrap(),
            app,
            &active.map(String::from).into_iter().collect::<Vec<_>>(),
        )?
        .into_iter()
        .map(|job| job.details.song.id)
        .collect())
    }
    fn finish(app: &App, id: &str) -> Result<()> {
        app.change(id, |d| {
            d.ready();
            Ok(())
        })?;
        Ok(())
    }

    #[test]
    fn shared_heads_and_heartbeats_preserve_turns_across_restart() -> Result<()> {
        let (tmp, app) = setup()?;
        put(&app, "a", &["shared", "a1", "a2"])?;
        put(&app, "b", &["shared", "b1", "b2"])?;
        put(&app, "c", &["c1", "a1"])?;
        assert_eq!(
            order(&app, None)?,
            ["shared", "c1", "a1", "b1", "a2", "b2", "old"]
        );
        finish(&app, "shared")?;
        put(&app, "a", &["a1", "a2"])?;
        drop(app);
        let app = Library::open(&tmp.0)?;
        assert_eq!(order(&app, None)?, ["c1", "a1", "b1", "a2", "b2", "old"]);
        finish(&app, "c1")?;
        finish(&app, "a1")?;
        assert_eq!(order(&app, None)?, ["b1", "a2", "b2", "old"]);
        Ok(())
    }
    #[test]
    fn deeper_shared_song_does_not_consume_a_turn_and_stale_profiles_expire() -> Result<()> {
        let (_tmp, app) = setup()?;
        put(&app, "a", &["a1", "a2"])?;
        put(&app, "b", &["b1", "a1", "b2"])?;
        put(&app, "c", &["c1"])?;
        app.conn.lock().unwrap().execute(
            "UPDATE processing_queues SET updated_at=0 WHERE session='c'",
            [],
        )?;
        assert_eq!(
            order(&app, None)?,
            ["a1", "b1", "a2", "b2", "old", "shared", "c1"]
        );
        app.prioritize("shared")?;
        assert_eq!(
            order(&app, Some("a1"))?,
            ["a1", "shared", "b1", "a2", "b2", "old", "c1"]
        );
        finish(&app, "a1")?;
        assert_eq!(
            order(&app, None)?,
            ["shared", "b1", "a2", "b2", "old", "c1"]
        );
        Ok(())
    }
    #[test]
    fn skip_rate_limited_heads_without_blocking_a_queue_or_repeating_a_turn() -> Result<()> {
        if crate::providers::run_with_service()? {
            return Ok(());
        }
        let (_tmp, app) = setup()?;
        put(&app, "a", &["a1", "a2", "c1"])?;
        put(&app, "b", &["b1", "b2"])?;
        app.change("a1", |d| {
            d.song.retry = Some(Retry {
                provider: "video".into(),
                attempt: 1,
                retry_at: now() + 60_000,
            });
            Ok(())
        })?;
        assert_eq!(
            order(&app, None)?,
            ["a2", "b1", "c1", "b2", "old", "shared", "a1"]
        );
        finish(&app, "a2")?;
        assert_eq!(
            order(&app, None)?,
            ["b1", "c1", "b2", "old", "shared", "a1"]
        );
        app.change("a1", |d| {
            d.song.retry = None;
            Ok(())
        })?;
        assert_eq!(
            order(&app, None)?,
            ["b1", "a1", "b2", "c1", "old", "shared"]
        );
        Ok(())
    }
}
