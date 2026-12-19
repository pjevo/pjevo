//! Optional local analysis. Only approved derived files in a song's own folder
//! are playable. A manifest is published last, including for no-doubles results.
use crate::{
    Upload, eta,
    feedback::flac,
    library::*,
    worker::{reported_device, run_reporting},
};
use anyhow::{Context, Result, ensure};
use serde::{Deserialize, Serialize};
use std::{
    collections::{HashMap, VecDeque},
    fs,
    hash::{DefaultHasher, Hash, Hasher},
    io::Read,
    path::{Path, PathBuf},
    sync::Mutex,
    time::{Duration, UNIX_EPOCH},
};
use tokio::{
    process::Command,
    sync::Notify,
    time::{sleep, timeout},
};

const SCRIPT: &str = "tools/split_vocals.py";
const JSON_LIMIT: u64 = 2_000_000;
// The two shipped detectors for the original bundled singer.onnx.
// Never scan other recipe keys or bridge unrelated recordings.
const PREVIOUS_RECIPE: u64 = 0x2945_53ea_d79a_d2d7;
const LEGACY_RECIPE: u64 = 0x094d_b812_712d_52c7;
const SPLIT_SCRIPTS: u64 = 0x743b_1fdb_c79e_8783;
const PARALLEL_SPLIT_SCRIPTS: u64 = 0x31af_6c27_eaf9_403b;
const BUNDLED_MODEL: u64 = 0xfe53_c9d4_0932_daeb;

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Split {
    backing: String,
    doubles: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
struct Segment {
    start: f64,
    end: f64,
    singer: u8,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    ensemble: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Singers {
    count: u8,
    segments: Vec<Segment>,
}

// A reviewed turn correction belongs to the recording, independently of
// the detector recipe and any optional backing/doubles media files.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct PartFix {
    pub version: String,
    pub singers: Singers,
}

impl Singers {
    fn validate(&self, duration: f64) -> Result<()> {
        ensure!(
            (1..=6).contains(&self.count) && self.segments.len() <= 20000,
            "Invalid singer count or too many segments"
        );
        let mut last = 0.;
        for s in &self.segments {
            ensure!(
                s.start >= last
                    && s.end > s.start
                    && s.end <= duration + 0.05
                    && (1..=self.count).contains(&s.singer),
                "Invalid singer timeline"
            );
            last = s.end;
        }
        Ok(())
    }

    fn singer_at(&self, time: f64) -> Option<u8> {
        let next = self.segments.partition_point(|s| s.end <= time);
        self.segments
            .get(next)
            .filter(|s| s.start <= time)
            .map(|s| s.singer)
    }
}

#[derive(Default)]
pub struct Queue {
    // Visible version plus the recipe requested to replace it, if any.
    versions: Mutex<HashMap<String, (String, Option<u64>)>>,
    serial: tokio::sync::Mutex<()>,
    pending: Mutex<VecDeque<String>>,
    wake: Notify,
}

impl Queue {
    pub fn versions(&self, rows: &mut [eta::Row]) {
        let map = self.versions.lock().unwrap();
        for row in rows.iter_mut().filter(|r| {
            r.song.status == "ready" && !r.song.instrumental && r.song.vocal_version.is_none()
        }) {
            row.song.vocal_version = map.get(&row.song.id).map(|(version, _)| version.clone());
        }
    }
    pub fn forget(&self, id: &str) {
        self.versions.lock().unwrap().remove(id);
        self.pending.lock().unwrap().retain(|v| v != id);
    }
    pub fn refresh(&self, id: &str) {
        self.versions.lock().unwrap().remove(id);
        self.enqueue(id);
    }
    fn enqueue(&self, id: &str) {
        let mut pending = self.pending.lock().unwrap();
        pending.retain(|v| v != id);
        pending.push_front(id.into());
        self.wake.notify_one();
    }
    fn mark(&self, id: &str, version: &str, upgrade: Option<u64>) {
        let mut versions = self.versions.lock().unwrap();
        if versions
            .get(id)
            .is_some_and(|(v, target)| v == version && *target == upgrade)
        {
            return;
        }
        versions.insert(id.into(), (version.into(), upgrade));
        if upgrade.is_some() {
            self.enqueue(id);
        }
    }
}

impl PartFix {
    pub fn checked(
        before: &Singers,
        after: Singers,
        duration: f64,
        positions: &[f64],
    ) -> Result<Self> {
        ensure!(
            duration.is_finite() && duration > 0.,
            "Invalid recording length"
        );
        ensure!(
            !positions.is_empty()
                && positions
                    .iter()
                    .all(|p| p.is_finite() && (0.0..=duration).contains(p)),
            "Invalid reported position"
        );
        before.validate(duration)?;
        after.validate(duration)?;
        let discovering = after.count == before.count + 1;
        ensure!(
            before.count == after.count || discovering,
            "Invalid change in number of vocal parts"
        );
        ensure!(
            before
                .segments
                .iter()
                .filter(|s| s.ensemble)
                .eq(after.segments.iter().filter(|s| s.ensemble)),
            "Changed ensemble cues"
        );
        for id in 1..=before.count {
            // Routing is per part, so a backing-only role cannot acquire a lead turn.
            let lead = |s: &Singers| s.segments.iter().any(|v| v.singer == id && !v.ensemble);
            ensure!(
                before.segments.iter().any(|v| v.singer == id)
                    && after.segments.iter().any(|v| v.singer == id)
                    && lead(before) == lead(&after),
                "Missing or reassigned vocal part"
            );
        }

        let mut positions = positions.to_vec();
        positions.sort_unstable_by(f64::total_cmp);
        positions.dedup();
        if discovering {
            // Both bounds on a qualifying report move forward with the turns.
            // Consume the earliest match so no report can justify two turns.
            let mut reports = positions.iter().copied();
            for turn in after.segments.iter().filter(|s| s.singer == after.count) {
                ensure!(
                    !turn.ensemble && turn.end - turn.start >= 4. - 1e-9,
                    "A new vocal part needs at least four seconds of lead"
                );
                ensure!(
                    reports.any(|p| turn.start >= p - 15.
                        && turn.end <= p + 15.
                        && turn.start <= p + 3.
                        && turn.end >= p - 3.),
                    "New vocal turn needs its own nearby report"
                );
            }
        }

        // Compare the actual assignment on every constant interval, including
        // gaps. Merely subdividing a turn is not a correction. Splitting at
        // report edges also prevents a change spanning two distant reports.
        let mut edges: Vec<_> = before
            .segments
            .iter()
            .chain(&after.segments)
            .flat_map(|s| [s.start, s.end])
            .chain(positions.iter().flat_map(|p| [p - 15., p + 15.]))
            .collect();
        edges.sort_unstable_by(f64::total_cmp);
        edges.dedup();
        let mut changed = false;
        for edge in edges.windows(2) {
            let singer = after.singer_at(edge[0]);
            if before.singer_at(edge[0]) == singer {
                continue;
            }
            ensure!(
                !discovering || singer == Some(after.count),
                "Discovery changed an unrelated vocal turn"
            );
            let next = positions.partition_point(|p| p + 15. < edge[1]);
            ensure!(
                positions.get(next).is_some_and(|p| p - 15. <= edge[0]),
                "Vocal turn changed outside the reported section"
            );
            changed = true;
        }
        ensure!(changed, "Vocal parts are unchanged");
        Ok(Self {
            version: uid(),
            singers: after,
        })
    }
}

fn file(path: &Path) -> Result<fs::Metadata> {
    let m = path.symlink_metadata()?;
    ensure!(m.is_file() && m.len() > 0, "Missing or unsafe vocal file");
    Ok(m)
}

fn read_json<T: serde::de::DeserializeOwned>(path: &Path) -> Result<T> {
    ensure!(file(path)?.len() <= JSON_LIMIT, "Oversized vocal metadata");
    Ok(serde_json::from_slice(&fs::read(path)?)?)
}

// Preserve the shipped recipe keys while distinguishing a replacement model
// even if it happens to have exactly the same size. Hash it once per change.
fn model_fingerprint(path: &Path) -> Result<u64> {
    type Fingerprint = (PathBuf, std::time::SystemTime, u64);
    static CACHE: std::sync::Mutex<Option<Fingerprint>> = std::sync::Mutex::new(None);
    let updated = file(path)?.modified()?;
    let mut cache = CACHE.lock().unwrap();
    if let Some((name, at, fingerprint)) = cache.as_ref()
        && name == path
        && *at == updated
    {
        return Ok(*fingerprint);
    }
    let mut hash = DefaultHasher::new();
    fs::read(path)?.hash(&mut hash);
    let fingerprint = hash.finish();
    *cache = Some((path.into(), updated, fingerprint));
    Ok(fingerprint)
}

fn detector() -> Result<(u64, bool)> {
    let mut hash = DefaultHasher::new();
    // The original on-disk cache namespace must survive a product rename.
    "chorus-vocal-analysis-v1".hash(&mut hash);
    fs::read(SCRIPT)?.hash(&mut hash);
    fs::read("tools/vocal_doubles.py").ok().hash(&mut hash);
    let same_split = matches!(hash.finish(), SPLIT_SCRIPTS | PARALLEL_SPLIT_SCRIPTS);
    fs::read("tools/singers.py").ok().hash(&mut hash);
    if let Some(revision) = std::env::var_os("PJEVO_REMOTE_RECIPE") {
        revision.hash(&mut hash);
    }
    let models = std::env::var_os("PJEVO_MODELS").unwrap_or_else(|| ".runtime/models".into());
    let model = PathBuf::from(models).join("singer.onnx");
    let size = fs::metadata(&model)
        .ok()
        .filter(|m| m.is_file())
        .map(|m| m.len());
    size.hash(&mut hash);
    if size != Some(26_530_589) {
        return Ok((hash.finish(), false));
    }
    let fingerprint = model_fingerprint(&model)?;
    if fingerprint != BUNDLED_MODEL {
        fingerprint.hash(&mut hash);
        return Ok((hash.finish(), false));
    }
    Ok((compatible_recipe(hash.finish()), same_split))
}

// These exact bundled revisions use the same features, weights, clustering
// and doubles detector. Keep existing timelines and avoid a library backfill.
fn compatible_recipe(revision: u64) -> u64 {
    match revision {
        0x7b85_9c56_9f45_6800 | 0x45da_6698_57f4_3bb5 => 0xdd46_5197_b4de_9515,
        other => other,
    }
}

fn recipe() -> Result<u64> {
    Ok(detector()?.0)
}

pub(crate) fn stem(
    folder: &Path,
    id: &str,
    url: &str,
    hash: &mut DefaultHasher,
) -> Result<PathBuf> {
    let name = url
        .strip_prefix(&format!("/media/{id}/"))
        .context("Non-local stem")?;
    let (base, ext) = name.split_once('.').context("Invalid stem")?;
    ensure!(
        valid_id(base) && matches!(ext, "wav" | "flac"),
        "Invalid stem name"
    );
    let path = folder.join(name);
    let meta = file(&path)?;
    name.hash(hash);
    meta.len().hash(hash);
    // FLAC STREAMINFO contains the encoder's PCM digest, which survives a ZIP
    // restore even when filesystem modification timestamps change.
    let mut header = [0; 42];
    if fs::File::open(&path)?.read_exact(&mut header).is_ok()
        && &header[..4] == b"fLaC"
        && header[4] & 127 == 0
        && header[26..].iter().any(|b| *b != 0)
    {
        header.hash(hash);
    } else {
        meta.modified()?
            .duration_since(UNIX_EPOCH)?
            .as_nanos()
            .hash(hash);
    }
    Ok(path)
}

// Fingerprints use the resident STREAMINFO header. Only a cache miss needs
// samples, and the processor gateway restores its own inputs in attached mode.
pub(crate) async fn hydrate_stem(id: &str, path: &Path) -> Result<()> {
    let name = path
        .file_name()
        .and_then(|v| v.to_str())
        .context("Invalid stem name")?;
    if name.ends_with(".flac") {
        crate::blob::hydrate(id, name).await?;
    }
    Ok(())
}

struct Source {
    folder: PathBuf,
    lead: PathBuf,
    backing: PathBuf,
    key: String,
    duration: f64,
}

#[derive(Serialize, Deserialize)]
struct Manifest {
    version: String,
    sizes: Option<[u64; 2]>,
    singers: Option<Singers>,
}

impl Source {
    fn open(root: &Path, d: &Details, revision: u64) -> Result<Self> {
        let id = &d.song.id;
        let folder = root.join(id);
        ensure!(
            valid_id(id) && d.song.status == "ready" && folder.is_dir() && !folder.is_symlink(),
            "Missing song"
        );
        let mut hash = DefaultHasher::new();
        revision.hash(&mut hash);
        d.song.duration.to_bits().hash(&mut hash);
        d.audio.original.hash(&mut hash);
        d.audio.instrumental.hash(&mut hash);
        let lead = stem(
            &folder,
            id,
            d.audio.lead.as_deref().context("Missing lead")?,
            &mut hash,
        )?;
        let backing = stem(
            &folder,
            id,
            d.audio.backing.as_deref().context("Missing backing")?,
            &mut hash,
        )?;
        Ok(Self {
            folder,
            lead,
            backing,
            key: format!("vocals-{:016x}", hash.finish()),
            duration: d.song.duration,
        })
    }

    fn manifest(&self) -> PathBuf {
        self.folder.join(format!("{}.json", self.key))
    }
    fn names(&self, version: &str) -> [String; 2] {
        ["backing", "doubles"].map(|v| format!("{}-{version}-{v}.flac", self.key))
    }
    fn load(&self) -> Result<Manifest> {
        let m: Manifest = read_json(&self.manifest())?;
        ensure!(
            m.version.len() == 32 && m.version.bytes().all(|c| c.is_ascii_hexdigit()),
            "Invalid cache version"
        );
        if let Some(s) = &m.singers {
            s.validate(self.duration)?;
        }
        if let Some(sizes) = m.sizes {
            for (file_name, len) in self.names(&m.version).into_iter().zip(sizes) {
                ensure!(
                    file(&self.folder.join(file_name))?.len() == len,
                    "Incomplete vocal analysis"
                );
            }
        }
        Ok(m)
    }

    async fn publish(&self, tmp: &Path) -> Result<Manifest> {
        ensure!(
            tmp.is_dir() && !tmp.is_symlink() && !self.folder.is_symlink(),
            "Unsafe output folder"
        );
        let version = uid();
        let data = tmp.join("singers.json");
        let singers = if data.try_exists()? {
            let s: Singers = read_json(&data)?;
            s.validate(self.duration)?;
            Some(s)
        } else {
            None
        };
        let a = tmp.join("backing.flac");
        let b = tmp.join("doubles.flac");
        let sizes = if a.try_exists()? || b.try_exists()? {
            let sizes = [file(&a)?.len(), file(&b)?.len()];
            let (left, right) = tokio::try_join!(flac(&a, self.duration), flac(&b, self.duration))?;
            ensure!(left == right, "Mismatched vocal tracks");
            for (src, name) in [a, b].iter().zip(self.names(&version)) {
                fs::hard_link(src, self.folder.join(name))?;
            }
            Some(sizes)
        } else {
            None
        };
        let m = Manifest {
            version,
            sizes,
            singers,
        };
        let staged = tmp.join(format!("manifest-{}.json", m.version));
        let mut writer = fs::File::create_new(&staged)?;
        serde_json::to_writer(&mut writer, &m)?;
        drop(writer);
        // A reviewed result might have been installed while analysis ran.
        // Create the marker exclusively and keep a valid concurrent winner.
        let destination = self.manifest();
        if let Err(e) = fs::hard_link(&staged, &destination) {
            if e.kind() != std::io::ErrorKind::AlreadyExists {
                return Err(e.into());
            }
            if let Ok(existing) = self.load() {
                if m.sizes.is_some() {
                    for name in self.names(&m.version) {
                        let _ = fs::remove_file(self.folder.join(name));
                    }
                }
                return Ok(existing);
            }
            // Invalid or incomplete caches can still be regenerated.
            fs::rename(staged, destination)?;
        }
        Ok(m)
    }
}

fn readable<'a>(
    root: &'a Path,
    d: &'a Details,
    detector: Option<(u64, bool)>,
) -> impl Iterator<Item = (Source, Manifest, Option<u64>)> + 'a {
    let current = detector.map(|(key, _)| key);
    let compatible = detector.is_some_and(|(_, compatible)| compatible);
    let legacy = [PREVIOUS_RECIPE, LEGACY_RECIPE]
        .into_iter()
        .filter(move |&key| compatible && Some(key) != current);
    current
        .into_iter()
        .chain(legacy)
        .filter_map(move |revision| {
            let source = Source::open(root, d, revision).ok()?;
            let data = source.load().ok()?;
            let upgrade = current.filter(|&target| target != revision);
            Some((source, data, upgrade))
        })
}

