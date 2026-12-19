//! Durable state for the one foreground separation. _decode is FFmpeg's
//! scratch space and is never recovered. Only a published WAV can enter _work.
use super::*;
use std::{io::Read, time::SystemTime};

const MARKER: &str = "split.json";
const STEMS: [&str; 3] = ["lead.wav", "backing.wav", "instrumental.wav"];

#[derive(serde::Serialize, serde::Deserialize, PartialEq)]
struct File {
    size: u64,
    modified: SystemTime,
    #[cfg(unix)]
    identity: (u64, u64),
}

fn stamp(path: &Path) -> Result<File> {
    #[cfg(unix)]
    use std::os::unix::fs::MetadataExt;
    let m = path.symlink_metadata()?;
    ensure!(m.is_file() && m.len() > 0, "Invalid checkpoint file");
    Ok(File {
        size: m.len(),
        modified: m.modified()?,
        #[cfg(unix)]
        identity: (m.dev(), m.ino()),
    })
}

// Both FFmpeg and the separator write 44.1 kHz stereo float WAV, with
// different header sizes. Check the finalized RIFF and data lengths, not
// just the existence of files an interrupted process may have opened.
fn frames(path: &Path, file: &File) -> Result<u64> {
    let mut header = [0; 4096];
    let n = fs::File::open(path)?.read(&mut header)?;
    let h = &header[..n];
    let size = |b: &[u8]| u32::from_le_bytes(b[..4].try_into().unwrap()) as u64;
    ensure!(
        n >= 12 && &h[..4] == b"RIFF" && &h[8..12] == b"WAVE" && size(&h[4..]) + 8 == file.size,
        "Incomplete WAV"
    );
    let mut pos = 12;
    let mut valid = false;
    while pos + 8 <= n {
        let name = &h[pos..pos + 4];
        let len = size(&h[pos + 4..]);
        pos += 8;
        if name == b"data" {
            ensure!(
                valid && len > 0 && len % 8 == 0 && pos as u64 + len == file.size,
                "Incomplete WAV data"
            );
            return Ok(len / 8);
        }
        ensure!(len <= (n - pos) as u64, "Invalid WAV header");
        let bytes = &h[pos..pos + len as usize];
        if name == b"fmt " && len >= 16 {
            valid = (bytes[..2] == [3, 0]
                || (bytes[..2] == [254, 255] && len >= 40 && size(&bytes[24..]) == 3))
                && bytes[2..4] == [2, 0]
                && size(&bytes[4..]) == 44100
                && bytes[12..16] == [8, 0, 32, 0];
        }
        pos += (len + len % 2) as usize;
    }
    bail!("Missing WAV data")
}

#[derive(serde::Serialize, serde::Deserialize)]
struct State {
    source: File,
    input: File,
    stems: Option<[File; 3]>,
}

impl State {
    fn read(tmp: &Path) -> Result<Self> {
        let path = tmp.join(MARKER);
        ensure!(stamp(&path)?.size <= 4096, "Invalid split checkpoint");
        Ok(serde_json::from_slice(&fs::read(path)?)?)
    }

    fn write(&self, tmp: &Path) -> Result<()> {
        let path = tmp.join(format!("split-{}.tmp", uid()));
        fs::write(&path, serde_json::to_vec(self)?)?;
        fs::rename(path, tmp.join(MARKER))?;
        Ok(())
    }

    fn stems(&self, tmp: &Path) -> Result<[File; 3]> {
        let frames_expected = frames(&tmp.join("original.wav"), &self.input)?;
        let read = |name| -> Result<_> {
            let path = tmp.join(name);
            let file = stamp(&path)?;
            ensure!(
                file.modified >= self.input.modified && frames(&path, &file)? == frames_expected,
                "Mismatched separated audio"
            );
            Ok(file)
        };
        Ok([read(STEMS[0])?, read(STEMS[1])?, read(STEMS[2])?])
    }
}

