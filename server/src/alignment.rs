//! Optional word timings for line-only music catalog metadata. These are
//! derived views, never the canonical lyrics used for edits and repair jobs.
use crate::{Upload, eta, library::*, vocals, worker::run};
use anyhow::{Context, Result, ensure};
use serde::{Deserialize, Serialize};
use std::{
    collections::{HashMap, VecDeque},
    fs,
    hash::{DefaultHasher, Hash, Hasher},
    path::{Path, PathBuf},
    sync::Mutex,
    time::{Duration, Instant},
};
use tokio::{process::Command, sync::Notify, time::sleep};

const SCRIPT: &str = "tools/align_lyrics.py";
const LIMIT: usize = 8 * 1024 * 1024;
// Previous aligner, bundled Whisper Turbo weights, automatic language.
// Only this specific revision may bridge upgrades, never arbitrary manifests.
const LEGACY_RECIPE: u64 = 0x10f4_c4f9_e892_84c5;

#[derive(Default)]
struct State {
    priority: VecDeque<String>,
    running: Option<String>,
    versions: HashMap<String, String>,
    failed: HashMap<String, Instant>,
}
#[derive(Default)]
pub struct Queue {
    state: Mutex<State>,
    wake: Notify,
}
impl Queue {
    pub fn versions(&self, rows: &mut [eta::Row]) {
        let state = self.state.lock().unwrap();
        for row in rows.iter_mut().filter(|r| r.song.status == "ready") {
            row.song.alignment_version = state.versions.get(&row.song.id).cloned();
        }
    }
    pub fn forget(&self, id: &str) {
        let mut state = self.state.lock().unwrap();
        state.versions.remove(id);
        state.failed.remove(id);
        state.priority.retain(|v| v != id);
        if state.running.as_deref() == Some(id) {
            state.running = None;
        }
    }
    pub fn request(&self, id: &str) {
        self.show(id, None, true);
    }
    // Keep the playable version visible independently of upgrade scheduling.
    // Repeated GETs must not reset a failed attempt's retry delay.
    fn show(&self, id: &str, version: Option<&str>, upgrade: bool) {
        let mut state = self.state.lock().unwrap();
        if let Some(v) = version {
            state.versions.insert(id.into(), v.into());
        } else {
            state.versions.remove(id);
        }
        if !upgrade {
            state.failed.remove(id);
            state.priority.retain(|v| v != id);
            return;
        }
        if state
            .failed
            .get(id)
            .is_some_and(|t| t.elapsed() < Duration::from_secs(60))
        {
            return;
        }
        if state.running.as_deref() != Some(id) && !state.priority.iter().any(|v| v == id) {
            state.priority.push_back(id.into());
            self.wake.notify_one();
        }
    }
}

pub fn eligible(d: &Details) -> bool {
    d.song.status == "ready"
        && valid_id(&d.song.id)
        && (d.credit.as_deref().is_some_and(|s| {
            s.starts_with("Music catalog · ") || s.starts_with("Line timing · LRCLIB #")
        }) || d.repair_credit.as_deref().is_some_and(|s| {
            s.starts_with("Lyrics repair · Music catalog")
                || s.starts_with("Lyrics repair · LRCLIB")
        }))
        && !d.lyrics_edited
        && !d.lyrics_draft
        && d.catalog_lyrics.is_none()
        && !d.lyrics.is_empty()
        && d.lyrics.iter().all(|l| l.words.is_empty())
        && d.audio.lead.is_some()
        && d.audio.backing.is_some()
}

fn recipe() -> Result<u64> {
    let mut hash = DefaultHasher::new();
    // The original on-disk cache namespace must survive a product rename.
    "chorus-alignment-v1".hash(&mut hash);
    std::env::var_os("PJEVO_WHISPER_LANGUAGE").hash(&mut hash);
    fs::read(SCRIPT)?.hash(&mut hash);
    if let Some(revision) = std::env::var_os("PJEVO_REMOTE_RECIPE") {
        revision.hash(&mut hash);
    }
    let models = std::env::var_os("PJEVO_MODELS").unwrap_or_else(|| ".runtime/models".into());
    let base = PathBuf::from(models).join("whisper-turbo");
    for name in [
        "model.bin",
        "tokenizer.json",
        "config.json",
        "vocabulary.json",
        "preprocessor_config.json",
    ] {
        fs::metadata(base.join(name))
            .ok()
            .filter(|m| m.is_file())
            .map(|m| m.len())
            .hash(&mut hash);
    }
    Ok(compatible_recipe(hash.finish()))
}