// Historical snapshots must not replace the live detector cache or queue work.
pub(crate) fn preview_singers(app: &App, d: &Details) -> Option<Singers> {
    if d.song.instrumental {
        return None;
    }
    if let Some(fix) = &d.part_fix {
        return Some(fix.singers.clone());
    }
    readable(&app.dir, d, detector().ok())
        .next()
        .and_then(|(_, m, _)| m.singers)
}

pub fn attach(app: &App, d: &mut Details) {
    attach_for(app, d, detector().ok());
}

fn attach_for(app: &App, d: &mut Details, current: Option<(u64, bool)>) {
    d.song.vocal_version = None;
    d.singers = None;
    d.vocal_split = None;
    if d.song.instrumental {
        return;
    }
    let selected = readable(&app.dir, d, current).next();
    if let Some((source, m, upgrade)) = selected {
        let id = &d.song.id;
        app.vocals.mark(id, &m.version, upgrade);
        if m.sizes.is_some() {
            let [backing, doubles] = source
                .names(&m.version)
                .map(|name| format!("/media/{id}/{name}"));
            d.vocal_split = Some(Split { backing, doubles });
        }
        d.song.vocal_version = Some(m.version);
        d.singers = m.singers;
    } else if app.vocals.versions.lock().unwrap().contains_key(&d.song.id) {
        // A missing derivative or newly installed model invalidates the cache.
        app.vocals.refresh(&d.song.id);
    }
    // Keep manifest URLs versioned by their actual audio, even when the
    // effective singer timeline has a separate, persistent correction.
    if d.song.status == "ready"
        && let Some(fix) = &d.part_fix
    {
        d.singers = Some(fix.singers.clone());
        d.song.vocal_version = Some(fix.version.clone());
    }
}