pub(super) fn recover(app: &App) -> Result<()> {
    let songs = {
        let c = app.conn.lock().unwrap();
        let mut q =
            c.prepare("SELECT body FROM songs WHERE json_extract(body,'$.status')='processing'")?;
        q.query_map([], |r| r.get::<_, String>(0))?
            .collect::<Result<Vec<_>, _>>()?
    };
    for row in songs {
        let song: Song = serde_json::from_str(&row)?;
        if valid_id(&song.id)
            && let Err(e) = restore(&app.dir.join(&song.id), &song)
        {
            eprintln!("Re-decoding interrupted recording {}: {e}", song.id);
        }
    }
    Ok(())
}

fn restore(folder: &Path, song: &Song) -> Result<()> {
    let tmp = folder.join("_work");
    let original = tmp.join("original.wav");
    let decoded = folder.join("_decoded.wav");
    if decoded.try_exists()? || !original.try_exists()? {
        return Ok(());
    }
    ensure!(
        folder.symlink_metadata()?.is_dir() && tmp.symlink_metadata()?.is_dir(),
        "Invalid work directory"
    );
    let input = stamp(&original)?;
    let source = stamp(&folder.join("source"))?;
    ensure!(
        (frames(&original, &input)? as f64 / 44100. - song.duration).abs() <= 0.002,
        "Decoded duration changed"
    );
    if tmp.join(MARKER).try_exists()? {
        let state = State::read(&tmp)?;
        ensure!(
            state.source == source && state.input == input,
            "Recording changed"
        );
    } else {
        // Upgrade from the previous worker. Only these persisted phases
        // prove the separator exited successfully for the entire recording.
        ensure!(input.modified >= source.modified, "Source replaced");
        let mut state = State {
            source,
            input,
            stems: None,
        };
        if matches!(
            song.stage.as_str(),
            "Transcribing vocals locally" | "Saving stems" | "Finding lead parts and doubles"
        ) {
            state.stems = state.stems(&tmp).ok();
        }
        state.write(&tmp)?;
    }
    fs::rename(original, decoded)?;
    Ok(())
}

/// Move the complete decode back into the work directory. Reuse separation
/// only for a single verified set; never combine fresh stems and old outputs.
pub(super) fn begin(folder: &Path, tmp: &Path) -> Result<bool> {
    fs::create_dir_all(tmp)?;
    ensure!(tmp.symlink_metadata()?.is_dir(), "Invalid work directory");
    let decoded = folder.join("_decoded.wav");
    let source = stamp(&folder.join("source"))?;
    let input = stamp(&decoded)?;
    let prior = State::read(tmp)
        .ok()
        .filter(|s| s.source == source && s.input == input);
    if let Some(state) = prior.as_ref()
        && let Some(expected) = &state.stems
        && STEMS
            .iter()
            .zip(expected)
            .all(|(name, old)| stamp(&tmp.join(name)).is_ok_and(|v| v == *old))
    {
        fs::rename(decoded, tmp.join("original.wav"))?;
        return Ok(true);
    }
    // Keep only the separator's own atomic, fingerprint-checked first pass.
    // A changed recording invalidates even that intermediate.
    for item in fs::read_dir(tmp)? {
        let item = item?;
        if prior.is_some()
            && item.file_name() == "_vocals.checkpoint"
            && item.file_type()?.is_file()
        {
            continue;
        }
        fs::remove_file(item.path())?;
    }
    State {
        source,
        input,
        stems: None,
    }
    .write(tmp)?;
    fs::rename(decoded, tmp.join("original.wav"))?;
    Ok(false)
}