// The device launcher and catalog comments left word alignment intact.
// Share only these exact revisions (bundled or attached Turbo, automatic language).
// Every other script, language or model revision keeps its own key.
fn compatible_recipe(revision: u64) -> u64 {
    match revision {
        0x4d96_49b7_2349_b0fd | 0xd829_a52a_9897_2b04 | 0x4fcd_279c_0604_937c => {
            0x38d8_cd5a_47cd_c90d
        }
        0xe58c_3883_d34a_5b78 => 0xc59b_eb2d_44fe_8a81,
        other => other,
    }
}

struct Source {
    folder: PathBuf,
    lead: PathBuf,
    backing: PathBuf,
    key: String,
}

impl Source {
    fn open(root: &Path, d: &Details, revision: u64) -> Result<Self> {
        ensure!(eligible(d), "Not eligible for local alignment");
        let id = &d.song.id;
        let folder = root.join(id);
        ensure!(
            folder.is_dir()
                && !folder.is_symlink()
                && !folder.join("timing-versions.json").try_exists()?,
            "Missing folder or existing timing comparison"
        );
        let mut hash = DefaultHasher::new();
        revision.hash(&mut hash);
        id.hash(&mut hash);
        d.credit
            .as_deref()
            .map(crate::providers::cache_credit)
            .hash(&mut hash);
        d.song.duration.to_bits().hash(&mut hash);
        serde_json::to_vec(&d.lyrics)?.hash(&mut hash);
        let lead = vocals::stem(
            &folder,
            id,
            d.audio.lead.as_deref().context("Missing lead")?,
            &mut hash,
        )?;
        let backing = vocals::stem(
            &folder,
            id,
            d.audio.backing.as_deref().context("Missing backing")?,
            &mut hash,
        )?;
        Ok(Self {
            folder,
            lead,
            backing,
            key: format!("{:016x}", hash.finish()),
        })
    }
    fn cache(&self) -> PathBuf {
        self.folder.join(format!("alignment-{}.json", self.key))
    }
    fn load(&self, d: &Details) -> Result<Manifest> {
        let file = self.cache();
        let meta = file.symlink_metadata()?;
        ensure!(
            meta.is_file() && meta.len() <= LIMIT as u64,
            "Invalid alignment file"
        );
        let m: Manifest = serde_json::from_slice(&fs::read(file)?)?;
        ensure!(
            m.source == self.key
                && m.version.len() == 32
                && m.version.bytes().all(|b| b.is_ascii_hexdigit()),
            "Stale alignment"
        );
        m.result.validate(d)?;
        Ok(m)
    }
    fn publish(&self, d: &Details, result: Alignment) -> Result<Manifest> {
        result.validate(d)?;
        let manifest = Manifest {
            source: self.key.clone(),
            version: uid(),
            result,
        };
        let bytes = serde_json::to_vec(&manifest)?;
        ensure!(bytes.len() <= LIMIT, "Oversized alignment");
        let tmp = Upload(self.folder.join(format!(".alignment-{}", uid())));
        fs::create_dir(&tmp.0)?;
        let path = tmp.0.join("alignment.json");
        fs::write(&path, bytes)?;
        fs::rename(path, self.cache())?;
        Ok(manifest)
    }
}

#[derive(Serialize, Deserialize)]
struct Alignment {
    lyrics: Vec<Line>,
    model: String,
}
#[derive(Serialize, Deserialize)]
struct Manifest {
    source: String,
    version: String,
    result: Alignment,
}

fn letters(text: &str) -> String {
    text.chars()
        .filter(|c| c.is_alphanumeric())
        .flat_map(char::to_lowercase)
        .collect()
}

