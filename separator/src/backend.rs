//! Keep the audio pipeline and models identical across execution providers.
use anyhow::{Context, Result};
use ort::{
    environment::Environment,
    ep::{
        ArbitrarilyConfigurableExecutionProvider, CoreML, ExecutionProvider,
        coreml::{ComputeUnits, ModelFormat},
    },
    session::{Session, builder::AutoDevicePolicy},
};
use sha2::{Digest, Sha256};
use std::{
    env,
    fs::{self, File},
    io,
    path::{Path, PathBuf},
};

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(super) enum Backend {
    Cpu,
    CoreMl,
}

impl Backend {
    pub fn select() -> Self {
        let setting = env::var("PJEVO_ACCELERATOR").unwrap_or_default();
        let apple = cfg!(all(target_os = "macos", target_arch = "aarch64"));
        if apple
            && matches!(setting.as_str(), "" | "auto" | "coreml")
            && CoreML::is_available().unwrap_or(false)
        {
            Self::CoreMl
        } else {
            Self::Cpu
        }
    }

    pub fn name(self) -> &'static str {
        match self {
            Self::Cpu => "cpu",
            Self::CoreMl => "coreml",
        }
    }

    // Drop a failed session and its partial audio. Retry the *whole pass*
    // once, keeping the previous pass and disabling Core ML for this job.
    pub fn run<T>(&mut self, mut pass: impl FnMut(Self) -> Result<T>) -> Result<T> {
        match pass(*self) {
            Err(error) if *self == Self::CoreMl => {
                eprintln!("Core ML failed, retrying on CPU: {error:#}");
                *self = Self::Cpu;
                pass(*self)
            }
            result => result,
        }
    }

    pub fn open(self, env: &Environment, path: &Path) -> Result<Session> {
        let available = std::thread::available_parallelism()
            .map(usize::from)
            .unwrap_or(4);
        let threads = env::var("PJEVO_THREADS")
            .ok()
            .and_then(|v| v.parse::<usize>().ok())
            .filter(|&n| n > 0)
            .unwrap_or_else(|| available.saturating_sub(2).clamp(1, 10))
            .min(available);
        // Never allow ORT to auto-register another device on a CPU retry.
        let mut builder = Session::builder(env)?
            .with_auto_device(AutoDevicePolicy::PreferCPU)
            .map_err(ort::Error::<()>::from)?
            .with_intra_threads(threads)
            .map_err(ort::Error::<()>::from)?
            .with_inter_threads(1)
            .map_err(ort::Error::<()>::from)?
            .with_intra_op_spinning(false)
            .map_err(ort::Error::<()>::from)?;
        let mut cache = None;
        if self == Self::CoreMl {
            let mut provider = CoreML::default()
                .with_model_format(ModelFormat::MLProgram)
                .with_compute_units(ComputeUnits::CPUAndGPU)
                .with_arbitrary_config("RequireStaticInputShapes", "1")
                .with_arbitrary_config("AllowLowPrecisionAccumulationOnGPU", "0");
            // Read-only model directories and concurrent jobs can run uncached.
            cache = ModelCache::acquire(path, ort::info()).ok();
            if let Some(dir) = cache.as_ref().and_then(|c| c.path.to_str()) {
                provider = provider.with_model_cache_dir(dir);
            }
            // Both MDX graphs declare a symbolic batch. We always feed one window.
            builder = builder
                .with_dimension_override("batch_size", 1)
                .map_err(ort::Error::<()>::from)?
                .with_execution_providers([provider.build().error_on_failure()])
                .map_err(ort::Error::<()>::from)?;
        }
        let session = builder
            .commit_from_file(path)
            .with_context(|| format!("Opening model {}", path.display()));
        if let Some(cache) = cache {
            cache.finish(session.is_ok());
        }
        session
    }
}

// Only the two model sessions survive between recordings. Full content
// hashes make on-disk replacements visible even at an unchanged file size.
pub(super) struct SessionSlot<T>(Option<(Backend, [u8; 32], T)>);

impl<T> Default for SessionSlot<T> {
    fn default() -> Self {
        Self(None)
    }
}

impl<T> SessionSlot<T> {
    pub fn run<R>(
        &mut self,
        device: Backend,
        path: &Path,
        open: impl FnOnce() -> Result<T>,
        run: impl FnOnce(&mut T) -> Result<R>,
    ) -> Result<R> {
        let mut hash = Sha256::new();
        io::copy(&mut File::open(path)?, &mut hash)?;
        let digest: [u8; 32] = hash.finalize().into();
        let mut session = match self.0.take() {
            Some((old, weights, cached)) if old == device && weights == digest => cached,
            _ => open()?,
        };
        // Any failed inference discards this session before the CPU retry.
        let result = run(&mut session)?;
        self.0 = Some((device, digest, session));
        Ok(result)
    }
}

