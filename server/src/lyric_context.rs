//! Private plain-text references for transcription and lyric repairs. These are
//! never song details, timed lines, argument strings, or playable media.
use crate::library::*;
use anyhow::{Context, Result, ensure};
use serde::{Deserialize, Serialize};
use std::{fs, path::Path};

const FILE: &str = "lyric-context.json";

#[derive(Serialize, Deserialize)]
pub(crate) struct LyricContext {
    context: String,
    pub credit: String,
}

#[derive(Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
struct Recording {
    song_id: String,
    external_id: String,
    title: String,
    artist: String,
    duration: f64,
}

impl Recording {
    fn new(song: &Song) -> Option<Self> {
        let external_id = song.external_id.as_ref()?;
        if !valid_id(&song.id) || external_id.len() != 11 || !valid_id(external_id) {
            return None;
        }
        Some(Self {
            song_id: song.id.clone(),
            external_id: external_id.clone(),
            title: song.title.clone(),
            artist: song.artist.clone(),
            duration: song.duration,
        })
    }
}

#[derive(Serialize, Deserialize)]
struct Cached<T> {
    #[serde(flatten)]
    recording: Recording,
    #[serde(flatten)]
    reference: T,
}

pub(crate) fn authorized(app: &App, song: &Song) -> Result<bool> {
    let Some(recording) = Recording::new(song) else {
        return Ok(false);
    };
    Ok(app.conn.lock().unwrap().query_row(
        "SELECT EXISTS(SELECT 1 FROM acquisition JOIN songs USING(id) WHERE id=? AND video=?)",
        [&song.id, &recording.external_id],
        |r| r.get(0),
    )?)
}

impl LyricContext {
    pub fn valid(&self) -> bool {
        let provider = self.credit.strip_prefix("Plain lyrics · ").unwrap_or("");
        let is_catalog =
            |name: &str| name == "Music catalog" || name.starts_with("Music catalog · ");
        // A timed LRCLIB result checked against the music catalog can credit both.
        (is_catalog(provider)
            || provider.strip_prefix("LRCLIB #").is_some_and(|label| {
                let (id, suffix) = label
                    .split_once(" · ")
                    .map_or((label, None), |(id, s)| (id, Some(s)));
                !id.is_empty()
                    && id.bytes().all(|c| c.is_ascii_digit())
                    && suffix.is_none_or(is_catalog)
            }))
            && self.credit.chars().count() <= 300
            && !self.credit.chars().any(char::is_control)
            && !self.context.trim().is_empty()
            && self.context.chars().count() <= 32_000
            && !self
                .context
                .chars()
                .any(|c| c.is_control() && !matches!(c, '\t' | '\r' | '\n'))
    }

    pub fn load(folder: &Path, song: &Song) -> Option<Self> {
        let path = folder.join(FILE);
        let meta = path.symlink_metadata().ok()?;
        if folder.is_symlink() || !meta.is_file() || meta.len() > 160 * 1024 {
            return None;
        }
        let mut data: serde_json::Value = serde_json::from_slice(&fs::read(path).ok()?).ok()?;
        crate::providers::normalize_record(&mut data).ok()?;
        let cached: Cached<Self> = serde_json::from_value(data).ok()?;
        (cached.recording == Recording::new(song)? && cached.reference.valid())
            .then_some(cached.reference)
    }

    pub fn save(&self, folder: &Path, song: &Song) -> Result<()> {
        ensure!(
            self.valid() && !folder.is_symlink(),
            "Invalid lyric context"
        );
        let data = Cached {
            recording: Recording::new(song).context("Invalid recording")?,
            reference: self,
        };
        let temp = folder.join(format!(".lyrics-{}", uid()));
        let mut options = fs::OpenOptions::new();
        options.create_new(true).write(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        let file = options.open(&temp)?;
        let result = (|| {
            serde_json::to_writer(file, &data)?;
            fs::rename(&temp, folder.join(FILE))?;
            Ok(())
        })();
        if result.is_err() {
            let _ = fs::remove_file(temp);
        }
        result
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn references_belong_to_one_recording_and_stay_private() -> Result<()> {
        let dir = crate::Upload(std::env::temp_dir().join(uid()));
        fs::create_dir(&dir.0)?;
        let mut song = Song {
            id: "local_id".into(),
            external_id: Some("video_id_01".into()),
            title: "Test".into(),
            artist: "Example".into(),
            duration: 123.458,
            ..Default::default()
        };
        let mut reference = LyricContext {
            context: "Synthetic\nReference".into(),
            credit: "Plain lyrics · Music catalog · Source".into(),
        };
        reference.save(&dir.0, &song)?;
        let path = dir.0.join(FILE);
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(fs::metadata(&path)?.permissions().mode() & 0o077, 0);
        }
        let cached = LyricContext::load(&dir.0, &song).unwrap();
        let body = serde_json::to_value(&cached)?;
        assert_eq!(body.as_object().unwrap().len(), 2);
        assert_eq!(body["context"], reference.context);
        assert_eq!(body["credit"], reference.credit);
        reference.credit = "Plain lyrics · LRCLIB #122".into();
        reference.save(&dir.0, &song)?;
        assert_eq!(
            LyricContext::load(&dir.0, &song).unwrap().credit,
            reference.credit
        );
        reference.credit.push_str(" · Music catalog · Source");
        assert!(reference.valid());
        for field in ["title", "artist", "id", "externalId", "duration"] {
            let mut changed = serde_json::to_value(&song)?;
            changed[field] = if field == "duration" {
                7.5.into()
            } else {
                "different01".into()
            };
            assert!(LyricContext::load(&dir.0, &serde_json::from_value(changed)?).is_none());
        }
        song.external_id = None;
        assert!(reference.save(&dir.0, &song).is_err());
        fs::write(&path, b"incomplete")?;
        song.external_id = Some("video_id_01".into());
        assert!(LyricContext::load(&dir.0, &song).is_none());
        reference.context = "a".repeat(32_001);
        assert!(reference.save(&dir.0, &song).is_err());
        Ok(())
    }
}
