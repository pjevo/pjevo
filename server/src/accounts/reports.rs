use super::*;
use axum::extract::Path;

// Only an authenticated reviewer on an explicitly opted-in desktop install
// may test both sides of the reporting flow. Never honor this flag when hosted.
fn local_self_review() -> bool {
    !crate::providers::hosted()
        && std::env::var("PJEVO_ALLOW_SELF_REVIEW").as_deref() == Ok("1")
        && current().is_some_and(|me| me.reviewer())
}

// Feedback may share one repair job. Keep authors, decisions and exact
// timestamps separate. Prefer lyric indices to arbitrary time buckets.
pub fn report(
    c: &Connection,
    d: &Details,
    job: &str,
    version: &str,
    reasons: &[String],
    position: Option<f64>,
    note: &str,
) -> anyhow::Result<()> {
    let Some(me) = current() else {
        return Ok(());
    };
    anyhow::ensure!(
        limit(c, &format!("reports:{}", me.id), 15, 60_000).is_ok(),
        "Too many reports. Try again later."
    );
    let version = digest(version);
    for reason in reasons {
        let location = match (reason.as_str(), position) {
            ("missing_lyrics" | "early" | "late" | "drift", _) | (_, None) => -1,
            (_, Some(at)) if !d.lyrics.is_empty() => {
                d.lyrics.partition_point(|line| line.start <= at) as i64
            }
            (_, Some(at)) => (at / 10.) as i64,
        };
        c.execute("INSERT OR IGNORE INTO issue_reports(id,owner,song,version,repair,reason,position,location,note,created,status)
            SELECT ?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,CASE WHEN EXISTS(
            SELECT 1 FROM rewarded_issues WHERE song=?3 AND version=?4 AND reason=?6 AND location=?8)
            THEN 'duplicate' ELSE 'pending' END",
            params![uid(),me.id,d.song.id,version,job,reason,position,location,note,now()])?;
    }
    Ok(())
}

pub(super) fn list(c: &Connection, id: &str, inbox: bool) -> Result<Value> {
    let (filter, owner) = if inbox {
        let exclude = (!local_self_review()).then_some(id);
        (
            "i.status='pending' AND (?1 IS NULL OR i.owner<>?1) ORDER BY i.rowid LIMIT 100",
            exclude,
        )
    } else {
        ("i.owner=?1 ORDER BY i.rowid DESC", Some(id))
    };
    profile::rows(
        c,
        &format!(
            "SELECT json_object('id',i.id,'song',i.song,'title',json_extract(s.body,'$.title'),
        'reason',i.reason,'note',i.note,'position',i.position,'created',i.created,'status',i.status,
        'decided',i.decided,'version',i.version,'repair',r.status) FROM issue_reports i
        LEFT JOIN songs s ON s.id=i.song LEFT JOIN repairs r ON r.id=i.repair WHERE {filter}"
        ),
        owner,
    )
}
fn versions(app: &App, report: &str) -> Result<(Details, Option<Details>, String)> {
    let me = user()?;
    if !me.reviewer() {
        return Err(forbidden());
    }
    let c = app.conn.lock().unwrap();
    me.live(&c)?;
    let (song, job, version): (String, String, String) = c
        .query_row(
            "SELECT song,repair,version FROM issue_reports WHERE id=? AND status='pending'
         AND (owner<>? OR ?)",
            params![report, me.id, local_self_review()],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        )
        .optional()?
        .ok_or_else(ApiError::not_found)?;
    crate::feedback::report_versions(&c, &song, &job, &version)
}

pub(super) async fn preview(
    State(app): State<App>,
    Path(report): Path<String>,
) -> Result<Json<Value>> {
    let (original, fixed, status) = versions(&app, &report)?;
    let snapshot = |mut d: Details| {
        let singers = crate::vocals::preview_singers(&app, &d);
        crate::alignment::preview(&app, &mut d);
        json!({"audio": d.audio, "lyrics": d.lyrics, "singers": singers,
               "instrumental": d.song.instrumental})
    };
    Ok(Json(
        json!({"status":status, "duration":original.song.duration,
        "original":snapshot(original), "fixed":fixed.map(snapshot)}),
    ))
}