pub fn authorized(app: &App, d: &Details, file: &str) -> bool {
    if !file.starts_with("vocals-") {
        return false;
    }
    authorized_for(app, d, file, detector().ok())
}

fn authorized_for(app: &App, d: &Details, file: &str, current: Option<(u64, bool)>) -> bool {
    // A client may still be fetching an old pair after a new manifest appears.
    readable(&app.dir, d, current).any(|(source, m, _)| {
        m.sizes.is_some() && source.names(&m.version).iter().any(|name| name == file)
    })
}

// Workers and the operator command must only accept a current recipe hit.
async fn current_manifest(root: &Path, d: &Details, app: Option<&App>) -> Result<Manifest> {
    let src = Source::open(root, d, recipe()?)?;
    if let Ok(cached) = src.load() {
        return Ok(cached);
    }
    if !app.is_some_and(|app| app.models.parts.attached()) {
        for stem in [&src.lead, &src.backing] {
            hydrate_stem(&d.song.id, stem).await?;
        }
    }
    let scratch = || -> Result<Upload> {
        let tmp = Upload(src.folder.join(format!(".vocals-{}", uid())));
        fs::create_dir(&tmp.0)?;
        Ok(tmp)
    };
    let mut tmp = scratch()?;
    let report = |line: &str| {
        if let Some(app) = app
            && let Some(device) = reported_device("parts", line)
        {
            app.timing
                .lock()
                .unwrap()
                .device(&d.song.id, "parts", device);
        }
    };
    let reply = match app {
        Some(app) => {
            let input = serde_json::json!({
                "task": "parts", "lead":src.lead, "backing":src.backing, "out":tmp.0
            });
            app.models
                .parts
                .python(
                    "parts",
                    input,
                    360,
                    |reused| {
                        app.timing.lock().unwrap().worker_start(
                            &d.song.id,
                            eta::Phase::Parts,
                            reused,
                        )
                    },
                    |line| {
                        report(line);
                        Ok(())
                    },
                )
                .await?
        }
        None => crate::models::Reply::Standalone,
    };
    if !matches!(reply, crate::models::Reply::Complete(_)) {
        let mut cmd = Command::new("nice");
        if reply.is_retry() {
            // Discard any partial files before an isolated CPU retry.
            tmp = scratch()?;
            cmd.env("PJEVO_SINGER_DEVICE", "cpu");
        }
        run_reporting(
            cmd.args(["-n", "10", "python", SCRIPT])
                .arg(&src.lead)
                .arg(&src.backing)
                .arg(&tmp.0),
            "Vocal analysis",
            360,
            None,
            report,
        )
        .await?;
    }
    ensure!(
        Source::open(root, d, recipe()?)?.key == src.key,
        "Vocal inputs changed"
    );
    src.publish(&tmp.0).await
}

