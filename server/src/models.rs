//! Private, bounded worker pool. Children are lazy, exclusive to one library,
//! and retain models only while useful. Job payloads never enter argv or logs.
#[cfg(unix)]
mod attached;
use anyhow::{Result, ensure};
use serde_json::{Value, json};
use std::{
    env, io,
    path::Path,
    process::Stdio,
    sync::{
        Arc,
        atomic::{AtomicU64, Ordering::Relaxed},
    },
    time::Duration,
};
use tokio::{
    io::{AsyncBufReadExt, AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt, BufReader},
    process::{Child, Command},
    sync::Mutex,
    time::{Instant, sleep, timeout},
};

#[derive(Default)]
pub(crate) struct Workers {
    pub split: Slot,
    pub parts: Slot,
    pub speech: Slot,
    pub repair: Slot,
}

impl Workers {
    pub fn open(root: &Path) -> Result<Self> {
        let mut workers = Self::default();
        match env::var("PJEVO_PROCESSOR_MODE").as_deref() {
            Err(env::VarError::NotPresent) | Ok("embedded") => (),
            #[cfg(unix)]
            Ok("attached") => {
                ensure!(
                    !workers.split.idle.is_zero(),
                    "Attached workers need a positive idle period"
                );
                workers.listen(root)?;
            }
            _ => anyhow::bail!("Unsupported PJEVO_PROCESSOR_MODE"),
        }
        Ok(workers)
    }

    pub async fn shutdown(&self) {
        tokio::join!(
            self.split.close(),
            self.parts.close(),
            self.speech.close(),
            self.repair.close()
        );
    }

    pub fn status(&self) -> Value {
        json!({
            "split": self.split.status(),
            "parts": self.parts.status(),
            "speech": self.speech.status(),
            "repair": self.repair.status(),
            "mode": if self.split.attached() { "attached" } else { "embedded" },
        })
    }
}

pub(crate) enum Reply {
    Complete(Vec<u8>),
    Standalone,
    RetryCpu,
}

impl Reply {
    pub fn is_retry(&self) -> bool {
        matches!(self, Self::RetryCpu)
    }
}

#[derive(Default)]
struct Counts {
    starts: AtomicU64,
    reused: AtomicU64,
    completed: AtomicU64,
    failures: AtomicU64,
}

pub(crate) struct Slot {
    idle: Duration,
    session: Arc<Mutex<Option<Session>>>,
    stats: Counts,
    #[cfg(unix)]
    endpoint: Option<attached::Endpoint>,
}

/// Seconds of reuse after a job and seconds left on the current session.
#[derive(Debug, Clone, Copy, Default)]
pub(crate) struct Window {
    pub idle: f64,
    pub warm_for: f64,
}

impl Default for Slot {
    fn default() -> Self {
        let seconds = env::var("PJEVO_WORKER_IDLE_SECONDS")
            .ok()
            .and_then(|v| v.parse::<u64>().ok())
            .unwrap_or(120)
            .min(1800);
        Self {
            idle: Duration::from_secs(seconds),
            session: Arc::default(),
            stats: Counts::default(),
            #[cfg(unix)]
            endpoint: None,
        }
    }
}

struct Session {
    child: Option<Child>,
    input: Box<dyn AsyncWrite + Unpin + Send>,
    output: BufReader<Box<dyn AsyncRead + Unpin + Send>>,
    used: Instant,
    generation: u64,
}

#[derive(Debug)]
struct ReportFailed;
impl std::fmt::Display for ReportFailed {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("Could not save processing progress")
    }
}

const LIMIT: u64 = 8 * 1024 * 1024 + 128;
impl Session {
    async fn close(mut self) {
        // EOF lets Python finalize its multiprocessing handles and ONNX
        // sessions. kill_on_drop still bounds a hung child or cancellation.
        drop(self.input);
        if let Some(mut child) = self.child.take() {
            let _ = timeout(Duration::from_secs(3), child.wait()).await;
        }
    }