// Recheck the session, pending report and exact media on every request.
// The header selects a report, it is never a credential on its own.
pub(crate) fn authorize_preview(app: &App, report: &str, song: &str, url: &str) -> Result<()> {
    let (original, fixed, _) = versions(app, report)?;
    if original.song.id == song
        && std::iter::once(original).chain(fixed).any(|d| {
            let a = d.audio;
            [Some(a.original), a.lead, a.backing, a.instrumental]
                .iter()
                .any(|path| path.as_deref() == Some(url))
        })
    {
        Ok(())
    } else {
        Err(ApiError::not_found())
    }
}

pub(super) fn decide(
    c: &Connection,
    id: &str,
    reviewer: &str,
    approve: bool,
) -> anyhow::Result<()> {
    let (owner, song, status, version, reason, location): (
        String,
        String,
        String,
        String,
        String,
        i64,
    ) = c.query_row(
        "SELECT owner,song,status,version,reason,location FROM issue_reports WHERE id=?",
        [id],
        |r| {
            Ok((
                r.get(0)?,
                r.get(1)?,
                r.get(2)?,
                r.get(3)?,
                r.get(4)?,
                r.get(5)?,
            ))
        },
    )?;
    anyhow::ensure!(
        reviewer != owner || local_self_review(),
        "You cannot review your own report"
    );
    if status != "pending" {
        return Ok(());
    }
    if approve {
        let group = params![song, version, reason, location];
        let first: String = c.query_row(
            "SELECT id FROM issue_reports WHERE song=? AND version=? AND reason=? AND location=?
            AND status='pending' ORDER BY rowid LIMIT 1",
            group,
            |r| r.get(0),
        )?;
        anyhow::ensure!(
            first == id,
            "Review the earlier report for this issue first."
        );
        c.execute(
            "INSERT INTO credit_ledger(id,owner,at,period,reason,song,monthly,earned)
            VALUES(?,?,?,'','Contributor reward',?,0,2)",
            params![format!("reward:{id}"), owner, now(), song],
        )?;
        c.execute("UPDATE issue_reports SET status='duplicate',decided=? WHERE song=? AND version=? AND reason=? AND location=?
            AND status='pending' AND id<>?",params![now(),song,version,reason,location,id])?;
    }
    c.execute(
        "UPDATE issue_reports SET status=?,reviewer=?,decided=? WHERE id=?",
        params![
            if approve { "approved" } else { "rejected" },
            reviewer,
            now(),
            id
        ],
    )?;
    Ok(())
}

// The absence of lyrics and their replacement by checked timed lines are
// directly verifiable. Subjective issues always require a separate decision.
pub fn verified(c: &Connection, job: &str) -> anyhow::Result<()> {
    let first=c.query_row("SELECT id FROM issue_reports i WHERE repair=? AND reason='missing_lyrics' AND status='pending'
        AND NOT EXISTS (SELECT 1 FROM issue_reports j WHERE j.song=i.song AND j.version=i.version AND j.reason=i.reason
        AND j.location=i.location AND j.status='pending' AND j.rowid<i.rowid) ORDER BY rowid LIMIT 1",[job],|r|r.get::<_,String>(0)).optional()?;
    if let Some(id) = first {
        decide(c, &id, "verified-missing-lyrics", true)?;
    }
    Ok(())
}
#[derive(Deserialize)]
pub(super) struct Review {
    id: String,
    approve: bool,
}
pub(super) async fn review(State(app): State<App>, Json(p): Json<Review>) -> Result<Json<Value>> {
    let me = user()?;
    if !me.reviewer() {
        return Err(forbidden());
    }
    let mut c = app.conn.lock().unwrap();
    let tx = c.transaction()?;
    me.live(&tx)?;
    decide(&tx, &p.id, &me.id, p.approve)?;
    tx.commit()?;
    Ok(Json(json!({"ok":true})))
}
