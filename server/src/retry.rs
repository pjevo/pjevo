//! Shared, durable provider cooldowns. Only explicit throttling goes through
//! this path. Missing matches and permanent acquisition errors keep their
//! normal handling.
use crate::library::{App, Library, Song, now};
use anyhow::Result;
use rusqlite::{Connection, OptionalExtension, params};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::collections::HashMap;

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Retry {
    pub provider: String,
    pub retry_at: u64,
    pub attempt: u32,
}

impl std::fmt::Display for Retry {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{} rate limited, retry scheduled", self.provider)
    }
}
impl std::error::Error for Retry {}

pub(crate) fn schema(c: &Connection) -> Result<()> {
    c.execute_batch(
        "CREATE TABLE IF NOT EXISTS provider_limits(
         provider TEXT PRIMARY KEY, retry_at INTEGER NOT NULL, attempt INTEGER NOT NULL);
         CREATE TABLE IF NOT EXISTS artwork_retries(
         song TEXT PRIMARY KEY REFERENCES songs(id) ON DELETE CASCADE);",
    )?;
    Ok(())
}

pub(crate) fn saved(c: &Connection, provider: &str) -> Result<Option<Retry>> {
    Ok(c.query_row(
        "SELECT retry_at,attempt FROM provider_limits WHERE provider=?",
        [provider],
        |r| {
            Ok(Retry {
                provider: provider.into(),
                retry_at: r.get::<_, i64>(0)?.max(0) as u64,
                attempt: r.get(1)?,
            })
        },
    )
    .optional()?)
}

pub(crate) fn record(c: &Connection, provider: &str, seconds: Option<u64>) -> Result<Retry> {
    record_at(c, provider, seconds, now())
}

fn record_at(c: &Connection, provider: &str, seconds: Option<u64>, at: u64) -> Result<Retry> {
    let previous = saved(c, provider)?;
    // Multiple in-flight requests can hit the same limit. Count the window
    // once and only extend it when a later server deadline requires it.
    let active = previous.as_ref().filter(|r| r.retry_at > at);
    let attempt = match &previous {
        Some(r) if active.is_some() => r.attempt,
        Some(r) if at.saturating_sub(r.retry_at) < 3_600_000 => r.attempt.saturating_add(1),
        _ => 1,
    };
    let default = (30u64 << (attempt - 1).min(6)).min(1800);
    let after = seconds
        .filter(|s| *s > 0)
        .unwrap_or(if active.is_some() { 0 } else { default });
    let retry_at = at
        .saturating_add(after.saturating_mul(1000))
        .min(8_640_000_000_000_000)
        .max(active.map_or(0, |r| r.retry_at));
    c.execute("INSERT INTO provider_limits(provider,retry_at,attempt) VALUES(?,?,?)
                ON CONFLICT(provider) DO UPDATE SET retry_at=excluded.retry_at,attempt=excluded.attempt",
              params![provider,retry_at as i64,attempt])?;
    Ok(Retry {
        provider: provider.into(),
        retry_at,
        attempt,
    })
}

pub(crate) fn recovered(c: &Connection, provider: &str) -> Result<()> {
    // A concurrent success must never cancel an active cooling period.
    c.execute(
        "DELETE FROM provider_limits WHERE provider=? AND retry_at<=?",
        params![provider, now() as i64],
    )?;
    Ok(())
}

pub(crate) struct Limits(HashMap<String, Retry>);
impl Limits {
    pub fn load(c: &Connection) -> Result<Self> {
        let mut q = c.prepare_cached(
            "SELECT provider,retry_at,attempt FROM provider_limits WHERE retry_at>?",
        )?;
        let limits = q
            .query_map([now() as i64], |r| {
                let provider: String = r.get(0)?;
                Ok((
                    provider.clone(),
                    Retry {
                        provider,
                        retry_at: r.get::<_, i64>(1)?.max(0) as u64,
                        attempt: r.get(2)?,
                    },
                ))
            })?
            .collect::<rusqlite::Result<_>>()?;
        Ok(Self(limits))
    }

    pub fn get(&self, provider: &str) -> Option<&Retry> {
        self.0.get(provider)
    }