    async fn start(mut cmd: Command) -> Result<Self> {
        #[cfg(unix)]
        cmd.process_group(0);
        crate::providers::sanitize(&mut cmd);
        let mut child = cmd
            .env_remove("PJEVO_PROVIDER_TOKEN")
            .env_remove("PJEVO_PROVIDER_PROFILE_JSON")
            .env_remove("PJEVO_PROVIDER_PROFILE")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::inherit())
            .kill_on_drop(true)
            .spawn()?;
        let mut session = Self {
            input: Box::new(child.stdin.take().unwrap()),
            output: BufReader::new(Box::new(child.stdout.take().unwrap())),
            child: Some(child),
            generation: 0,
            used: Instant::now(),
        };
        ensure!(session.line().await? == b"pjevo-ready", "Worker not ready");
        Ok(session)
    }

    async fn line(&mut self) -> io::Result<Vec<u8>> {
        let mut line = Vec::new();
        (&mut self.output)
            .take(LIMIT)
            .read_until(b'\n', &mut line)
            .await?;
        if line.pop() != Some(b'\n') {
            return Err(io::Error::other("Truncated or oversized model response"));
        }
        Ok(line)
    }

    async fn exchange(
        &mut self,
        data: &[u8],
        mut report: impl FnMut(&str) -> Result<()>,
    ) -> Result<Reply> {
        self.input.write_all(data).await?;
        self.input.write_all(b"\n").await?;
        self.input.flush().await?;
        loop {
            let line = self.line().await?;
            match line.as_slice() {
                b"pjevo-done" => return Ok(Reply::Complete(Vec::new())),
                b"pjevo-failed" => return Ok(Reply::RetryCpu),
                _ => {
                    if let Some(result) = line.strip_prefix(b"pjevo-done ") {
                        return Ok(Reply::Complete(result.to_vec()));
                    }
                    ensure!(
                        line.len() < 256
                            && (line.starts_with(b"voc ")
                                || line.starts_with(b"kara ")
                                || line.starts_with(b"pjevo-device ")
                                || line.starts_with(b"pjevo-repair ")),
                        "Unexpected worker response"
                    );
                    if let Err(e) = report(std::str::from_utf8(&line)?) {
                        // A failed library write cannot be fixed by retrying inference.
                        return Err(e.context(ReportFailed));
                    }
                }
            }
        }
    }
}

impl Slot {
    pub(crate) fn attached(&self) -> bool {
        #[cfg(unix)]
        return self.endpoint.is_some();
        #[cfg(not(unix))]
        false
    }

    async fn start(&self, cmd: Command) -> Result<Session> {
        #[cfg(unix)]
        if let Some(endpoint) = &self.endpoint {
            return endpoint.next().await;
        }
        timeout(Duration::from_secs(8), Session::start(cmd)).await?
    }

    // A projection must never wait for an inference or extend an idle session.
    // A busy worker will get a fresh idle window when it returns successfully.
    pub(crate) fn window(&self) -> Window {
        let warm_for = match self.session.try_lock() {
            Err(_) => self.idle,
            Ok(guard) => match guard.as_ref() {
                Some(s) if s.child.as_ref().is_none_or(|c| c.id().is_some()) => {
                    self.idle.saturating_sub(s.used.elapsed())
                }
                _ => Duration::ZERO,
            },
        };
        Window {
            idle: self.idle.as_secs_f64(),
            warm_for: warm_for.as_secs_f64(),
        }
    }

    async fn close(&self) {
        let session = self.session.lock().await.take();
        if let Some(session) = session {
            session.close().await;
        }
    }

    fn status(&self) -> Value {
        let state = match self.session.try_lock() {
            #[cfg(unix)]
            Err(_)
                if self
                    .endpoint
                    .as_ref()
                    .is_some_and(|e| e.waiting.load(Relaxed)) =>
            {
                "waiting"
            }
            Err(_) => "busy",
            Ok(guard) => match guard.as_ref() {
                Some(s) if s.child.as_ref().is_none_or(|c| c.id().is_some()) => "warm",
                _ => "cold",
            },
        };
        json!({
            "state": state,
            "idleSeconds":self.idle.as_secs(),
            "started": self.stats.starts.load(Relaxed),
            "reused": self.stats.reused.load(Relaxed),
            "completed": self.stats.completed.load(Relaxed),
            "failures": self.stats.failures.load(Relaxed),
        })
    }

