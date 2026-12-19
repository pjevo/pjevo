//! Operator-only import of a checked catalog alignment. Never run startup
//! recovery here, apply a version, or submit feedback on a listener's behalf.
use super::*;
use std::io::Read;

const LIMIT: u64 = 8 * 1024 * 1024;

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Input {
    external_id: String,
    lyrics: Vec<Line>,
    credit: String,
    // Older workers kept a verified catalog preview marked as a machine draft.
    // Reclassify only an explicitly identified, independently verified preview.
    review_job_id: Option<String>,
}

const SUMMARY: &str = "Matched timed catalog lyrics to this recording. Compare the original draft with the proposed wording and timing. ";

// A server running during an upgrade can apply a new preview before it knows
// the optional credit field. Recover attribution on read, without touching
// the stored version used to detect conflicts and restore the old lyrics.
pub fn attach_legacy_credit(app: &App, d: &mut Details) {
    if d.repair_credit.is_some() || d.lyrics_edited {
        return;
    }
    let Ok(Some(item)) = latest(&app.conn.lock().unwrap(), &d.song.id) else {
        return;
    };
    if item.job.status != "applied"
        || !item.job.preview_lyrics
        || item.proposal.as_ref() != Some(&Version::current(d))
    {
        return;
    }
    let label = if let Some(source) = item
        .job
        .summary
        .strip_prefix(SUMMARY)
        .and_then(|v| v.strip_suffix('.'))
    {
        format!("Lyrics repair · {source}")
    } else if item.job.summary.starts_with("Whisper large-v3 turbo.") {
        let mut label = String::from("Lyrics repair · Whisper large-v3 turbo");
        if item
            .job
            .summary
            .contains("Found timed lyrics for this recording on LRCLIB.")
        {
            label.push_str(" · LRCLIB");
        } else if item
            .job
            .summary
            .contains("Found timed lyrics for this recording on Music catalog.")
            || item
                .job
                .summary
                .contains("Found timed lyrics for this recording in the music catalog.")
        {
            label.push_str(" · Music catalog");
        }
        d.repair_credit = Some(label);
        return;
    } else {
        return;
    };
    if trusted_credit(&label) {
        d.repair_credit = Some(label);
    }
}

fn trusted_credit(label: &str) -> bool {
    let Some(sources) = label.strip_prefix("Lyrics repair · ") else {
        return false;
    };
    let mut catalog = false;
    for name in sources.split(" · ") {
        match name {
            "Music catalog" | "LyricFind" | "Musixmatch" | "LRCLIB" => catalog = true,
            "Whisper large-v3 turbo" | "Whisper base" => (),
            _ => return false,
        }
    }
    catalog && label.len() <= 180
}

fn review_target(
    c: &Connection,
    d: &Details,
    queued: Option<&str>,
    input: &Input,
) -> Result<Repair> {
    let id = d.song.id.as_str();
    let review = input.review_job_id.as_deref();
    ensure!(review.is_none() || queued.is_none(), "Specify only one job");
    // Only the latest review can be previewed or applied. A superseded
    // review is history, but every pending or running worker still blocks us.
    ensure!(
        !c.prepare(
            "SELECT 1 FROM repairs WHERE song=?1
                    AND (status IN ('pending','processing')
                      OR (status='queued' AND id IS NOT ?2)
                      OR (status='review' AND id IS NOT ?3
                          AND rowid=(SELECT MAX(rowid) FROM repairs WHERE song=?1)))"
        )?
        .exists(params![id, queued, review])?,
        "This song already has a check in progress or a preview awaiting review"
    );
    if let Some(job) = review {
        let item = latest(c, id)?.context("No preview for this song")?;
        let proposed = item.proposal.as_ref().context("Missing lyric preview")?;
        ensure!(
            valid_id(job)
                && item.job.id == job
                && item.song == id
                && item.job.status == "review"
                && c.prepare("SELECT 1 FROM repairs WHERE id=? AND song=? AND status='review'")?
                    .exists([job, id])?
                && item.base == Version::current(d)
                && item.job.preview_lyrics
                && !item.job.preview_audio
                && !item.job.reasons.is_empty()
                && item
                    .job
                    .reasons
                    .iter()
                    .all(|r| matches!(r.as_str(), "wrong_words" | "missing_lyrics"))
                && proposed.audio == item.base.audio
                && proposed.draft
                && !proposed.edited
                && proposed.repair_credit.is_none()
                && proposed.lyrics == input.lyrics,
            "Expected the same uncredited lyric-only preview, including its timestamps"
        );
        return Ok(item);
    }
    let Some(job) = queued else {
        return Ok(Repair::queued(
            d,
            vec!["wrong_words".into()],
            String::new(),
            None,
        ));
    };
    let item = latest(c, id)?.context("No queued feedback for this song")?;
    ensure!(
        item.job.id == job
            && item.song == id
            && item.job.status == "queued"
            && c.prepare("SELECT 1 FROM repairs WHERE id=? AND song=? AND status='queued'")?
                .exists([job, id])?,
        "The requested feedback is not the latest queued check"
    );
    ensure!(
        item.base == Version::current(d)
            && item.proposal.is_none()
            && !item.job.preview_audio
            && !item.job.preview_lyrics
            && !item.job.reasons.is_empty()
            && item
                .job
                .reasons
                .iter()
                .all(|r| matches!(r.as_str(), "wrong_words" | "missing_lyrics")),
        "Expected an unchanged draft with only wording or missing lyric reports"
    );
    Ok(item)
}

