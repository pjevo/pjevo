//! Optional, disposable cache of the completed first pass. The server owns
//! the output directory exclusively. No partial ONNX windows are reused.
use super::{Backend, Frame, VOCALS};
use sha2::{Digest, Sha256};
use std::{
    fs::{self, File},
    io::{self, Read, Write},
    path::{Path, PathBuf},
};

const FILE: &str = "_vocals.checkpoint";

pub(super) struct Checkpoint {
    path: PathBuf,
    key: [u8; 32],
    frames: usize,
}

impl Checkpoint {
    pub fn new(
        out: &Path,
        mix: &[Frame],
        models: &Path,
        runtime: &Path,
        backend: Backend,
    ) -> io::Result<Self> {
        // Hash decoded samples so a fresh WAV header won't invalidate a match.
        // Include the implementation and compiled dependencies automatically.
        let mut hash = Sha256::new();
        hash.update(b"pjevo:vocals:v1");
        hash.update(std::env::consts::ARCH);
        hash.update(backend.name());
        hash.update(include_bytes!("backend.rs"));
        hash.update(include_bytes!("main.rs"));
        hash.update(include_bytes!("stft.rs"));
        hash.update(include_bytes!("windows.rs"));
        hash.update(include_bytes!("../Cargo.lock"));
        hash.update((mix.len() as u64).to_le_bytes());
        hash.update(bytemuck::cast_slice::<Frame, u8>(mix));
        for file in [
            models.join(format!("{}.onnx", VOCALS.stem)),
            runtime.to_owned(),
        ] {
            let mut input = File::open(file)?;
            hash.update(input.metadata()?.len().to_le_bytes());
            io::copy(&mut input, &mut hash)?;
        }
        Ok(Self {
            path: out.join(FILE),
            key: hash.finalize().into(),
            frames: mix.len(),
        })
    }

    pub fn load(&self) -> Option<Vec<Frame>> {
        let meta = fs::symlink_metadata(&self.path).ok()?;
        if !meta.is_file() || meta.len() != 64 + self.frames as u64 * size_of::<Frame>() as u64 {
            return None;
        }
        let mut file = File::open(&self.path).ok()?;
        let mut header = [0; 64];
        file.read_exact(&mut header).ok()?;
        if header[..32] != self.key {
            return None;
        }
        let mut vocals = vec![[0.0; 2]; self.frames];
        let bytes = bytemuck::cast_slice_mut::<Frame, u8>(&mut vocals);
        file.read_exact(bytes).ok()?;
        if Sha256::digest(&*bytes)[..] != header[32..]
            || !vocals.as_flattened().iter().all(|n| n.is_finite())
        {
            return None;
        }
        Some(vocals)
    }

    pub fn save(&self, vocals: &[Frame]) -> io::Result<()> {
        let bytes = bytemuck::cast_slice::<Frame, u8>(vocals);
        let tmp = self.path.with_extension("checkpoint.tmp");
        let _ = fs::remove_file(&tmp);
        let mut file = File::create_new(&tmp)?;
        let result = (|| {
            file.write_all(&self.key)?;
            file.write_all(&Sha256::digest(bytes))?;
            file.write_all(bytes)?;
            file.sync_all()?;
            drop(file);
            fs::rename(&tmp, &self.path)
        })();
        if result.is_err() {
            let _ = fs::remove_file(tmp);
        }
        result
    }

    pub fn clear(out: &Path) {
        let _ = fs::remove_file(out.join(FILE));
        let _ = fs::remove_file(out.join(FILE).with_extension("checkpoint.tmp"));
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_a_complete_matching_pass_can_resume() -> io::Result<()> {
        let dir = std::env::temp_dir().join(format!("pjevo-cache-{}", std::process::id()));
        fs::create_dir(&dir)?;
        let model = dir.join("voc.onnx");
        let runtime = dir.join("runtime");
        fs::write(&model, b"model-a")?;
        fs::write(&runtime, b"runtime-a")?;
        let mix = [[0.1, 0.9], [0.2, 0.3]];
        let vocals = [[-0.0, 0.2], [-1.01, 0.1]];
        let open = |input: &[Frame]| Checkpoint::new(&dir, input, &dir, &runtime, Backend::Cpu);
        let pass = open(&mix)?;
        let tmp = dir.join("_vocals.checkpoint.tmp");
        fs::write(&tmp, b"interrupted write")?;
        assert!(pass.load().is_none());
        pass.save(&vocals)?;
        assert!(!tmp.exists());
        assert!(
            Checkpoint::new(&dir, &mix, &dir, &runtime, Backend::CoreMl)?
                .load()
                .is_none()
        );
        let restored = open(&mix)?.load().unwrap();
        assert_eq!(
            bytemuck::cast_slice::<Frame, u8>(&restored),
            bytemuck::cast_slice::<Frame, u8>(&vocals)
        );

        let mut other = mix;
        other[0][0] += 0.001;
        assert!(open(&other)?.load().is_none());
        assert!(open(&mix[..1])?.load().is_none());
        fs::write(&model, b"model-b")?;
        assert!(open(&mix)?.load().is_none());
        fs::write(&model, b"model-a")?;
        fs::write(&runtime, b"runtime-b")?;
        assert!(open(&mix)?.load().is_none());

        let mut bytes = fs::read(&pass.path)?;
        *bytes.last_mut().unwrap() ^= 1;
        fs::write(&pass.path, &bytes)?;
        assert!(pass.load().is_none());
        fs::write(&pass.path, &bytes[..64])?;
        assert!(pass.load().is_none());
        pass.save(&[[f32::NAN, 1.0], [1.0, 2.0]])?;
        assert!(pass.load().is_none());
        Checkpoint::clear(&dir);
        assert!(!pass.path.exists());
        fs::remove_dir_all(dir)
    }
}
