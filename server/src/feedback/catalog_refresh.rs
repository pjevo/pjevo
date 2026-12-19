//! Recheck acquired recordings with draft or missing lyrics when the app is idle.
//! A miss never runs speech recognition, submits feedback or edits a recording.
use super::*;
use crate::worker::{CatalogMatch, catalog_timings};

const DAY: u64 = 86_400_000;

pub(crate) fn mark_checked(c: &Connection, id: &str, at: u64) -> Result<()> {
    c.execute(
        "INSERT INTO catalog_checks(song,checked_at) VALUES(?1,?2)
         ON CONFLICT(song) DO UPDATE SET checked_at=excluded.checked_at",
        params![id, at as i64],
    )?;
    Ok(())
}

fn eligible(d: &Details) -> bool {
    d.song.status == "ready"
        && !d.song.instrumental
        && !d.lyrics_edited
        && (d.lyrics_draft || d.lyrics.is_empty())
        && valid_id(&d.song.id)
        && d.song
            .external_id
            .as_deref()
            .is_some_and(crate::providers::valid_external_id)
}

fn due(app: &App, at: u64) -> Result<Option<Details>> {
    let c = app.conn.lock().unwrap();
    // A restore is an explicit choice. Do not silently undo it on the next pass.
    // Check only the current job. Historical previews are immutable snapshots.
    let id: Option<String> = c.query_row(
        "SELECT s.id FROM songs s JOIN acquisition a ON a.id=s.id
          LEFT JOIN catalog_checks h ON h.song=s.id
          WHERE COALESCE(h.checked_at,0)<=?1
            AND length(s.video) BETWEEN 1 AND 145
            AND json_extract(s.body,'$.status')='ready'
            AND NOT COALESCE(json_extract(s.body,'$.instrumental'),0)
            AND NOT COALESCE(json_extract(s.body,'$.lyricsEdited'),0)
            AND (json_extract(s.body,'$.lyricsDraft') OR json_array_length(s.body,'$.lyrics')=0)
            AND COALESCE((SELECT status FROM repairs WHERE song=s.id ORDER BY rowid DESC LIMIT 1),'')
                NOT IN ('pending','queued','processing','review','reverted')
          ORDER BY COALESCE(h.checked_at,0),s.rowid LIMIT 1",
        [at.saturating_sub(DAY) as i64], |row| row.get(0)
    ).optional()?;
    let Some(id) = id else { return Ok(None) };
    mark_checked(&c, &id, at)?;
    Ok(find(&c, &id)?.filter(eligible))
}

fn apply_match(app: &App, before: &Details, lyrics: Vec<Line>, source: &str) -> Result<bool> {
    let id = &before.song.id;
    if !eligible(before) || !lyric_context::authorized(app, &before.song)? {
        return Ok(false);
    }
    let provider = if source.starts_with("Music catalog · ") {
        "Music catalog"
    } else if source.starts_with("Line timing · LRCLIB #")
        || source.starts_with("Word timing · LRCLIB #")
    {
        "LRCLIB"
    } else {
        return Ok(false);
    };
    let mut c = app.conn.lock().unwrap();
    let tx = c.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let Some(d) = find(&tx, id)? else {
        return Ok(false);
    };
    if !eligible(&d)
        || before.song.external_id != d.song.external_id
        || before.song.title != d.song.title
        || before.song.album != d.song.album
        || before.song.artist != d.song.artist
        || before.song.duration != d.song.duration
        || Version::current(before) != Version::current(&d)
        || !tx
            .prepare("SELECT 1 FROM acquisition WHERE id=?")?
            .exists([id])?
        || latest(&tx, id)?.is_some_and(|r| {
            matches!(
                r.job.status.as_str(),
                "pending" | "queued" | "processing" | "review" | "reverted"
            )
        })
        || d.lyrics == lyrics
    {
        return Ok(false);
    }
    let mut item = Repair::queued(&d, vec!["missing_lyrics".into()], String::new(), None);
    let mut credit = format!("Lyrics repair · {provider}");
    for partner in ["LyricFind", "Musixmatch"] {
        if source.contains(partner) {
            credit.push_str(&format!(" · {partner}"));
        }
    }
    if source.starts_with("Word timing") {
        credit.push_str(" · Word timing");
    }
    item.job.preview_lyrics = true;
    item.job.set("applied", "Synced lyrics added");
    let location = if provider == "LRCLIB" {
        "on LRCLIB"
    } else {
        "in the music catalog"
    };
    item.job.summary = format!("Found synced lyrics for this recording {location}.");
    item.proposal = Some(Version {
        lyrics,
        draft: false,
        repair_credit: Some(credit),
        ..item.base.clone()
    });
    validate_switch(&app.dir, &d, &item)?;
    commit_version(app, tx, d, &item, item.proposal.as_ref().unwrap())?;
    Ok(true)
}

async fn step(app: &App) -> Result<u64> {
    if crate::vocals::busy(app)? {
        // Imports and repairs take priority. Resume promptly once they finish.
        return Ok(10);
    }
    let Some(d) = due(app, now())? else {
        return Ok(300);
    };
    if lyric_context::authorized(app, &d.song)? {
        match catalog_timings(app, &d.song).await {
            Ok(Some(CatalogMatch::Timed(lines, source))) => {
                apply_match(app, &d, lines, &source)?;
            }
            Err(error) => {
                let Some(wait) = error.downcast_ref::<crate::retry::Retry>() else {
                    return Err(error);
                };
                // due() reserves this recording for 24 hours. An incomplete
                // check should become eligible at the service deadline.
                mark_checked(
                    &app.conn.lock().unwrap(),
                    &d.song.id,
                    wait.retry_at.saturating_sub(DAY),
                )?;
                return Ok(wait
                    .retry_at
                    .saturating_sub(now())
                    .div_ceil(1000)
                    .clamp(8, 300));
            }
            _ => {}
        }
    }
    Ok(8)
}