    // Jobs without their own retry can also be affected by a shared limit.
    // Always try the alternative catalog if at least one is available.
    pub fn waiting(&self, lib: &Library, song: &Song, authorized: bool) -> Option<Retry> {
        if song.status != "processing" {
            return None;
        }
        // A desktop library can have pending provider limits when it moves
        // behind the proxy. Preserve the deadlines but ignore unused services.
        let service = crate::providers::enabled();
        if let Some(retry) = &song.retry
            && (service
                || match retry.provider.as_str() {
                    "video" | "music" | "artwork" => false,
                    "lrclib" => false,
                    key if key.starts_with("plugin:") => false,
                    _ => true,
                })
        {
            if let Some(current) = self.get(&retry.provider) {
                return Some(current.clone());
            }
            if retry.retry_at > now() {
                return Some(retry.clone());
            }
        }
        if !service || !authorized || self.0.is_empty() || !crate::library::valid_id(&song.id) {
            return None;
        }
        if let Some(download) = self.get("video")
            && crate::worker::eligible_download(lib, song)
        {
            return Some(download.clone());
        }
        if !song.has_lyrics
            && !song.instrumental
            && let (Some(a), Some(b)) = (self.get("music"), self.get("lrclib"))
            && lib.dir.join(&song.id).join("source").is_file()
            && !lib.dir.join(&song.id).join("lyrics.lrc").is_file()
        {
            return Some(if a.retry_at <= b.retry_at { a } else { b }.clone());
        }
        None
    }
}

pub(crate) fn cooldowns(app: &App) -> Result<Value> {
    let limits = Limits::load(&app.conn.lock().unwrap())?;
    let at = now();
    let mut result = json!({});
    for (provider, retry) in limits.0 {
        result[provider] = json!(retry.retry_at.saturating_sub(at).div_ceil(1000).max(1));
    }
    Ok(result)
}

// Python can report throttling alongside a valid result from the other
// catalog. Honor all provider limits even when this particular job can finish.
pub(crate) fn check_response(app: &App, value: &Value, usable: bool) -> Result<()> {
    // Reset escalation after a confirmed successful lookup. A no-match
    // response alone cannot establish that the provider recovered.
    if usable && let Some(credit) = value["credit"].as_str() {
        let c = app.conn.lock().unwrap();
        for (provider, label) in [("music", "Music catalog"), ("lrclib", "LRCLIB #")] {
            if credit.contains(label) {
                recovered(&c, provider)?;
            }
        }
    }
    let Some(first) = value.get("rateLimit") else {
        return Ok(());
    };
    let signals = value["rateLimits"]
        .as_array()
        .map(Vec::as_slice)
        .unwrap_or(std::slice::from_ref(first));
    let c = app.conn.lock().unwrap();
    let mut waits = Vec::new();
    for signal in signals {
        let Some(provider @ ("music" | "lrclib" | "astra")) = signal["provider"].as_str() else {
            continue;
        };
        let retry = if signal["known"] == true {
            // The helper may have spent time on another provider. Never
            // restart the countdown from its input or treat expiry as a miss.
            saved(&c, provider)?.unwrap_or(Retry {
                provider: provider.into(),
                retry_at: now(),
                attempt: 1,
            })
        } else {
            record(&c, provider, signal["retryAfter"].as_u64())?
        };
        waits.push(retry);
    }
    if !usable && let Some(retry) = waits.into_iter().min_by_key(|r| r.retry_at) {
        return Err(retry.into());
    }
    Ok(())
}

pub(crate) fn after_header(line: &str) -> Option<u64> {
    let (name, value) = line.split_once(':')?;
    if !name.trim().eq_ignore_ascii_case("retry-after") {
        return None;
    }
    let value = value.trim();
    value.parse().ok().or_else(|| {
        let date = httpdate::parse_http_date(value).ok()?;
        Some(
            date.duration_since(std::time::SystemTime::now())
                .unwrap_or_default()
                .as_millis()
                .div_ceil(1000) as u64,
        )
    })
}