pub(super) fn completed(tmp: &Path) -> Result<()> {
    let mut state = State::read(tmp)?;
    ensure!(
        state.input == stamp(&tmp.join("original.wav"))?
            && state.source == stamp(&tmp.parent().unwrap().join("source"))?,
        "Recording changed during separation"
    );
    state.stems = Some(state.stems(tmp)?);
    state.write(tmp)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn wav() -> Vec<u8> {
        let bytes = 44100u32 * 8;
        let mut data = b"RIFF".to_vec();
        data.extend((36 + bytes).to_le_bytes());
        data.extend(b"WAVEfmt \x10\0\0\0\x03\0\x02\0");
        data.extend(44100u32.to_le_bytes());
        data.extend(bytes.to_le_bytes());
        data.extend(b"\x08\0\x20\0data");
        data.extend(bytes.to_le_bytes());
        data.resize((44 + bytes) as usize, 0);
        data
    }

    fn setup(root: &Path, stage: &str) -> Result<App> {
        let app = Library::open(root)?;
        let mut d = Details::fresh();
        d.song.id = "track".into();
        d.song.duration = 1.;
        d.queue();
        d.song.stage = stage.into();
        d.lyrics = parse_lrc("[00:00.1]Test", 1.);
        save(&app.conn.lock().unwrap(), &mut d)?;
        let folder = app.dir.join("track");
        fs::create_dir_all(folder.join("_work"))?;
        fs::write(folder.join("source"), b"retained")?;
        fs::write(folder.join("_work/original.wav"), wav())?;
        Ok(app)
    }

    #[test]
    fn upgrade_recovers_decode_and_lyrics_but_not_uncommitted_outputs() -> Result<()> {
        let root = env::temp_dir().join(uid());
        let _scratch = Scratch(&root);
        let app = setup(&root, "Isolating harmonies · 100%")?;
        let expected = app.get("track")?;
        let folder = app.dir.join("track");
        let work = folder.join("_work");
        for stem in STEMS {
            fs::write(work.join(stem), wav())?;
        }
        drop(app);
        let app = Library::open(&root)?;
        recover(&app)?;
        recover(&app)?;
        assert_eq!(fs::read(folder.join("_decoded.wav"))?, wav());
        assert_eq!(app.get("track")?, expected);
        assert_eq!(fs::read(folder.join("source"))?, b"retained");
        assert!(!begin(&folder, &work)?);
        assert!(STEMS.iter().all(|s| !work.join(s).exists()));
        fs::write(work.join("_vocals.checkpoint"), b"first pass")?;
        fs::write(work.join("lead.wav"), b"truncated")?;
        recover(&app)?;
        assert!(!begin(&folder, &work)?);
        assert!(!work.join("lead.wav").exists());
        assert!(work.join("_vocals.checkpoint").is_file());
        Ok(())
    }

    #[tokio::test]
    async fn pause_during_save_keeps_verified_set_but_rejects_replaced_stem() -> Result<()> {
        let root = env::temp_dir().join(uid());
        let _scratch = Scratch(&root);
        let app = setup(&root, "Saving stems")?;
        let folder = app.dir.join("track");
        let work = folder.join("_work");
        for stem in STEMS {
            fs::write(work.join(stem), wav())?;
        }
        recover(&app)?;
        assert!(begin(&folder, &work)?); // Previous worker completed separation.
        completed(&work)?;
        recover(&app)?;
        let (_tx, rx) = tokio::sync::oneshot::channel();
        // Poll through the restored split and hold the lyrics handoff, so
        // dropping the future is deterministic and needs no external tools.
        tokio::select! {
            biased;
            result = process(&app, "track", Some(rx)) => panic!("Unexpected result: {result:?}"),
            _ = std::future::ready(()) => {}
        }
        assert_eq!(app.get("track")?.song.stage, "Resuming save");
        assert!(work.join("original.wav").exists());
        recover(&app)?;
        assert!(begin(&folder, &work)?);
        recover(&app)?;
        fs::write(work.join("backing.wav"), b"partial")?;
        assert!(!begin(&folder, &work)?);
        assert!(STEMS.iter().all(|s| !work.join(s).exists()));
        Ok(())
    }

    #[test]
    fn never_restore_partial_decode_or_a_changed_source() -> Result<()> {
        let root = env::temp_dir().join(uid());
        let _scratch = Scratch(&root);
        let app = setup(&root, "Transcribing vocals locally")?;
        let folder = app.dir.join("track");
        let work = folder.join("_work");
        fs::write(work.join("original.wav"), &wav()[..119])?;
        recover(&app)?;
        assert!(!folder.join("_decoded.wav").exists());
        fs::write(work.join("original.wav"), wav())?;
        recover(&app)?;
        assert!(!begin(&folder, &work)?); // No complete stem set.
        fs::write(folder.join("source"), b"replaced recording")?;
        recover(&app)?;
        assert!(!folder.join("_decoded.wav").exists());
        Ok(())
    }
}