    // One reaper per child, with no strong reference to the library. It
    // cannot evict an in-flight child because the caller holds the lock.
    fn reap_idle(&self, generation: u64) {
        let weak = Arc::downgrade(&self.session);
        let idle = self.idle;
        tokio::spawn(async move {
            let mut remaining = idle;
            loop {
                sleep(remaining).await;
                let Some(slot) = weak.upgrade() else { break };
                let mut guard = slot.lock().await;
                let Some(current) = guard.as_ref() else { break };
                if current.generation != generation {
                    break;
                }
                remaining = idle.saturating_sub(current.used.elapsed());
                if remaining.is_zero() {
                    let child = guard.take().unwrap();
                    drop(guard);
                    child.close().await;
                    break;
                }
            }
        });
    }

    pub async fn python(
        &self,
        role: &'static str,
        request: Value,
        seconds: u64,
        on_start: impl FnOnce(bool),
        report: impl FnMut(&str) -> Result<()>,
    ) -> Result<Reply> {
        const SCRIPT: &str = "tools/model_worker.py";
        if !self.attached() && !Path::new(SCRIPT).is_file() {
            on_start(false);
            return Ok(Reply::Standalone);
        }
        let mut cmd = Command::new("nice");
        cmd.args([
            "-n",
            if role == "parts" { "10" } else { "5" },
            "python",
            "-B",
            SCRIPT,
            role,
        ])
        .env("OMP_NUM_THREADS", "2")
        .env("OPENBLAS_NUM_THREADS", "1");
        if !crate::providers::astra_enabled() {
            cmd.env("PJEVO_ASTRA", "off");
        }
        self.call(
            cmd,
            &serde_json::to_vec(&request)?,
            seconds,
            on_start,
            report,
        )
        .await
    }