pub fn stage(data: &FsPath, id: &str, queued: Option<&str>, input: impl Read) -> Result<Value> {
    ensure!(valid_id(id), "Invalid song ID");
    ensure!(queued.is_none_or(valid_id), "Invalid queued job ID");
    let mut bytes = vec![];
    input.take(LIMIT + 1).read_to_end(&mut bytes)?;
    ensure!(bytes.len() as u64 <= LIMIT, "Catalog preview is too large");
    let input: Input = serde_json::from_slice(&bytes).map_err(|_| {
        anyhow::anyhow!("Expected one JSON object with externalId, lyrics and credit on stdin")
    })?;
    ensure!(
        valid_id(&input.external_id) && input.external_id.len() == 11,
        "Invalid external ID"
    );
    ensure!(
        trusted_credit(&input.credit),
        "Unrecognized catalog repair credit"
    );

    // Read the draft and stage a single review in one write transaction. The
    // worker and UI cannot change the base between the guard and the insert.
    let mut c = Connection::open_with_flags(
        data.join("library.sqlite3"),
        OpenFlags::SQLITE_OPEN_READ_WRITE,
    )
    .context("Open an existing Pjevo library with PJEVO_DATA")?;
    c.busy_timeout(Duration::from_secs(3))?;
    c.pragma_update(None, "foreign_keys", true)?;
    let tx = c.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let d = find(&tx, id)?.context("Song not found")?;
    ensure!(
        d.song.id == id && d.song.status == "ready",
        "Track must be ready"
    );
    ensure!(
        d.song.external_id.as_deref() == Some(input.external_id.as_str()),
        "External ID does not match this recording"
    );
    ensure!(
        d.lyrics_draft && !d.lyrics_edited && !d.lyrics.is_empty(),
        "Only an unedited lyric draft can receive a catalog preview"
    );
    let mut item = review_target(&tx, &d, queued, &input)?;
    verify_urls(&data.join("songs"), id, &d.audio)?;
    check_fix(&input.lyrics, d.song.duration)?;
    ensure!(input.lyrics != d.lyrics, "Catalog lyrics are unchanged");
    ensure!(
        input.lyrics.iter().all(|l| l
            .words
            .iter()
            .all(|w| w.end > w.start && w.text.len() <= 8192)
            && l.words
                .windows(2)
                .all(|pair| pair[0].start <= pair[1].start)),
        "Check catalog word timing and order"
    );

    let source = input.credit.trim_start_matches("Lyrics repair · ");
    item.job.summary = format!("{SUMMARY}{source}.");
    item.proposal = Some(Version {
        lyrics: input.lyrics,
        draft: false,
        repair_credit: Some(input.credit),
        ..item.base.clone()
    });
    item.job.set("review", "Ready to compare");
    item.job.preview_lyrics = true;
    item.store(&tx)?;
    tx.commit()?;
    Ok(json!({"songId":id, "jobId":item.job.id, "status":"review"}))
}