impl Alignment {
    fn validate(&self, d: &Details) -> Result<()> {
        ensure!(
            self.model.starts_with("Whisper ")
                && self.model.len() <= 64
                && self
                    .model
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || matches!(b, b' ' | b'.' | b'-' | b'_')),
            "Invalid local model name"
        );
        check_lines(&self.lyrics)?;
        ensure!(
            self.lyrics.len() == d.lyrics.len(),
            "Unexpected lyric count"
        );
        for (line, original) in self.lyrics.iter().zip(&d.lyrics) {
            ensure!(
                line.text == original.text
                    && line.start >= original.start
                    && line.end <= original.end
                    && line.end > line.start
                    && line.end <= d.song.duration + 0.001,
                "Unexpected lyric text or boundary"
            );
            if line.words.is_empty() {
                ensure!(line == original, "Changed unsupported line");
                continue;
            }
            let mut last = line.start;
            let mut joined = String::new();
            for w in &line.words {
                ensure!(
                    !w.text.trim().is_empty()
                        && w.start >= last
                        && w.end > w.start
                        && w.end <= line.end,
                    "Invalid word timing"
                );
                joined.push_str(&w.text);
                last = w.end;
            }
            ensure!(
                letters(&joined) == letters(&line.text),
                "Word text differs from catalog"
            );
        }
        Ok(())
    }
}
impl Manifest {
    fn available(&self) -> Option<&str> {
        self.result
            .lyrics
            .iter()
            .any(|l| !l.words.is_empty())
            .then_some(&self.version)
    }
    fn overlay(self, d: &mut Details) {
        if self.available().is_some() {
            d.catalog_lyrics = Some(std::mem::replace(&mut d.lyrics, self.result.lyrics));
            d.song.alignment_version = Some(self.version);
            d.alignment_model = Some(self.result.model);
        }
    }
}

pub fn attach(app: &App, d: &mut Details) {
    if !eligible(d) {
        app.alignment.forget(&d.song.id);
        return;
    }
    let revision = recipe().ok();
    attach_for(app, d, revision, allow_legacy(revision));
}

// Overlay cached timing for this snapshot without updating live song state.
pub(crate) fn preview(app: &App, d: &mut Details) {
    if eligible(d) {
        let revision = recipe().ok();
        let current = revision.and_then(|r| Source::open(&app.dir, d, r).ok()?.load(d).ok());
        if let Some(manifest) = playable(&app.dir, d, current, allow_legacy(revision)) {
            manifest.overlay(d);
        }
    }
}

fn allow_legacy(revision: Option<u64>) -> bool {
    revision != Some(LEGACY_RECIPE) && std::env::var_os("PJEVO_WHISPER_LANGUAGE").is_none()
}

fn playable(root: &Path, d: &Details, current: Option<Manifest>, legacy: bool) -> Option<Manifest> {
    // A completed run with no aligned words is still a cache hit. It need
    // not displace a useful prior result or trigger another calculation.
    current.filter(|m| m.available().is_some()).or_else(|| {
        if !legacy {
            return None;
        }
        Source::open(root, d, LEGACY_RECIPE)
            .ok()?
            .load(d)
            .ok()
            .filter(|m| m.available().is_some())
    })
}

fn attach_for(app: &App, d: &mut Details, revision: Option<u64>, legacy: bool) {
    let source = revision.and_then(|r| Source::open(&app.dir, d, r).ok());
    let current = source.as_ref().and_then(|s| s.load(d).ok());
    let upgrade = source.is_some() && current.is_none();
    let visible = playable(&app.dir, d, current, legacy);
    app.alignment.show(
        &d.song.id,
        visible.as_ref().and_then(Manifest::available),
        upgrade,
    );
    if let Some(manifest) = visible {
        manifest.overlay(d);
    }
}