    pub async fn call(
        &self,
        cmd: Command,
        data: &[u8],
        seconds: u64,
        on_start: impl FnOnce(bool),
        report: impl FnMut(&str) -> Result<()>,
    ) -> Result<Reply> {
        if self.idle.is_zero() || data.len() as u64 >= LIMIT {
            ensure!(!self.attached(), "Invalid attached worker request");
            on_start(false);
            return Ok(Reply::Standalone);
        }
        let mut slot = self.session.lock().await;
        // Taking the child out means that cancellation or timeout drops
        // it, so no late reply can ever be attributed to a different song.
        let current = match slot.take() {
            Some(s) if s.used.elapsed() >= self.idle => {
                s.close().await;
                None
            }
            session => session,
        };
        let current = match current {
            Some(mut s) => {
                let live = match &mut s.child {
                    Some(child) => matches!(child.try_wait(), Ok(None)),
                    // Never replay a job after dispatch. Probe a warm connection
                    // before sending the next job in case the Mac worker restarted.
                    None => matches!(timeout(Duration::from_secs(2), async {
                        s.input.write_all(b"pjevo-ping\n").await?;
                        s.line().await
                    }).await, Ok(Ok(line)) if line == b"pjevo-pong"),
                };
                live.then_some(s)
            }
            None => None,
        };
        // The session could have expired or failed while the job was queued.
        // Report the actual choice before charging process and model startup.
        on_start(current.is_some());
        let mut session = match current {
            Some(s) => {
                self.stats.reused.fetch_add(1, Relaxed);
                s
            }
            _ => {
                let mut s = match self.start(cmd).await {
                    Ok(s) => s,
                    Err(error) => {
                        self.stats.failures.fetch_add(1, Relaxed);
                        if self.attached() {
                            return Err(error);
                        }
                        return Ok(Reply::Standalone);
                    }
                };
                s.generation = self.stats.starts.fetch_add(1, Relaxed) + 1;
                self.reap_idle(s.generation);
                s
            }
        };

        let result = timeout(Duration::from_secs(seconds), session.exchange(data, report)).await;
        match result {
            Ok(Ok(reply @ Reply::Complete(_))) => {
                self.stats.completed.fetch_add(1, Relaxed);
                session.used = Instant::now();
                *slot = Some(session);
                Ok(reply)
            }
            Ok(Err(err)) if err.is::<ReportFailed>() => Err(err),
            Err(_) => {
                self.stats.failures.fetch_add(1, Relaxed);
                anyhow::bail!("Local model timed out")
            }
            _ => {
                self.stats.failures.fetch_add(1, Relaxed);
                if self.attached() {
                    anyhow::bail!("Processor stopped or failed during a job");
                }
                if let Some(child) = &mut session.child {
                    let _ = child.kill().await;
                }
                eprintln!("Discarded failed local worker, retrying in an isolated CPU process");
                Ok(Reply::RetryCpu)
            }
        }
    }
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    fn fixture() -> Command {
        let mut cmd = Command::new("/bin/sh");
        cmd.arg("-c").arg(
            r#"
            echo pjevo-ready
            number=0
            while IFS= read -r line; do
                number=$((number+1))
                case "$line" in
                    fail) echo pjevo-failed; exit 1 ;;
                    crash) exit 2 ;;
                    stall) echo 'voc 3/7'; read -r next; exit 3 ;;
                    *) echo "pjevo-done $number:$line" ;;
                esac
            done
        "#,
        );
        cmd
    }
    async fn job(slot: &Slot, input: &[u8], expect_reuse: bool) -> Result<Vec<u8>> {
        let mut start = None;
        let reply = slot
            .call(
                fixture(),
                input,
                5,
                |reused| start = Some(reused),
                |_| Ok(()),
            )
            .await?;
        assert_eq!(start, Some(expect_reuse));
        match reply {
            Reply::Complete(data) => Ok(data),
            _ => anyhow::bail!("Unexpected worker failure"),
        }
    }

    #[tokio::test]
    async fn reused_until_idle_or_failure() -> Result<()> {
        let slot = Slot {
            idle: Duration::from_secs(60),
            ..Slot::default()
        };
        assert_eq!(slot.window().warm_for, 0.);
        assert_eq!(job(&slot, b"a", false).await?, b"1:a");
        let warm = slot.window();
        assert_eq!(warm.idle, 60.);
        assert!(warm.warm_for > 0. && warm.warm_for <= warm.idle);
        assert_eq!(job(&slot, b"b", true).await?, b"2:b");
        for bad in [b"fail".as_slice(), b"crash"] {
            assert!(
                slot.call(fixture(), bad, 5, |reused| assert!(reused), |_| Ok(()))
                    .await?
                    .is_retry()
            );
            assert_eq!(slot.window().warm_for, 0.);
            assert_eq!(job(&slot, b"c", false).await?, b"1:c");
        }
        assert_eq!(slot.status()["reused"], 3);
        assert_eq!(slot.status()["failures"], 2);
        Ok(())
    }

    #[tokio::test]
    async fn cancelled_request_never_leaves_a_pending_result() -> Result<()> {
        let slot = Slot {
            idle: Duration::from_secs(60),
            ..Slot::default()
        };
        let waiting = tokio::sync::Notify::new();
        tokio::select! {
            _ = waiting.notified() => {},
            _ = slot.call(fixture(), b"stall", 5, |reused| assert!(!reused), |line| {
                assert_eq!(line, "voc 3/7");
                assert_eq!(slot.window().warm_for, 60.);
                waiting.notify_one();
                Ok(())
            }) => panic!("worker was expected to block"),
        }
        assert!(slot.session.lock().await.is_none());
        assert_eq!(job(&slot, b"fresh", false).await?, b"1:fresh");
        Ok(())
    }

    #[tokio::test]
    async fn idle_workers_are_released_and_zero_disables_reuse() -> Result<()> {
        let mut slot = Slot {
            idle: Duration::from_millis(45),
            ..Slot::default()
        };
        assert_eq!(job(&slot, b"idle", false).await?, b"1:idle");
        timeout(Duration::from_secs(3), async {
            while slot.session.lock().await.is_some() {
                sleep(Duration::from_millis(20)).await;
            }
        })
        .await?;
        assert_eq!(slot.window().warm_for, 0.);
        slot.idle = Duration::ZERO;
        let mut start = None;
        assert!(matches!(
            slot.call(fixture(), b"", 5, |reused| start = Some(reused), |_| Ok(()))
                .await?,
            Reply::Standalone
        ));
        assert_eq!(start, Some(false));
        assert_eq!(slot.window().idle, 0.);
        assert_eq!(slot.status()["started"], 1);
        Ok(())
    }
}