#[cfg(test)]
mod tests {
    use super::*;

    const VIDEO: &str = "abcdefghijk";
    const LABEL: &str = "Lyrics repair · Music catalog · LyricFind · Whisper large-v3 turbo";

    fn fixture() -> Result<(Upload, App)> {
        let tmp = Upload(std::env::temp_dir().join(uid()));
        let app = Library::open(&tmp.0)?;
        let mut d = Details::fresh();
        d.song.id = "demo".into();
        d.song.external_id = Some(VIDEO.into());
        d.song.duration = 10.;
        d.ready();
        let folder = app.dir.join("demo");
        fs::create_dir(&folder)?;
        for name in ["original", "lead", "backing", "instrumental"] {
            fs::write(folder.join(format!("{name}.flac")), b"test")?;
        }
        d.audio = Audio {
            original: "/media/demo/original.flac".into(),
            lead: Some("/media/demo/lead.flac".into()),
            backing: Some("/media/demo/backing.flac".into()),
            instrumental: Some("/media/demo/instrumental.flac".into()),
        };
        d.lyrics = vec![Line {
            start: 1.,
            end: 3.,
            text: "Draft".into(),
            words: vec![],
        }];
        d.lyrics_draft = true;
        d.credit = Some("Local transcription · Whisper base".into());
        d.transcription_model = Some("Whisper base".into());
        save(&app.conn.lock().unwrap(), &mut d)?;
        Ok((tmp, app))
    }

    fn request() -> Value {
        json!({"externalId":VIDEO,"credit":LABEL,
            "lyrics":[{"start":1.1,"end":2.5,"text":"Word",
                       "words":[{"start":1.1,"end":2.5,"text":"Word"}]}]})
    }

    fn submit(tmp: &Upload, input: Value) -> Result<Value> {
        stage(&tmp.0, "demo", None, input.to_string().as_bytes())
    }

    #[tokio::test]
    async fn review_only_keeps_audio_provenance_and_votes() -> Result<()> {
        let (tmp, app) = fixture()?;
        let original = app.get("demo")?;
        let mut other = original.clone();
        other.song.id = "other".into();
        other.song.external_id = None;
        save(&app.conn.lock().unwrap(), &mut other)?;
        let mut busy = Repair::queued(&other, vec![], String::new(), None);
        busy.job.set("processing", "Checking");
        busy.store(&app.conn.lock().unwrap())?;

        let result = submit(&tmp, request())?;
        let job = result["jobId"].as_str().unwrap();
        assert_eq!(result["status"], "review");
        assert!(submit(&tmp, request()).is_err());
        assert_eq!(app.get("demo")?, original);
        let proposed = preview(State(app.clone()), Path("demo".into()))
            .await
            .unwrap()
            .0;
        assert_eq!(proposed.audio, original.audio);
        assert_eq!(proposed.lyrics[0].words[0].text, "Word");
        assert!(!proposed.lyrics_draft && !proposed.lyrics_edited);
        assert_eq!(proposed.repair_credit.as_deref(), Some(LABEL));
        let _ = decide(&app, "demo", job, false).unwrap();
        let applied = app.get("demo")?;
        assert_eq!(applied.credit, original.credit);
        assert_eq!(applied.transcription_model, original.transcription_model);
        assert_eq!(applied.repair_credit.as_deref(), Some(LABEL));
        assert_eq!(applied.audio, original.audio);
        let _ = decide(&app, "demo", job, true).unwrap();
        assert_eq!(app.get("demo")?, original);
        let c = app.conn.lock().unwrap();
        let status = report(&c, "demo")?.0;
        assert_eq!(status["good"], 0);
        assert_eq!(status["bad"], 0);
        assert_eq!(status["job"]["previewAudio"], false);
        assert_eq!(status["job"]["previewLyrics"], true);
        assert_eq!(latest(&c, "other")?.unwrap().job.status, "processing");
        Ok(())
    }