pub async fn worker(app: App) {
    if !crate::providers::enabled() {
        return;
    }
    let mut wait = 15;
    loop {
        tokio::time::sleep(Duration::from_secs(wait)).await;
        wait = match step(&app).await {
            Ok(seconds) => seconds,
            Err(e) => {
                eprintln!("Catalog refresh failed: {e}");
                300
            }
        };
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    const SOURCE: &str = "Music catalog · Source: LyricFind";

    fn sample() -> Result<(Upload, App, Details, Vec<Line>)> {
        let tmp = Upload(std::env::temp_dir().join(uid()));
        let app = Library::open(&tmp.0)?;
        let mut d = Details::fresh();
        d.song.id = "test".into();
        d.song.external_id = Some("abcdefghi12".into());
        d.song.duration = 10.;
        d.ready();
        let folder = app.dir.join("test");
        fs::create_dir(&folder)?;
        d.audio.original = "/media/test/original.flac".into();
        fs::write(folder.join("original.flac"), b"audio")?;
        d.lyrics = vec![Line {
            start: 1.,
            end: 3.,
            text: "Draft".into(),
            words: vec![],
        }];
        d.lyrics_draft = true;
        d.transcription_model = Some("Whisper large-v3 turbo".into());
        let lines = vec![Line {
            start: 1.2,
            end: 3.1,
            text: "Correct".into(),
            words: vec![],
        }];
        save(&app.conn.lock().unwrap(), &mut d)?;
        Ok((tmp, app, d, lines))
    }

    #[tokio::test]
    async fn instrumentals_are_ready_and_excluded_from_background_work() -> Result<()> {
        let (_tmp, app, mut d, lines) = sample()?;
        d.lyrics.clear();
        d.lyrics_draft = false;
        d.transcription_model = None;
        d.song.instrumental = true;
        d.audio.lead = Some("/media/test/lead.flac".into());
        d.audio.backing = Some("/media/test/backing.flac".into());
        d.audio.instrumental = Some("/media/test/instrumental.flac".into());
        {
            let c = app.conn.lock().unwrap();
            save(&c, &mut d)?;
            c.execute("INSERT INTO acquisition VALUES ('test')", [])?;
        }
        let track = app.get("test")?;
        assert!(track.song.instrumental && track.song.has_stems && !track.song.has_lyrics);
        assert_eq!(visible_song(track.song).lyrics_stage, Some("instrumental"));
        assert!(vocals::backlog(&app)?.is_empty());
        assert!(due(&app, DAY)?.is_none());
        assert!(!apply_match(&app, &d, lines.clone(), SOURCE)?);
        let updated = app.change("test", |d| {
            d.lyrics = lines;
            d.lyrics_edited = true;
            Ok(())
        })?;
        assert!(updated.song.has_lyrics && !updated.song.instrumental);
        assert!(serde_json::to_value(updated)?.get("instrumental").is_none());
        assert_eq!(vocals::backlog(&app)?[0], "test");
        Ok(())
    }

    #[tokio::test]
    async fn catalog_updates_are_throttled_reversible_and_never_votes() -> Result<()> {
        let (_tmp, app, d, lines) = sample()?;
        assert!(due(&app, DAY)?.is_none());
        app.conn
            .lock()
            .unwrap()
            .execute("INSERT INTO acquisition VALUES ('test')", [])?;
        assert_eq!(due(&app, DAY)?, Some(d.clone()));
        assert!(due(&app, 2 * DAY - 1)?.is_none());
        assert_eq!(due(&app, 2 * DAY)?, Some(d.clone()));
        assert!(apply_match(&app, &d, lines.clone(), SOURCE)?);
        let current = app.get("test")?;
        assert_eq!(current.lyrics, lines);
        assert!(!current.lyrics_draft);
        assert!(due(&app, 3 * DAY)?.is_none());
        let report = report(&app.conn.lock().unwrap(), "test")?.0;
        assert_eq!(report["bad"], 0);
        let _ = decide(&app, "test", report["job"]["id"].as_str().unwrap(), true).unwrap();
        assert_eq!(app.get("test")?, d);
        assert!(due(&app, 3 * DAY)?.is_none());
        assert!(!apply_match(&app, &d, lines, SOURCE)?);
        Ok(())
    }

    #[test]
    fn rejects_edits_mismatches_and_concurrent_repairs() -> Result<()> {
        let (_tmp, app, d, lines) = sample()?;
        assert!(!apply_match(&app, &d, lines.clone(), SOURCE)?);
        app.conn
            .lock()
            .unwrap()
            .execute("INSERT INTO acquisition VALUES ('test')", [])?;
        assert!(!apply_match(
            &app,
            &d,
            lines.clone(),
            "Plain lyrics · Music catalog"
        )?);
        app.change("test", |s| {
            s.lyrics_edited = true;
            Ok(())
        })?;
        assert!(!apply_match(&app, &d, lines.clone(), SOURCE)?);
        assert!(due(&app, DAY)?.is_none());
        app.change("test", |s| {
            s.lyrics_edited = false;
            s.song.title = "New title".into();
            Ok(())
        })?;
        assert!(!apply_match(&app, &d, lines.clone(), SOURCE)?);
        let current = app.get("test")?;
        Repair::queued(&current, vec!["wrong_words".into()], String::new(), None)
            .store(&app.conn.lock().unwrap())?;
        assert!(due(&app, DAY)?.is_none());
        assert!(!apply_match(&app, &current, lines, SOURCE)?);
        assert_eq!(app.get("test")?, current);
        Ok(())
    }
}