// ORT may otherwise reuse a compiled graph after only the weights changed.
// A lock and a completion marker keep interrupted compilations out of reuse.
struct ModelCache {
    _lock: File,
    path: PathBuf,
    marker: PathBuf,
}

impl ModelCache {
    fn acquire(model: &Path, runtime: &str) -> io::Result<Self> {
        let model = model.canonicalize()?;
        let root = model.with_file_name(".pjevo-coreml");
        let mut key = Sha256::new();
        key.update(b"v1:MLProgram:CPUAndGPU:batch1:fp32");
        key.update(runtime.as_bytes());
        key.update(
            fs::read("/System/Library/CoreServices/SystemVersion.plist").unwrap_or_default(),
        );
        io::copy(&mut File::open(model)?, &mut key)?;
        let folder = root.join(format!("{:x}", key.finalize()));
        fs::create_dir_all(&folder)?;
        let lock = File::options()
            .create(true)
            .append(true)
            .open(folder.join("lock"))?;
        lock.try_lock()?;
        let path = folder.join("compiled");
        let marker = folder.join("complete");
        if !marker.is_file() && path.exists() {
            fs::remove_dir_all(&path)?;
        }
        fs::create_dir_all(&path)?;
        Ok(Self {
            _lock: lock,
            path,
            marker,
        })
    }

    fn finish(self, success: bool) {
        if success {
            let _ = File::create(self.marker);
        } else {
            let _ = fs::remove_file(self.marker);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn failed_acceleration_restarts_once_and_stays_on_cpu() {
        let mut device = Backend::CoreMl;
        let mut tries = Vec::new();
        let mut pass = |backend| {
            tries.push(backend);
            anyhow::ensure!(backend == Backend::Cpu, "inference failed");
            Ok(42)
        };
        assert_eq!(device.run(&mut pass).unwrap(), 42);
        assert_eq!(device.run(pass).unwrap(), 42);
        assert_eq!(tries, [Backend::CoreMl, Backend::Cpu, Backend::Cpu]);
        assert!(device.run::<()>(|_| anyhow::bail!("cpu failed")).is_err());
    }

    #[test]
    fn warm_session_is_replaced_on_weight_change_error_and_device_switch() -> Result<()> {
        let path = env::temp_dir().join(format!("pjevo-session-{}", std::process::id()));
        fs::write(&path, "weights-1")?;
        let mut cached = SessionSlot::default();
        let mut calls = 0;
        let mut open = || {
            calls += 1;
            Ok(calls)
        };
        let check = |value: &mut usize| Ok(*value);
        assert_eq!(cached.run(Backend::CoreMl, &path, &mut open, check)?, 1);
        assert_eq!(cached.run(Backend::CoreMl, &path, &mut open, check)?, 1);
        fs::write(&path, "weights-2")?;
        assert_eq!(cached.run(Backend::CoreMl, &path, &mut open, check)?, 2);
        assert!(
            cached
                .run::<()>(Backend::CoreMl, &path, &mut open, |_| anyhow::bail!(
                    "bad prediction"
                ))
                .is_err()
        );
        assert_eq!(cached.run(Backend::CoreMl, &path, &mut open, check)?, 3);
        assert_eq!(cached.run(Backend::Cpu, &path, &mut open, check)?, 4);
        fs::remove_file(path)?;
        Ok(())
    }

    #[test]
    fn cache_tracks_weights_and_runtime_and_discards_partial_compiles() -> io::Result<()> {
        let root = env::temp_dir().join(format!("pjevo-coreml-{}", std::process::id()));
        fs::create_dir(&root)?;
        let model = root.join("test.onnx");
        fs::write(&model, b"A")?;
        let open = || ModelCache::acquire(&model, "ort-a");
        let cached = open()?;
        let test = cached.path.join("test");
        fs::write(&test, b"partial")?;
        assert!(open().is_err());
        drop(cached);
        let cached = open()?;
        assert!(!test.exists());
        fs::write(&test, b"complete")?;
        cached.finish(true);
        assert_eq!(open()?.path, test.parent().unwrap());
        assert_eq!(fs::read(&test)?, b"complete");
        assert_ne!(
            ModelCache::acquire(&model, "ort-b")?.path,
            test.parent().unwrap()
        );
        fs::write(&model, b"B")?;
        assert_ne!(open()?.path, test.parent().unwrap());
        fs::remove_dir_all(root)
    }
}