    #[test]
    fn rejects_malformed_unmatched_unchanged_or_unsafe_input() -> Result<()> {
        let (tmp, app) = fixture()?;
        let mut input = request();
        input["lyrics"] = json!(app.get("demo")?.lyrics);
        assert!(submit(&tmp, input).is_err());
        for (field, value) in [
            ("externalId", json!("zyxwvutsrqp")),
            ("lyrics", json!([])),
            ("lyrics", json!([{"start":2.0,"end":11.0,"text":"Long"}])),
            (
                "lyrics",
                json!([{"start":2.0,"end":3.0,"text":"A","words":[
                {"start":2.6,"end":2.8,"text":"One"},{"start":2.1,"end":2.4,"text":"Two"}]}]),
            ),
            ("credit", json!("Lyrics repair · /private/path")),
            ("credit", json!("Lyrics repair · Whisper base")),
            ("audio", json!({})),
        ] {
            let mut input = request();
            input[field] = value;
            assert!(submit(&tmp, input).is_err(), "{field}");
        }
        assert!(stage(&tmp.0, "demo", None, b"not-json".as_slice()).is_err());
        assert!(
            stage(
                &tmp.0.join("missing"),
                "demo",
                None,
                request().to_string().as_bytes()
            )
            .is_err()
        );
        assert!(!tmp.0.join("missing").exists());
        fs::remove_file(app.dir.join("demo/lead.flac"))?;
        assert!(submit(&tmp, request()).is_err());
        assert!(latest(&app.conn.lock().unwrap(), "demo")?.is_none());
        Ok(())
    }

    #[test]
    fn does_not_replace_users_work_or_supersede_checks() -> Result<()> {
        let (tmp, app) = fixture()?;
        let original = app.get("demo")?;
        for (status, draft, edited) in [
            ("processing", true, false),
            ("ready", false, false),
            ("ready", true, true),
        ] {
            let mut d = original.clone();
            d.song.status = status.into();
            d.lyrics_draft = draft;
            d.lyrics_edited = edited;
            save(&app.conn.lock().unwrap(), &mut d)?;
            assert!(submit(&tmp, request()).is_err());
            assert_eq!(app.get("demo")?, d);
        }
        save(&app.conn.lock().unwrap(), &mut original.clone())?;
        let mut existing =
            Repair::queued(&original, vec!["wrong_words".into()], String::new(), None);
        for status in ["pending", "queued", "processing", "review"] {
            existing.job.set(status, "Check");
            existing.store(&app.conn.lock().unwrap())?;
            assert!(submit(&tmp, request()).is_err());
            let preserved = latest(&app.conn.lock().unwrap(), "demo")?.unwrap();
            assert_eq!(preserved.job.id, existing.job.id);
            assert_eq!(preserved.job.status, status);
        }
        Ok(())
    }

    #[test]
    fn only_a_current_review_blocks_a_new_preview() -> Result<()> {
        let (tmp, app) = fixture()?;
        let d = app.get("demo")?;
        let stale = submit(&tmp, request())?;
        let mut newer = Repair::queued(&d, vec!["wrong_words".into()], String::new(), None);
        newer.job.set("applied", "Repair applied");
        newer.store(&app.conn.lock().unwrap())?;
        let fresh = submit(&tmp, request())?;
        assert_ne!(stale["jobId"], fresh["jobId"]);
        assert!(submit(&tmp, request()).is_err());
        assert_eq!(app.get("demo")?, d);
        Ok(())
    }

    #[test]
    fn classifying_an_old_preview_requires_exact_lyrics_and_current_job() -> Result<()> {
        let (tmp, app) = fixture()?;
        let d = app.get("demo")?;
        let job = submit(&tmp, request())?;
        let mut item = latest(&app.conn.lock().unwrap(), "demo")?.unwrap();
        let proposal = item.proposal.as_mut().unwrap();
        proposal.draft = true;
        proposal.repair_credit = None;
        item.store(&app.conn.lock().unwrap())?;
        let mut input = request();
        input["reviewJobId"] = json!("unrelated");
        assert!(submit(&tmp, input.clone()).is_err());
        input["reviewJobId"] = job["jobId"].clone();
        let mut different = input.clone();
        different["lyrics"][0]["words"][0]["start"] = json!(1.2);
        assert!(submit(&tmp, different).is_err());
        let mut mixed = item.clone();
        mixed.job.preview_audio = true;
        mixed.store(&app.conn.lock().unwrap())?;
        assert!(submit(&tmp, input.clone()).is_err());
        item.store(&app.conn.lock().unwrap())?;
        assert_eq!(submit(&tmp, input.clone())?, job);
        assert!(submit(&tmp, input).is_err());
        assert_eq!(app.get("demo")?, d);
        let _ = decide(&app, "demo", &item.job.id, false).unwrap();
        assert!(!app.get("demo")?.lyrics_draft);
        assert_eq!(app.get("demo")?.repair_credit.as_deref(), Some(LABEL));
        let _ = decide(&app, "demo", &item.job.id, true).unwrap();
        assert_eq!(app.get("demo")?, d);
        Ok(())
    }