/// Analyze exactly one existing recording without running startup recovery,
/// creating a database, or touching the song's stored audio and metadata.
pub async fn analyze_one(data: &Path, id: &str) -> Result<String> {
    ensure!(valid_id(id), "Invalid song ID");
    let root = data.canonicalize()?;
    let lock = fs::OpenOptions::new()
        .read(true)
        .write(true)
        .open(root.join(".library.lock"))?;
    fs2::FileExt::try_lock_exclusive(&lock).context("Another server is using this library")?;
    let result = analyze_locked(&root, id).await;
    // Explicitly release on all exit paths, including a failed analysis.
    // Concurrent subprocess creation can briefly inherit the descriptor.
    fs2::FileExt::unlock(&lock)?;
    result
}

async fn analyze_locked(root: &Path, id: &str) -> Result<String> {
    let c = rusqlite::Connection::open_with_flags(
        root.join("library.sqlite3"),
        rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY,
    )?;
    let d = find(&c, id)?.context("Song not found")?;
    ensure!(
        d.song.id == id && d.song.status == "ready",
        "Track must be ready"
    );
    let result = current_manifest(&root.join("songs"), &d, None).await?;
    Ok(result.version)
}

async fn analyze(app: &App, d: &Details) -> Result<()> {
    let _slot = app.vocals.serial.lock().await;
    let m = current_manifest(&app.dir, d, Some(app)).await?;
    let id = &d.song.id;
    let current = app.get(id)?;
    if current.song.status == "processing" || current.audio == d.audio {
        app.vocals.mark(id, &m.version, None);
    }
    Ok(())
}

