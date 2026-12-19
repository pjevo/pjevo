use super::Metadata;
use anyhow::{Context, Result, ensure};
use serde::Deserialize;
use serde_json::Value;
use std::{env, process::Stdio};
use tokio::{
    io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader},
    process::{Child, ChildStdout, Command},
    sync::Mutex,
    time::{Duration, Instant, timeout},
};

pub fn enabled() -> bool {
    !crate::worker::offline() && env::var("PJEVO_MUSICBRAINZ").as_deref() != Ok("0")
}

#[derive(Default)]
pub struct Client(Mutex<State>);

#[derive(Default)]
struct State {
    process: Option<Process>,
    resume: Option<Instant>,
}

struct Process {
    child: Child,
    replies: BufReader<ChildStdout>,
}

#[derive(Deserialize)]
pub(super) struct Reply {
    #[serde(rename = "match")]
    pub matched: Option<Metadata>,
    #[serde(default)]
    pub candidates: Vec<Metadata>,
    error: Option<String>,
    #[serde(rename = "retryAfter")]
    retry_after: Option<u64>,
}

const UNAVAILABLE: &str = "MusicBrainz is temporarily unavailable. Try again later.";

impl Process {
    fn start() -> Result<Self> {
        let mut cmd = Command::new("python3");
        cmd.env_clear().env("PYTHONUTF8", "1");
        for key in ["PATH", "SSL_CERT_FILE", "SSL_CERT_DIR"] {
            if let Some(value) = env::var_os(key) {
                cmd.env(key, value);
            }
        }
        let mut child = cmd
            .args(["-B", "tools/musicbrainz/service.py", "--stdio"])
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .kill_on_drop(true)
            .spawn()?;
        let replies = BufReader::new(child.stdout.take().context(UNAVAILABLE)?);
        Ok(Self { child, replies })
    }
    async fn exchange(&mut self, data: Value) -> Result<Reply> {
        let mut request = serde_json::to_vec(&data)?;
        request.push(b'\n');
        self.child
            .stdin
            .as_mut()
            .context(UNAVAILABLE)?
            .write_all(&request)
            .await?;
        let mut line = Vec::new();
        (&mut self.replies)
            .take(1_000_000)
            .read_until(b'\n', &mut line)
            .await?;
        ensure!(line.last() == Some(&b'\n'), UNAVAILABLE);
        Ok(serde_json::from_slice(&line)?)
    }
}

impl Client {
    pub(super) async fn lookup(&self, data: Value) -> Result<Reply> {
        ensure!(enabled(), "MusicBrainz lookup is disabled.");
        let mut state = self.0.lock().await;
        ensure!(
            state.resume.is_none_or(|t| t <= Instant::now()),
            UNAVAILABLE
        );
        // Keep ownership outside State until a complete reply arrives. If the
        // caller disconnects, no later request can consume its partial reply.
        let mut process = match state.process.take() {
            Some(p) => p,
            None => Process::start().context(UNAVAILABLE)?,
        };
        let reply = timeout(Duration::from_secs(20), process.exchange(data))
            .await
            .context(UNAVAILABLE)?
            .context(UNAVAILABLE)?;
        state.process = Some(process);
        if reply.error.is_some() {
            state.resume = Some(
                Instant::now()
                    + Duration::from_secs(reply.retry_after.unwrap_or(30).clamp(1, 86400)),
            );
            anyhow::bail!(UNAVAILABLE)
        }
        Ok(reply)
    }
    pub(super) async fn cooldown(&self) -> Duration {
        self.0
            .lock()
            .await
            .resume
            .map(|t| t.saturating_duration_since(Instant::now()))
            .unwrap_or_default()
    }
}
