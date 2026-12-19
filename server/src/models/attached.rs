//! Single-host transport. Only the orchestrator opens the library. Workers
//! connect to a private socket for each capability and receive work on demand.
use super::{Session, Workers};
use anyhow::{Context, Result, ensure};
use std::fs;
use std::os::unix::fs::{DirBuilderExt, FileTypeExt, PermissionsExt};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering::Relaxed};
use tokio::io::{AsyncWriteExt, BufReader};
use tokio::net::UnixListener;
use tokio::time::{Duration, Instant, timeout};

pub(super) struct Endpoint {
    path: PathBuf,
    listener: UnixListener,
    pub(super) waiting: AtomicBool,
}

impl Drop for Endpoint {
    fn drop(&mut self) {
        let _ = fs::remove_file(&self.path);
    }
}

impl Endpoint {
    fn bind(dir: &Path, role: &str) -> Result<Self> {
        let path = dir.join(role);
        // Library::open has the exclusive library lock. A prior crash can
        // leave socket files behind, never unlink other files or symlinks.
        if let Ok(meta) = path.symlink_metadata() {
            ensure!(
                meta.file_type().is_socket(),
                "Unexpected file at {}",
                path.display()
            );
            fs::remove_file(&path)?;
        }
        let listener = UnixListener::bind(&path)
            .with_context(|| format!("Cannot bind processor socket {}", path.display()))?;
        Ok(Self {
            path,
            listener,
            waiting: AtomicBool::new(false),
        })
    }

    pub(super) async fn next(&self) -> Result<Session> {
        // The slot mutex ensures only one pending claim per role.
        struct Waiting<'a>(&'a AtomicBool);
        impl Drop for Waiting<'_> {
            fn drop(&mut self) {
                self.0.store(false, Relaxed);
            }
        }
        let _waiting = Waiting(&self.waiting);
        self.waiting.store(true, Relaxed);
        let mode = if crate::worker::offline() {
            "offline"
        } else if !crate::providers::astra_enabled() {
            "off"
        } else {
            match std::env::var("PJEVO_ASTRA").as_deref() {
                Ok("api") => "api",
                Ok("codex") | Err(std::env::VarError::NotPresent) => "codex",
                _ => "off",
            }
        };
        let hello = format!("pjevo-v1 {mode}\n");
        loop {
            let (mut stream, _) = self.listener.accept().await?;
            // A processor that stopped before its first job can still be in the backlog.
            if stream.write_all(hello.as_bytes()).await.is_err() {
                continue;
            }
            let (read, write) = stream.into_split();
            let mut session = Session {
                child: None,
                generation: 0,
                input: Box::new(write),
                output: BufReader::new(Box::new(read)),
                used: Instant::now(),
            };
            match timeout(Duration::from_secs(8), session.line()).await {
                Ok(Ok(line)) if line == b"pjevo-ready" => return Ok(session),
                Ok(Err(_)) => continue,
                _ => anyhow::bail!("Processor handshake failed"),
            }
        }
    }
}

impl Workers {
    pub(super) fn listen(&mut self, root: &Path) -> Result<()> {
        let dir = root.join(".processor");
        match fs::DirBuilder::new().mode(0o700).create(&dir) {
            Ok(()) => (),
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => (),
            Err(e) => return Err(e.into()),
        }
        let meta = dir.symlink_metadata()?;
        ensure!(
            meta.is_dir() && meta.permissions().mode() & 0o077 == 0,
            "Expected private processor directory {}",
            dir.display()
        );
        for (role, slot) in [
            ("split", &mut self.split),
            ("speech", &mut self.speech),
            ("parts", &mut self.parts),
            ("repair", &mut self.repair),
        ] {
            slot.endpoint = Some(Endpoint::bind(&dir, role)?);
        }
        Ok(())
    }
}