pub async fn prepare(app: &App, d: &Details) -> bool {
    // Drop the wait, not the analysis, on slower machines. The task completes
    // under the same concurrency limit and announces its version in /api/songs.
    let app = app.clone();
    let candidate = d.clone();
    let task = tokio::spawn(async move {
        let mut stop = app.stopping.subscribe();
        let result = tokio::select! {
            biased;
            _ = stop.wait_for(|b| *b) => return false,
            result = analyze(&app, &candidate) => result,
        };
        if let Err(e) = result {
            eprintln!(
                "Optional vocal analysis skipped for {}: {e}",
                candidate.song.id
            );
            return false;
        }
        true
    });
    matches!(timeout(Duration::from_secs(25), task).await, Ok(Ok(true)))
}

pub(crate) fn backlog(app: &App) -> Result<VecDeque<String>> {
    let c = app.conn.lock().unwrap();
    let mut q=c.prepare("SELECT id FROM songs WHERE json_extract(body,'$.status')='ready'
        AND NOT COALESCE(json_extract(body,'$.instrumental'),0)
        AND json_extract(body,'$.audio.lead') IS NOT NULL AND json_extract(body,'$.audio.backing') IS NOT NULL
        ORDER BY json_extract(body,'$.playedAt') DESC,rowid DESC")?;
    Ok(q.query_map([], |r| r.get(0))?
        .collect::<rusqlite::Result<_>>()?)
}

pub(crate) fn busy(app: &App) -> Result<bool> {
    Ok(app.next()?.is_some() || crate::feedback::runnable(&app.conn.lock().unwrap())?)
}

pub async fn worker(app: App) {
    let mut older = backlog(&app).unwrap_or_default();
    loop {
        if older.is_empty() && app.vocals.pending.lock().unwrap().is_empty() {
            app.vocals.wake.notified().await;
            continue;
        }
        if busy(&app).unwrap_or(true) {
            sleep(Duration::from_secs(2)).await;
            continue;
        }
        let next = app
            .vocals
            .pending
            .lock()
            .unwrap()
            .pop_front()
            .or_else(|| older.pop_front());
        if let Some(id) = next
            && let Ok(d) = app.get(&id)
            && d.song.status == "ready"
            && !d.song.instrumental
            && let Err(e) = analyze(&app, &d).await
        {
            eprintln!("Optional vocal analysis skipped for {id}: {e}");
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn bundled_parallel_detector_reuses_only_the_matching_cpu_recipe() {
        let mut hash = DefaultHasher::new();
        "chorus-vocal-analysis-v1".hash(&mut hash);
        include_bytes!("../../tools/split_vocals.py")
            .as_slice()
            .hash(&mut hash);
        Some(include_bytes!("../../tools/vocal_doubles.py").as_slice()).hash(&mut hash);
        assert_eq!(hash.finish(), PARALLEL_SPLIT_SCRIPTS);
        Some(include_bytes!("../../tools/singers.py").as_slice()).hash(&mut hash);
        Some(26_530_589_u64).hash(&mut hash);
        let cpu = 0xdd46_5197_b4de_9515;
        assert_eq!(compatible_recipe(hash.finish()), cpu);
        for key in [cpu, PREVIOUS_RECIPE, LEGACY_RECIPE, hash.finish() + 1] {
            assert_eq!(compatible_recipe(key), key);
        }
    }

    fn timeline(count: u8, turns: &[(f64, f64, u8)]) -> Singers {
        Singers {
            count,
            segments: turns
                .iter()
                .map(|&(start, end, singer)| Segment {
                    start,
                    end,
                    singer,
                    ensemble: false,
                })
                .collect(),
        }
    }

    #[test]
    fn corrections_are_confined_to_reported_windows_including_gaps() -> Result<()> {
        let before = timeline(2, &[(0., 20., 1), (20., 80., 2), (80., 100., 1)]);
        let moved = timeline(2, &[(0., 15., 1), (15., 85., 2), (85., 100., 1)]);
        // A report at 95 covers the entire 80..85 change. At 100 it misses it.
        let fix = PartFix::checked(&before, moved.clone(), 100., &[95., 0., 0., 5.])?;
        assert_eq!(fix.singers, moved);
        assert_eq!(fix.version.len(), 32);
        assert!(PartFix::checked(&before, moved.clone(), 100., &[100., 0., 0., 10.]).is_err());
        assert!(PartFix::checked(&before, moved.clone(), 100., &[0.]).is_err());
        for positions in [
            &[][..],
            &[0., 100., f64::NAN],
            &[0., 100., f64::INFINITY],
            &[0., 100., -1.],
            &[0., 100., 101.],
        ] {
            assert!(PartFix::checked(&before, moved.clone(), 100., positions).is_err());
        }
        for duration in [f64::NAN, f64::INFINITY, 0., -1.] {
            assert!(PartFix::checked(&before, moved.clone(), duration, &[0., 100.]).is_err());
        }
        let before = timeline(2, &[(0., 20., 1), (20., 100., 2)]);
        let after = timeline(2, &[(0., 80., 1), (80., 100., 2)]);
        // Checking only changed boundaries would miss the unrelated middle.
        assert!(PartFix::checked(&before, after.clone(), 100., &[20., 80.]).is_err());
        PartFix::checked(&before, after, 100., &[65., 35.])?;
        let with_gap = timeline(2, &[(0., 20., 1), (24., 100., 2)]);
        PartFix::checked(&before, with_gap, 100., &[20.])?;
        let equivalent = timeline(2, &[(0., 5., 1), (5., 20., 1), (20., 100., 2)]);
        assert!(PartFix::checked(&before, equivalent, 100., &[5.]).is_err());
        Ok(())
    }

    #[test]
    fn corrections_cannot_replace_roles_or_change_ensemble_routing() {
        let mut before = timeline(3, &[(0., 2., 1), (2., 4., 2), (4., 6., 3), (6., 9., 1)]);
        before.segments[2].ensemble = true;
        for change in [
            (|s: &mut Singers| s.count = 4) as fn(&mut Singers),
            |s| s.segments[1].singer = 1,
            |s| s.segments[0].singer = 3,
            |s| s.segments[2].ensemble = false,
            |s| s.segments[2].start = 4.1,
            |s| s.segments[1].start = 1.9,
            |s| s.segments[0].start = f64::NAN,
            |s| s.segments[3].end = 10.,
        ] {
            let mut bad = before.clone();
            change(&mut bad);
            assert!(PartFix::checked(&before, bad.clone(), 9., &[3.]).is_err());
            assert!(PartFix::checked(&bad, before.clone(), 9., &[3.]).is_err());
        }
    }

    #[test]
    fn discovery_can_split_a_solo_or_use_gaps_without_changing_backing() -> Result<()> {
        let solo = timeline(1, &[(0., 40., 1)]);
        let duet = timeline(2, &[(0., 10., 1), (10., 14., 2), (14., 40., 1)]);
        let fix = PartFix::checked(&solo, duet.clone(), 40., &[7., 13.])?;
        assert_eq!(fix.singers, duet);

        // A single new turn can bridge a gap between existing segments.
        let sparse = timeline(1, &[(0., 11., 1), (13., 40., 1)]);
        PartFix::checked(&sparse, duet, 40., &[17.])?;
        let mut before = timeline(2, &[(0., 10., 1), (20., 40., 2)]);
        before.segments[1].ensemble = true;
        let mut after = timeline(3, &[(0., 10., 1), (10., 20., 3), (20., 40., 2)]);
        after.segments[2].ensemble = true;
        PartFix::checked(&before, after.clone(), 40., &[15.])?;
        after.segments[2].start = 21.;
        after.segments[1].end = 21.;
        assert!(PartFix::checked(&before, after, 40., &[15.]).is_err());
        Ok(())
    }

    #[test]
    fn discovery_requires_a_distinct_nearby_report_covering_each_whole_turn() -> Result<()> {
        let before = timeline(1, &[(0., 40., 1)]);
        let two = timeline(
            2,
            &[(0., 10., 1), (10., 14., 2), (15., 19., 2), (19., 40., 1)],
        );
        let sparse = timeline(1, &[(0., 14., 1), (15., 40., 1)]);
        PartFix::checked(&sparse, two.clone(), 40., &[17., 12.])?;
        assert!(PartFix::checked(&sparse, two.clone(), 40., &[14., 14.]).is_err());
        assert!(PartFix::checked(&sparse, two, 40., &[11., 30.]).is_err());

        let turn = |start, end| timeline(2, &[(0., start, 1), (start, end, 2), (end, 40., 1)]);
        PartFix::checked(&before, turn(5., 35.), 40., &[20.])?;
        assert!(PartFix::checked(&before, turn(5., 35.), 40., &[10., 30.]).is_err());
        assert!(PartFix::checked(&before, turn(10., 14.), 40., &[17.1]).is_err());
        assert!(PartFix::checked(&before, turn(10., 13.99), 40., &[12.]).is_err());
        Ok(())
    }

    #[test]
    fn discovery_only_adds_one_lead_and_preserves_every_existing_role() -> Result<()> {
        let before = timeline(2, &[(0., 15., 1), (15., 25., 2)]);
        let valid = timeline(
            3,
            &[(0., 5., 1), (5., 10., 3), (10., 15., 1), (15., 25., 2)],
        );
        PartFix::checked(&before, valid.clone(), 25., &[12.])?;
        for change in [
            (|s: &mut Singers| s.count = 4) as fn(&mut Singers),
            |s| s.segments[1].ensemble = true,
            |s| s.segments[2].singer = 2,
            |s| s.segments[2].start = 11.,
            |s| s.segments[3].singer = 3,
            |s| s.segments[1].singer = 1,
        ] {
            let mut bad = valid.clone();
            change(&mut bad);
            assert!(PartFix::checked(&before, bad, 25., &[12., 18.]).is_err());
        }
        let full = |count| {
            let turns: Vec<_> = (1..=count)
                .map(|id| {
                    let end = f64::from(id) * 5.;
                    (end - 5., end, id)
                })
                .collect();
            timeline(count, &turns)
        };
        PartFix::checked(&full(5), full(6), 35., &[27.])?;
        assert!(PartFix::checked(&full(6), full(7), 35., &[32.]).is_err());
        Ok(())
    }

    fn fixture() -> Result<(Upload, App, Details)> {
        let dir = Upload(std::env::temp_dir().join(uid()));
        let app = Library::open(&dir.0)?;
        let mut d = Details::fresh();
        d.song.id = "sample".into();
        d.song.duration = 0.5;
        d.ready();
        let folder = app.dir.join("sample");
        fs::create_dir(&folder)?;
        d.audio.lead = Some("/media/sample/lead.flac".into());
        d.audio.backing = Some("/media/sample/backing.flac".into());
        fs::write(folder.join("lead.flac"), b"lead")?;
        fs::write(folder.join("backing.flac"), b"backing")?;
        save(&app.conn.lock().unwrap(), &mut d)?;
        Ok((dir, app, d))
    }

    #[tokio::test]
    async fn flat_negative_cache_and_timeline_safety() -> Result<()> {
        let (_dir, app, mut d) = fixture()?;
        let src = Source::open(&app.dir, &d, 1)?;
        let out = src.folder.join("testing");
        fs::create_dir(&out)?;
        let singer = out.join("singers.json");
        for bad in [
            r#"{"count":7,"segments":[]}"#,
            r#"{"count":2,"segments":[{"start":0,"end":0.5,"singer":3}]}"#,
            r#"{"count":1,"segments":[{"start":0,"end":9.2,"singer":1}]}"#,
            r#"{"count":2,"segments":[{"start":0,"end":0.3,"singer":1},{"start":0.2,"end":0.4,"singer":2}]}"#,
        ] {
            fs::write(&singer, bad)?;
            assert!(src.publish(&out).await.is_err());
            assert!(src.load().is_err());
        }
        fs::write(
            &singer,
            r#"{"count":2,"segments":[{"start":0,"end":0.15,"singer":1},{"start":0.2,"end":0.4,"singer":2,"ensemble":true}]}"#,
        )?;
        let cached = src.publish(&out).await?;
        assert!(cached.sizes.is_none());
        let timeline = src.load()?.singers.unwrap();
        assert_eq!(timeline.segments.len(), 2);
        let json = serde_json::to_value(timeline)?;
        assert!(json["segments"][0].get("ensemble").is_none());
        assert_eq!(json["segments"][1]["ensemble"], true);
        assert!(Source::open(&app.dir, &d, 2)?.load().is_err());
        let pre = d.audio.clone();
        fs::copy(
            src.folder.join("lead.flac"),
            src.folder.join("repair-lead.flac"),
        )?;
        d.audio.lead = Some("/media/sample/repair-lead.flac".into());
        assert!(Source::open(&app.dir, &d, 1)?.load().is_err());
        d.audio = pre;
        assert_eq!(
            Source::open(&app.dir, &d, 1)?.load()?.version,
            cached.version
        );
        fs::write(&src.lead, b"a changed stem")?;
        assert!(Source::open(&app.dir, &d, 1)?.load().is_err());
        d.audio.lead = Some("/media/sample/../lead.flac".into());
        assert!(Source::open(&app.dir, &d, 1).is_err());
        d.audio.lead = Some("/media/different/lead.flac".into());
        assert!(Source::open(&app.dir, &d, 1).is_err());
        Ok(())
    }

    async fn staged_backing(src: &Source) -> Result<PathBuf> {
        let out = src.folder.join("staging");
        fs::create_dir(&out)?;
        fs::write(out.join("pcm.raw"), vec![0; 88200])?;
        ensure!(
            Command::new("ffmpeg")
                .current_dir(&out)
                .args([
                    "-v",
                    "error",
                    "-f",
                    "s16le",
                    "-ar",
                    "44100",
                    "-ac",
                    "2",
                    "-i",
                    "pcm.raw",
                    "backing.flac"
                ])
                .status()
                .await?
                .success()
        );
        Ok(out)
    }

    #[tokio::test]
    async fn stored_turns_survive_restart_metadata_and_cache_changes_without_replacing_audio()
    -> Result<()> {
        let (dir, app, mut d) = fixture()?;
        let before = timeline(2, &[(0., 0.1, 1), (0.1, 0.5, 2)]);
        let after = timeline(2, &[(0., 0.2, 1), (0.2, 0.5, 2)]);
        let fix = PartFix::checked(&before, after, 0.5, &[0.2])?;
        d.part_fix = Some(fix.clone());
        save(&app.conn.lock().unwrap(), &mut d)?;
        drop(app);
        let app = Library::open(&dir.0)?;
        let list = || async {
            let rows = crate::songs(axum::extract::State(app.clone()))
                .await
                .unwrap()
                .0;
            rows[0].song.vocal_version.clone()
        };
        assert_eq!(list().await.as_ref(), Some(&fix.version));

        let mut internal = app.get("sample")?;
        let source = Source::open(&app.dir, &internal, 2)?;
        let out = staged_backing(&source).await?;
        fs::copy(out.join("backing.flac"), out.join("doubles.flac"))?;
        fs::write(out.join("singers.json"), serde_json::to_vec(&before)?)?;
        let manifest = source.publish(&out).await?;
        attach_for(&app, &mut internal, Some((2, true)));
        assert_eq!(internal.part_fix.as_ref(), Some(&fix));
        assert_eq!(internal.singers.as_ref(), Some(&fix.singers));
        assert_eq!(internal.song.vocal_version.as_ref(), Some(&fix.version));
        let split = internal.vocal_split.as_ref().unwrap();
        assert!(
            split.backing.contains(&manifest.version) && split.doubles.contains(&manifest.version)
        );
        assert_eq!(list().await.as_ref(), Some(&fix.version));

        let patch = crate::Changes {
            liked: Some(true),
            lyrics: None,
            title: Some("New title".into()),
            artist: None,
        };
        let state = || axum::extract::State(app.clone());
        let path = || axum::extract::Path("sample".into());
        let edited = crate::edit(state(), path(), Ok(axum::Json(patch)))
            .await
            .unwrap()
            .0;
        let view = crate::details(state(), path()).await.unwrap().0;
        for public in [edited, view] {
            assert!(public.song.liked && public.song.title == "New title");
            assert_eq!(public.song.vocal_version.as_ref(), Some(&fix.version));
            assert_eq!(public.singers.as_ref(), Some(&fix.singers));
            assert!(serde_json::to_value(public)?.get("partFix").is_none());
        }
        let stored = app.get("sample")?;
        assert_eq!(stored.part_fix, Some(fix));
        assert_eq!(stored.audio, d.audio);
        assert_eq!(source.load()?.singers, Some(before));
        Ok(())
    }

    #[tokio::test]
    async fn paired_streams_publish_atomically() -> Result<()> {
        let (_dir, app, d) = fixture()?;
        let src = Source::open(&app.dir, &d, 1)?;
        let out = staged_backing(&src).await?;
        assert!(src.publish(&out).await.is_err());
        fs::copy(out.join("backing.flac"), out.join("doubles.flac"))?;
        let m = src.publish(&out).await?;
        fs::remove_dir_all(&out)?;
        assert_eq!(src.load()?.version, m.version);
        let [a, b] = src.names(&m.version);
        assert!(src.folder.join(&a).is_file() && src.folder.join(&b).is_file());
        assert_eq!(fs::read(&src.backing)?, b"backing");
        fs::remove_file(src.folder.join(&a))?;
        assert!(src.load().is_err());
        assert_eq!(app.get("sample")?.audio, d.audio);
        assert_eq!(backlog(&app)?, ["sample"]);
        app.vocals.refresh("sample");
        app.vocals.refresh("sample");
        assert_eq!(app.vocals.pending.lock().unwrap().len(), 1);
        Ok(())
    }

    #[tokio::test]
    async fn legacy_parts_survive_upgrade_but_never_a_stem_change() -> Result<()> {
        let (_dir, app, mut d) = fixture()?;
        let detector = Some((2, true));
        let old = Source::open(&app.dir, &d, LEGACY_RECIPE)?;
        let previous = Source::open(&app.dir, &d, PREVIOUS_RECIPE)?;
        let new = Source::open(&app.dir, &d, 2)?;
        let unrelated = Source::open(&app.dir, &d, 3)?;
        let out = staged_backing(&old).await?;
        fs::copy(out.join("backing.flac"), out.join("doubles.flac"))?;
        fs::write(
            out.join("singers.json"),
            r#"{"count":2,"segments":[{"start":0,"end":0.5,"singer":1}]}"#,
        )?;
        let prior = old.publish(&out).await?;
        let invalid = unrelated.publish(&out).await?;
        let old_names = old.names(&prior.version);
        assert!(!authorized_for(
            &app,
            &d,
            &unrelated.names(&invalid.version)[0],
            detector
        ));

        // A running server may already have announced the old version.
        attach_for(&app, &mut d, Some((LEGACY_RECIPE, true)));
        assert!(app.vocals.pending.lock().unwrap().is_empty());
        attach_for(&app, &mut d, detector);
        assert!(new.load().is_err());
        assert_eq!(d.singers.as_ref().unwrap().count, 2);
        assert!(
            d.vocal_split
                .as_ref()
                .unwrap()
                .backing
                .ends_with(&old_names[0])
        );
        assert_eq!(d.song.vocal_version.as_ref(), Some(&prior.version));
        assert_eq!(
            app.vocals.pending.lock().unwrap().pop_front().as_deref(),
            Some("sample")
        );
        attach_for(&app, &mut d, detector);
        assert!(app.vocals.pending.lock().unwrap().is_empty());

        // Prefer the later detector if both generations are available.
        let interim = previous.publish(&out).await?;
        let interim_names = previous.names(&interim.version);
        attach_for(&app, &mut d, detector);
        assert_eq!(d.song.vocal_version.as_ref(), Some(&interim.version));
        assert_eq!(app.vocals.pending.lock().unwrap().len(), 1);
        assert_eq!(
            readable(&app.dir, &d, Some((PREVIOUS_RECIPE, true))).count(),
            2
        );
        assert_eq!(readable(&app.dir, &d, Some((2, false))).count(), 0);
        assert_eq!(readable(&app.dir, &d, None).count(), 0);

        // Current results win, but old media already handed to a player remains valid.
        fs::write(out.join("singers.json"), r#"{"count":1,"segments":[]}"#)?;
        let latest = new.publish(&out).await?;
        attach_for(&app, &mut d, detector);
        assert_eq!(d.song.vocal_version.as_ref(), Some(&latest.version));
        assert_eq!(d.singers.as_ref().unwrap().count, 1);
        assert_eq!(readable(&app.dir, &d, detector).count(), 3);
        assert_eq!(readable(&app.dir, &d, Some((2, false))).count(), 1);
        for name in old_names.iter().chain(&interim_names) {
            assert!(authorized_for(&app, &d, name, detector));
            assert!(!authorized_for(&app, &d, name, Some((2, false))));
        }
        // A late worker result cannot replace a reviewed current manifest.
        assert_eq!(new.publish(&out).await?.version, latest.version);
        assert_eq!(new.load()?.version, latest.version);

        // A damaged pair falls through to the next valid generation.
        fs::remove_file(new.folder.join(&new.names(&latest.version)[0]))?;
        attach_for(&app, &mut d, detector);
        assert_eq!(d.song.vocal_version.as_ref(), Some(&interim.version));
        fs::remove_file(previous.folder.join(&interim_names[0]))?;
        attach_for(&app, &mut d, detector);
        assert_eq!(d.song.vocal_version.as_ref(), Some(&prior.version));
        fs::write(&old.backing, b"changed backing")?;
        attach_for(&app, &mut d, detector);
        assert!(d.singers.is_none() && d.vocal_split.is_none());
        assert!(
            old_names
                .iter()
                .all(|name| !authorized_for(&app, &d, name, detector))
        );
        Ok(())
    }

    #[tokio::test]
    async fn operator_respects_library_lock_and_readiness() -> Result<()> {
        let (dir, app, mut d) = fixture()?;
        let run = || analyze_one(&dir.0, "sample");
        assert!(
            run()
                .await
                .unwrap_err()
                .to_string()
                .contains("using this library")
        );
        d.queue();
        save(&app.conn.lock().unwrap(), &mut d)?;
        drop(app);
        assert_eq!(run().await.unwrap_err().to_string(), "Track must be ready");
        assert!(analyze_one(&dir.0, "../sample").await.is_err());
        assert_eq!(Library::open(&dir.0)?.get("sample")?, d);
        Ok(())
    }
}