pub(crate) fn next_wake(app: &App) -> Option<std::time::Duration> {
    let at = now() as i64;
    let next = app
        .conn
        .lock()
        .unwrap()
        .query_row(
            "SELECT min(retry_at) FROM provider_limits WHERE retry_at>?",
            [at],
            |r| r.get::<_, Option<i64>>(0),
        )
        .ok()??;
    Some(std::time::Duration::from_millis(
        (next - at).min(300_000) as u64
    ))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{
        Upload,
        library::{Details, save, uid},
    };
    use axum::extract::State;
    use std::{env, fs};

    #[test]
    fn backoff_counts_windows_not_concurrent_responses() -> Result<()> {
        let c = Connection::open_in_memory()?;
        schema(&c)?;
        let first = record_at(&c, "video", None, 10)?;
        assert_eq!((first.attempt, first.retry_at), (1, 30010));
        assert_eq!(record_at(&c, "video", None, 120)?, first);
        let extended = record_at(&c, "video", Some(65), 150)?;
        assert_eq!((extended.attempt, extended.retry_at), (1, 65150));
        assert_eq!(record_at(&c, "video", Some(1), 200)?, extended);
        let mut at = extended.retry_at;
        for seconds in [60, 120, 240, 480, 960, 1800, 1800] {
            let next = record_at(&c, "video", None, at)?;
            assert_eq!(next.retry_at - at, seconds * 1000);
            at = next.retry_at;
        }
        let later = record_at(&c, "video", Some(7200), at)?;
        assert_eq!(later.retry_at - at, 7_200_000);
        assert_eq!(
            record_at(&c, "video", None, later.retry_at + 3_600_000)?.attempt,
            1
        );
        assert_eq!(after_header("retry-after: 72"), Some(72));
        assert_eq!(
            after_header("Retry-After: Sun, 06 Nov 1994 08:49:37 GMT"),
            Some(0)
        );
        assert_eq!(after_header("Retry-After: abc"), None);
        Ok(())
    }

    #[test]
    fn alternate_match_records_cooldown_without_deferring_this_job() -> Result<()> {
        let root = Upload(env::temp_dir().join(uid()));
        let app = Library::open(&root.0)?;
        let response = json!({"rateLimit":{"provider":"music","retryAfter":600}});
        check_response(&app, &response, true)?;
        let until = saved(&app.conn.lock().unwrap(), "music")?.unwrap();
        recovered(&app.conn.lock().unwrap(), "music")?;
        let known = json!({"rateLimit":{"provider":"music","retryAfter":9999,"known":true}});
        let error = check_response(&app, &known, false).unwrap_err();
        assert_eq!(error.downcast_ref::<Retry>(), Some(&until));
        let both = json!({"rateLimit":known["rateLimit"],"rateLimits":[known["rateLimit"],{"provider":"lrclib","retryAfter":10}]});
        let error = check_response(&app, &both, false).unwrap_err();
        assert_eq!(error.downcast_ref::<Retry>().unwrap().provider, "lrclib");
        assert_eq!(saved(&app.conn.lock().unwrap(), "music")?, Some(until));
        assert!(next_wake(&app).unwrap().as_secs() <= 10);
        Ok(())
    }

    #[tokio::test]
    async fn cooldown_survives_restart_and_leaves_local_work_runnable() -> Result<()> {
        if crate::providers::run_with_service()? {
            return Ok(());
        }
        let root = Upload(env::temp_dir().join(uid()));
        let app = Library::open(&root.0)?;
        for (i, key) in ["download", "cached", "supplied", "local"]
            .iter()
            .enumerate()
        {
            let mut d = Details::fresh();
            d.song.id = key.to_string();
            d.song.created_at = i as u64;
            d.queue();
            if *key != "local" {
                d.song.external_id = Some(format!("testvideo{i:02}"));
                app.conn
                    .lock()
                    .unwrap()
                    .execute("INSERT INTO acquisition VALUES(?)", [key])?;
            }
            if *key != "download" {
                let folder = app.dir.join(key);
                fs::create_dir(&folder)?;
                fs::write(folder.join("source"), b"audio")?;
                if *key == "supplied" {
                    fs::write(folder.join("lyrics.lrc"), b"[00:01] line")?;
                }
            }
            save(&app.conn.lock().unwrap(), &mut d)?;
        }
        app.prioritize("download")?;
        let wait = record(&app.conn.lock().unwrap(), "video", Some(3600))?;
        drop(app);
        let app = Library::open(&root.0)?;
        assert_eq!(app.next()?.as_deref(), Some("cached"));
        record(&app.conn.lock().unwrap(), "music", Some(60))?;
        assert_eq!(app.next()?.as_deref(), Some("cached"));
        record(&app.conn.lock().unwrap(), "lrclib", Some(120))?;
        assert_eq!(app.next()?.as_deref(), Some("supplied"));
        let rows = crate::songs(State(app.clone())).await.unwrap().0;
        let row = |id: &str| rows.iter().find(|row| row.song.id == id).unwrap();
        assert_eq!(row("download").song.retry.as_ref(), Some(&wait));
        assert!(!row("download").estimate.as_ref().unwrap().can_prioritize);
        assert_eq!(row("cached").song.retry.as_ref().unwrap().provider, "music");
        assert_eq!(
            row("supplied")
                .estimate
                .as_ref()
                .unwrap()
                .processing_position,
            1
        );
        assert_eq!(
            row("local").estimate.as_ref().unwrap().processing_position,
            2
        );
        app.conn
            .lock()
            .unwrap()
            .execute("UPDATE provider_limits SET retry_at=0", [])?;
        assert_eq!(app.next()?.as_deref(), Some("download"));
        Ok(())
    }
}