    #[test]
    fn exact_queued_check_keeps_original_vote_and_job_metadata() -> Result<()> {
        let (tmp, app) = fixture()?;
        let original = app.get("demo")?;
        let _ = record(
            &app,
            "demo",
            Vote {
                rating: "bad".into(),
                reasons: vec!["wrong_words".into(), "missing_lyrics".into()],
                note: Some("Synthetic listener note".into()),
                position: Some(2.5),
            },
        )?;
        let before = latest(&app.conn.lock().unwrap(), "demo")?.unwrap();
        let run = |job| stage(&tmp.0, "demo", Some(job), request().to_string().as_bytes());
        assert!(run("not-the-queued-id").is_err());
        let reply = run(&before.job.id)?;
        assert_eq!(reply["jobId"], before.job.id);
        assert!(run(&before.job.id).is_err());
        assert_eq!(app.get("demo")?, original);
        {
            let c = app.conn.lock().unwrap();
            let after = latest(&c, "demo")?.unwrap();
            assert_eq!(after.job.id, before.job.id);
            assert_eq!(after.job.created_at, before.job.created_at);
            assert_eq!(after.job.reasons, before.job.reasons);
            assert_eq!(after.position, before.position);
            assert_eq!(after.note, before.note);
            assert!(
                after
                    .job
                    .summary
                    .contains("Music catalog · LyricFind · Whisper large-v3 turbo")
            );
            assert!(!after.job.summary.contains("Lyrics repair · "));
            assert_eq!(after.job.status, "review");
            assert_eq!(report(&c, "demo")?.0["bad"], 1);
            assert_eq!(
                c.query_row("SELECT count(*) FROM repairs", [], |r| r.get::<_, i64>(0))?,
                1
            );
        }
        let _ = decide(&app, "demo", &before.job.id, false).unwrap();
        assert_eq!(app.get("demo")?.repair_credit.as_deref(), Some(LABEL));
        let _ = decide(&app, "demo", &before.job.id, true).unwrap();
        assert_eq!(app.get("demo")?, original);
        Ok(())
    }

    #[test]
    fn queued_guard_rejects_mixed_stale_claimed_or_superseded_work() -> Result<()> {
        let (tmp, app) = fixture()?;
        let original = app.get("demo")?;
        let check = Repair::queued(&original, vec!["wrong_words".into()], String::new(), None);
        let run = || {
            stage(
                &tmp.0,
                "demo",
                Some(&check.job.id),
                request().to_string().as_bytes(),
            )
        };
        assert!(run().is_err());
        for case in [
            "processing",
            "review",
            "stale",
            "mixed",
            "empty",
            "wrong-row-status",
            "superseded",
        ] {
            let mut item = check.clone();
            match case {
                "stale" => item.base.lyrics.clear(),
                "mixed" => item.job.reasons.push("lead_bleed".into()),
                "empty" => item.job.reasons.clear(),
                "processing" | "review" => item.job.set(case, "Busy"),
                _ => (),
            }
            item.store(&app.conn.lock().unwrap())?;
            if case == "superseded" {
                let mut other = Repair::queued(&original, vec![], String::new(), None);
                other.job.set("unchanged", "Closed");
                other.store(&app.conn.lock().unwrap())?;
            }
            if case == "wrong-row-status" {
                app.conn
                    .lock()
                    .unwrap()
                    .execute("UPDATE repairs SET status='processing'", [])?;
            }
            assert!(run().is_err(), "{case}");
            assert_eq!(app.get("demo")?, original);
        }
        Ok(())
    }
}