async fn analyze(app: &App, d: &Details) -> Result<()> {
    let id = &d.song.id;
    if !eligible(d) || app.dir.join(id).join("timing-versions.json").try_exists()? {
        return Ok(());
    }
    let revision = recipe()?;
    let src = Source::open(&app.dir, d, revision)?;
    let m = if let Ok(cache) = src.load(d) {
        cache
    } else {
        if !app.models.speech.attached() {
            for stem in [&src.lead, &src.backing] {
                vocals::hydrate_stem(id, stem).await?;
            }
        }
        let body = serde_json::json!({
            "lyrics":d.lyrics,"duration":d.song.duration,"title":d.song.title,"artist":d.song.artist
        });
        let request = serde_json::json!({
            "task":"align", "lead":src.lead, "backing":src.backing, "input":body,
        });
        let out = match app
            .models
            .speech
            .python("speech", request, 480, |_| {}, |_| Ok(()))
            .await?
        {
            crate::models::Reply::Complete(data) => data,
            fallback => {
                let mut cmd = Command::new("nice");
                if fallback.is_retry() {
                    cmd.env("PJEVO_WHISPER_DEVICE", "cpu");
                }
                run(
                    cmd.args(["-n", "15", "python", SCRIPT])
                        .env("OMP_NUM_THREADS", "2")
                        .env("OPENBLAS_NUM_THREADS", "1")
                        .arg(&src.lead)
                        .arg(&src.backing),
                    "Local word timing",
                    480,
                    Some(serde_json::to_vec(&body)?),
                )
                .await?
            }
        };
        ensure!(out.len() <= LIMIT, "Oversized local alignment");
        let current = app.get(id)?;
        if !eligible(&current) || Source::open(&app.dir, &current, recipe()?)?.key != src.key {
            return Ok(());
        }
        src.publish(d, serde_json::from_slice(&out)?)?
    };
    let visible = playable(&app.dir, d, Some(m), allow_legacy(Some(revision)));
    // Never mark an older revision ready if a concurrent edit or repair won.
    let c = app.conn.lock().unwrap();
    if let Some(current) = find(&c, id)?
        && eligible(&current)
        && Source::open(&app.dir, &current, recipe()?)?.key == src.key
    {
        app.alignment
            .show(id, visible.as_ref().and_then(Manifest::available), false);
    }
    Ok(())
}

pub async fn worker(app: App) {
    // One aligner for this library. Explicit playback and newly saved songs
    // take priority. Historical tracks wait for imports and repairs to finish.
    let mut backlog = vocals::backlog(&app).unwrap_or_default();
    loop {
        let priority = app.alignment.state.lock().unwrap().priority.pop_front();
        let id = if let Some(id) = priority {
            backlog.retain(|s| s != &id);
            id
        } else if backlog.is_empty() {
            app.alignment.wake.notified().await;
            continue;
        } else if vocals::busy(&app).unwrap_or(true) {
            tokio::select! {
                _=sleep(Duration::from_secs(2))=>{},
                _=app.alignment.wake.notified()=>{},
            }
            continue;
        } else {
            backlog.pop_front().unwrap()
        };
        app.alignment.state.lock().unwrap().running = Some(id.clone());
        if let Ok(d) = app.get(&id)
            && let Err(e) = analyze(&app, &d).await
        {
            eprintln!("Optional timing skipped for {id}: {e}");
            let mut state = app.alignment.state.lock().unwrap();
            state.priority.retain(|v| v != &id);
            state.failed.insert(id, Instant::now());
        }
        app.alignment.state.lock().unwrap().running = None;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn changing_only_the_device_launcher_or_comments_preserves_existing_word_times() {
        let cpu = 0x38d8_cd5a_47cd_c90d;
        assert_eq!(compatible_recipe(0x4d96_49b7_2349_b0fd), cpu);
        assert_eq!(compatible_recipe(0xd829_a52a_9897_2b04), cpu);
        assert_eq!(compatible_recipe(0x4fcd_279c_0604_937c), cpu);
        assert_eq!(
            compatible_recipe(0xe58c_3883_d34a_5b78),
            0xc59b_eb2d_44fe_8a81
        );
        assert_eq!(compatible_recipe(cpu), cpu);
        assert_eq!(compatible_recipe(LEGACY_RECIPE), LEGACY_RECIPE);
        assert_eq!(compatible_recipe(123), 123);
    }

    fn fixture() -> Result<(Upload, App, Details)> {
        let root = Upload(std::env::temp_dir().join(uid()));
        let app = Library::open(&root.0)?;
        let mut d = Details::fresh();
        d.song.id = "demo".into();
        d.song.duration = 10.;
        d.ready();
        d.credit = Some("Music catalog · timed lyrics".into());
        d.lyrics = vec![
            Line {
                start: 1.,
                end: 4.,
                text: "One, two!".into(),
                words: vec![],
            },
            Line {
                start: 4.,
                end: 6.,
                text: "Three".into(),
                words: vec![],
            },
        ];
        let folder = app.dir.join("demo");
        fs::create_dir(&folder)?;
        d.audio.lead = Some("/media/demo/lead.flac".into());
        d.audio.backing = Some("/media/demo/backing.flac".into());
        fs::write(folder.join("lead.flac"), b"lead")?;
        fs::write(folder.join("backing.flac"), b"backing")?;
        save(&app.conn.lock().unwrap(), &mut d)?;
        Ok((root, app, d))
    }
    fn aligned(d: &Details) -> Alignment {
        let mut lyrics = d.lyrics.clone();
        lyrics[0].words = vec![
            Word {
                start: 1.2,
                end: 1.6,
                text: "One,".into(),
            },
            Word {
                start: 1.8,
                end: 3.1,
                text: "two!".into(),
            },
        ];
        Alignment {
            lyrics,
            model: "Whisper base".into(),
        }
    }

    #[test]
    fn restricts_sources_and_preserves_existing_comparisons() -> Result<()> {
        let (_tmp, app, d) = fixture()?;
        assert!(eligible(&d));
        for credit in [
            None,
            Some("Line timing · LRCLIB"),
            Some("Word timing · LRCLIB #42 · Music catalog · lyrics"),
        ] {
            let mut other = d.clone();
            other.credit = credit.map(String::from);
            assert!(!eligible(&other));
        }
        let mut changed = d.clone();
        changed.lyrics_edited = true;
        assert!(!eligible(&changed));
        changed.lyrics_edited = false;
        changed.lyrics_draft = true;
        assert!(!eligible(&changed));
        changed.lyrics_draft = false;
        changed.lyrics = aligned(&d).lyrics;
        assert!(!eligible(&changed));
        fs::write(app.dir.join("demo/timing-versions.json"), b"{}")?;
        assert!(Source::open(&app.dir, &d, 1).is_err());
        Ok(())
    }

    #[test]
    fn strict_timings_and_unchanged_catalog_text() -> Result<()> {
        let (_tmp, _app, d) = fixture()?;
        aligned(&d).validate(&d)?;
        for mutator in [
            (|a: &mut Alignment| a.lyrics.swap(0, 1)) as fn(&mut Alignment),
            |a| a.lyrics[0].text = "Rewritten".into(),
            |a| a.lyrics[1].start = 4.5,
            |a| a.lyrics[0].words[0].text = "Different".into(),
            |a| a.lyrics[0].words[1].end = 4.5,
            |a| a.lyrics[0].words[1].start = 1.5,
            |a| a.lyrics[0].words[0].start = 1.7,
            |a| a.model = "/tmp/local-model".into(),
        ] {
            let mut bad = aligned(&d);
            mutator(&mut bad);
            assert!(bad.validate(&d).is_err());
        }
        Ok(())
    }

    #[test]
    fn verified_legacy_words_stay_visible_during_one_upgrade() -> Result<()> {
        let (_tmp, app, d) = fixture()?;
        let old = Source::open(&app.dir, &d, LEGACY_RECIPE)?.publish(&d, aligned(&d))?;
        let current = Source::open(&app.dir, &d, 2)?;
        let load = |legacy| {
            let mut view = d.clone();
            attach_for(&app, &mut view, Some(2), legacy);
            view
        };
        assert_eq!(load(false), d); // A language override disables the bridge.
        for _ in 0..3 {
            let view = load(true);
            assert_eq!(view.lyrics, old.result.lyrics);
            assert_eq!(view.catalog_lyrics.as_ref(), Some(&d.lyrics));
            assert_eq!(view.song.alignment_version.as_deref(), old.available());
        }
        {
            let mut state = app.alignment.state.lock().unwrap();
            assert_eq!(state.priority.len(), 1);
            assert_eq!(state.versions["demo"], old.version);
            state.running = state.priority.pop_front();
        }
        assert_eq!(load(true).lyrics, old.result.lyrics);
        {
            let mut state = app.alignment.state.lock().unwrap();
            assert!(state.priority.is_empty());
            state.running = None;
            state.failed.insert("demo".into(), Instant::now());
        }
        assert_eq!(load(true).lyrics, old.result.lyrics);
        assert!(app.alignment.state.lock().unwrap().priority.is_empty());

        current.publish(
            &d,
            Alignment {
                lyrics: d.lyrics.clone(),
                model: "Whisper test".into(),
            },
        )?;
        assert_eq!(load(true).lyrics, old.result.lyrics);
        assert!(app.alignment.state.lock().unwrap().priority.is_empty());
        let mut next = aligned(&d);
        next.lyrics[0].words[0].start = 1.1;
        let upgraded = current.publish(&d, next)?;
        let view = load(true);
        assert_eq!(view.lyrics, upgraded.result.lyrics);
        assert_eq!(view.song.alignment_version.as_deref(), upgraded.available());
        assert_eq!(
            app.alignment.state.lock().unwrap().versions["demo"],
            upgraded.version
        );
        assert_eq!(app.get("demo")?.lyrics, d.lyrics);
        Ok(())
    }

    #[test]
    fn legacy_overlay_requires_unchanged_lyrics_and_both_active_stems() -> Result<()> {
        let (_tmp, app, d) = fixture()?;
        let old = Source::open(&app.dir, &d, LEGACY_RECIPE)?;
        old.publish(&d, aligned(&d))?;
        for change in [
            (|v: &mut Details| v.lyrics_edited = true) as fn(&mut Details),
            |v| v.lyrics[0].end = 3.9,
            |v| v.lyrics[1].text = "Changed".into(),
            |v| v.audio.backing = Some("/media/demo/repaired.flac".into()),
        ] {
            let mut view = d.clone();
            change(&mut view);
            let unchanged = view.clone();
            attach_for(&app, &mut view, Some(2), true);
            assert_eq!(view, unchanged);
        }
        fs::write(&old.lead, b"changed")?;
        let mut view = d.clone();
        attach_for(&app, &mut view, Some(2), true);
        assert_eq!(view, d);
        assert!(app.alignment.state.lock().unwrap().versions.is_empty());
        Ok(())
    }

    #[test]
    fn flat_overlay_and_cache_invalidation() -> Result<()> {
        let (_tmp, app, d) = fixture()?;
        let source = Source::open(&app.dir, &d, 1)?;
        let negative = source.publish(
            &d,
            Alignment {
                lyrics: d.lyrics.clone(),
                model: "Whisper base".into(),
            },
        )?;
        assert!(negative.available().is_none());
        let published = source.publish(&d, aligned(&d))?;
        let mut view = d.clone();
        source.load(&d)?.overlay(&mut view);
        assert_eq!(
            view.song.alignment_version.as_deref(),
            published.available()
        );
        assert_eq!(view.catalog_lyrics, Some(d.lyrics.clone()));
        assert_eq!(view.lyrics, aligned(&d).lyrics);
        assert_eq!(app.get("demo")?.lyrics, d.lyrics);
        assert!(Source::open(&app.dir, &d, 2)?.load(&d).is_err());
        let mut edited = d.clone();
        edited.lyrics[0].end = 3.9;
        let alternate = Source::open(&app.dir, &edited, 1)?;
        assert_ne!(alternate.key, source.key);
        fs::copy(source.cache(), alternate.cache())?;
        assert!(alternate.load(&edited).is_err());
        fs::write(source.lead, b"new lead")?;
        assert!(Source::open(&app.dir, &d, 1)?.load(&d).is_err());
        Ok(())
    }

    #[tokio::test]
    async fn manual_patch_remains_excluded_after_restart() -> Result<()> {
        let (tmp, app, d) = fixture()?;
        let input = crate::Changes {
            liked: None,
            lyrics: Some(d.lyrics.clone()),
            title: None,
            artist: None,
        };
        let updated = crate::edit(
            axum::extract::State(app.clone()),
            axum::extract::Path("demo".into()),
            Ok(axum::Json(input)),
        )
        .await
        .unwrap()
        .0;
        assert!(updated.lyrics_edited);
        drop(app);
        let reopened = Library::open(&tmp.0)?;
        let stored = reopened.get("demo")?;
        assert_eq!(stored.credit, d.credit);
        assert!(!eligible(&stored));
        assert_eq!(stored.lyrics, d.lyrics);
        Ok(())
    }
}
