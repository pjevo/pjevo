//! Server-to-server provider v1. The endpoint and credentials are operator
//! configuration. Clients can supply recording IDs, never a fetch URL.
mod profile;
mod registry;
use crate::{library::*, retry, worker};
use anyhow::{Context, Result, bail, ensure};
use axum::body::Bytes;
pub(crate) use profile::{cache_credit, load_profile, migrate_library, normalize_record};
use registry::Plugin;
pub(crate) use registry::{
    can_acquire, can_resolve, catalog_cache_key, check_registry, initialize, metadata_lyrics,
    sanitize, valid_external_id,
};
use serde_json::{Value, json};
use std::{
    collections::VecDeque,
    env,
    path::Path,
    process::Stdio,
    time::{Duration, Instant},
};
use tokio::{
    io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader},
    process::{Child, ChildStdout, Command},
    time::timeout,
};

pub fn hosted() -> bool {
    env::var_os("PJEVO_PUBLIC_ORIGIN").is_some()
}

pub fn enabled() -> bool {
    !worker::offline() && (env::var_os("PJEVO_PROVIDER_API").is_some() || registry::available())
}

pub fn remote_origin() -> Option<String> {
    if worker::offline() {
        None
    } else {
        env::var("PJEVO_PROVIDER_ORIGIN").ok()
    }
}

pub fn config() -> Value {
    let mut config = if enabled() {
        json!({"mode":"service"})
    } else if let Some(origin) = remote_origin() {
        json!({"mode":"remote","origin":origin})
    } else {
        json!({"mode":"disabled"})
    };
    if registry::configured() && !worker::offline() {
        config["plugins"] = registry::public();
    } else if let Some(public) = profile::configured_links() {
        config["links"] = json!(public);
    }
    config
}

pub fn astra_enabled() -> bool {
    !worker::offline() && env::var("PJEVO_ASTRA").map_or(!hosted(), |v| v == "codex" || v == "api")
}

const RELAY: &str = "http://provider.internal";
const AUDIO_LIMIT: u64 = 150 * 1024 * 1024;

fn check_endpoint(origin: &str, public: Option<&str>, token: Option<&str>) -> Result<()> {
    if origin == RELAY {
        ensure!(
            public.is_some() && token.is_none(),
            "Provider relay requires hosted mode and edge authentication"
        );
        return Ok(());
    }
    let local = origin
        .strip_prefix("http://127.0.0.1:")
        .is_some_and(|s| s.parse::<u16>().is_ok_and(|p| p > 0 && p.to_string() == s));
    ensure!(
        (local || crate::origin::https_origin(origin)) && public != Some(origin),
        "Use a separate canonical HTTPS origin or http://127.0.0.1:<port> for each provider"
    );
    ensure!(
        token.is_some_and(|s| (32..=128).contains(&s.len()) && valid_token(s)),
        "Provider tokens must be 32–128 URL-safe characters"
    );
    Ok(())
}

fn valid_token(s: &str) -> bool {
    s.bytes()
        .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'_' | b'-'))
}

pub fn validate() -> Result<()> {
    if let Some(origin) = env::var_os("PJEVO_PROVIDER_API") {
        ensure!(
            env::var_os("PJEVO_PROVIDER_ORIGIN").is_none(),
            "Choose either a private provider API or a browser catalog"
        );
        check_endpoint(
            origin.to_str().context("Invalid provider origin")?,
            env::var("PJEVO_PUBLIC_ORIGIN").ok().as_deref(),
            env::var("PJEVO_PROVIDER_TOKEN").ok().as_deref(),
        )?;
    }
    Ok(())
}

pub fn surface(regular: bool) -> &'static str {
    if regular { "video" } else { "music" }
}

pub fn cover(id: &str) -> String {
    format!("/api/artwork/{id}")
}

// Keep explicit credits in order. Punctuation inside one artist's name is
// significant, so the display string is never split to manufacture credits.
pub fn clean_artists(value: &Value) -> Vec<String> {
    value
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
        .filter_map(|name| crate::clean(Some(name.to_owned())))
        .take(16)
        .collect()
}

type Reader = BufReader<ChildStdout>;

async fn line(input: &mut Reader) -> Result<Vec<u8>> {
    let mut line = Vec::new();
    input.take(16_384).read_until(b'\n', &mut line).await?;
    ensure!(
        line.pop() == Some(b'\n'),
        "Invalid or incomplete provider response"
    );
    Ok(line)
}

// Use the same curl runtime as local metadata lookups. Keep the token and
// request body out of argv, disable ambient proxy/config and never redirect.
async fn start(
    app: &App,
    plugin: Option<&Plugin>,
    operation: &str,
    request: &Value,
    seconds: u64,
    limit: u64,
) -> Result<(Child, Reader)> {
    ensure!(enabled(), "Provider unavailable");
    let (origin, token, payload) = if let Some(p) = plugin {
        if let Some(wait) = retry::saved(&app.conn.lock().unwrap(), &p.scope(operation))?
            && wait.retry_at > now()
        {
            return Err(wait.into());
        }
        (
            p.endpoint().to_owned(),
            p.token().map(str::to_owned),
            serde_json::to_string(request)?,
        )
    } else {
        (
            env::var("PJEVO_PROVIDER_API")?,
            env::var("PJEVO_PROVIDER_TOKEN").ok(),
            profile::encode(request)?,
        )
    };
    ensure!(payload.len() <= 16_384, "Provider request too large");
    let mut config = format!("data-raw = {}\n", serde_json::to_string(&payload)?);
    if let Some(token) = token {
        config.push_str(&format!("header = \"Authorization: Bearer {token}\"\n"));
    }
    let mut cmd = Command::new("curl");
    #[cfg(unix)]
    cmd.process_group(0);
    let mut child = cmd
        .env_clear()
        .env("PATH", env::var_os("PATH").unwrap_or_default())
        .args([
            "-q",
            "--silent",
            "--no-buffer",
            "--noproxy",
            "*",
            "--include",
            "--connect-timeout",
            "6",
            "--max-time",
            &seconds.to_string(),
            "--max-filesize",
            &limit.to_string(),
            "--header",
            "Content-Type: application/json",
            "--header",
            "Expect:",
            "--config",
            "-",
            "--url",
            &format!("{origin}/v1/{operation}"),
        ])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .kill_on_drop(true)
        .spawn()
        .context("Cannot start the provider client")?;
    child
        .stdin
        .take()
        .unwrap()
        .write_all(config.as_bytes())
        .await?;
    let mut input = BufReader::new(child.stdout.take().unwrap());
    let first = line(&mut input)
        .await
        .context("Cannot reach the recording provider")?;
    let status = std::str::from_utf8(&first)?
        .split_whitespace()
        .nth(1)
        .context("No HTTP status")?;
    let mut after = None;
    for n in 0..=96 {
        ensure!(n < 96, "Unexpected provider headers");
        let header = line(&mut input).await?;
        if header.is_empty() || header == b"\r" {
            break;
        }
        after = retry::after_header(&String::from_utf8_lossy(&header)).or(after);
    }
    if status == "429" {
        if let Some(p) = plugin {
            return Err(
                retry::record(&app.conn.lock().unwrap(), &p.scope(operation), after)?.into(),
            );
        }
        let scope = match operation {
            "audio" | "alternates" => "video",
            "artwork" => "artwork",
            "lyrics" => "music",
            _ => bail!("Catalog busy. Try again later."),
        };
        return Err(retry::record(&app.conn.lock().unwrap(), scope, after)?.into());
    }
    ensure!(
        status == "200",
        "Provider {operation} unavailable (HTTP {status})"
    );
    if let Some(p) = plugin {
        retry::recovered(&app.conn.lock().unwrap(), &p.scope(operation))?;
    }
    Ok((child, input))
}

pub async fn request(app: &App, operation: &str, body: &Value, seconds: u64) -> Result<Vec<u8>> {
    ensure!(enabled(), "Provider unavailable");
    if registry::configured() {
        return registry::request(app, operation, body, seconds).await;
    }
    ensure!(
        body["externalId"].as_str().is_none_or(valid_id),
        "No matching catalog"
    );
    request_one(app, None, operation, body, seconds).await
}

async fn request_one(
    app: &App,
    plugin: Option<&Plugin>,
    operation: &str,
    body: &Value,
    seconds: u64,
) -> Result<Vec<u8>> {
    let limit = if operation == "artwork" {
        5_000_000
    } else {
        2_000_000
    };
    timeout(Duration::from_secs(seconds + 2), async {
        let (mut child, input) = start(app, plugin, operation, body, seconds, limit).await?;
        let mut bytes = vec![];
        input.take(limit + 1).read_to_end(&mut bytes).await?;
        ensure!(
            bytes.len() as u64 <= limit && child.wait().await?.success(),
            "Incomplete provider response"
        );
        if plugin.is_none() && operation != "artwork" {
            profile::decode(&mut bytes)?;
        }
        Ok(bytes)
    })
    .await
    .context("Provider response timed out")?
}

// Separate artwork from interactive searches. Account responses are never
// cached downstream, so keep up to 16 MiB of thumbnails per running library.
#[derive(Default)]
pub struct Thumbnails(VecDeque<(String, Instant, Bytes)>);

impl Thumbnails {
    fn get(&self, id: &str) -> Option<Bytes> {
        self.0
            .iter()
            .rev()
            .find(|(key, at, _)| key == id && at.elapsed() < Duration::from_secs(3600))
            .map(|(_, _, image)| image.clone())
    }
    fn put(&mut self, id: &str, image: &Bytes) {
        if image.len() > 256 * 1024 {
            return;
        }
        if self.0.len() >= 64 {
            self.0.pop_front();
        }
        self.0
            .push_back((id.to_owned(), Instant::now(), image.clone()));
    }
}

pub async fn artwork(app: &App, video: &str) -> Result<Bytes> {
    ensure!(valid_external_id(video), "Invalid recording ID");
    if let Some(image) = app.thumbnails.lock().unwrap().get(video) {
        return Ok(image);
    }
    let _slot = app.artwork.acquire().await?;
    if let Some(image) = app.thumbnails.lock().unwrap().get(video) {
        return Ok(image);
    }
    if let Some(wait) = retry::saved(&app.conn.lock().unwrap(), "artwork")?
        && wait.retry_at > now()
    {
        return Err(wait.into());
    }
    let bytes = request(app, "artwork", &json!({"externalId":video}), 8).await?;
    ensure!(valid_image(&bytes), "Invalid artwork");
    retry::recovered(&app.conn.lock().unwrap(), "artwork")?;
    let image = Bytes::from(bytes);
    app.thumbnails.lock().unwrap().put(video, &image);
    Ok(image)
}

fn valid_image(bytes: &[u8]) -> bool {
    bytes.starts_with(b"\xff\xd8\xff")
        || bytes.starts_with(b"\x89PNG\r\n\x1a\n")
        || (bytes.starts_with(b"RIFF") && bytes.get(8..12) == Some(b"WEBP"))
}

#[derive(Debug)]
pub struct Unavailable;
impl std::fmt::Display for Unavailable {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("Recording unavailable.")
    }
}
impl std::error::Error for Unavailable {}

fn validate_audio(frame: &Value, expected: &str) -> Result<u64> {
    ensure!(
        frame["externalId"] == expected,
        "Provider returned a different recording"
    );
    ensure!(
        frame["meta"]["vcodec"] == "none",
        "Expected an audio-only recording"
    );
    frame["size"]
        .as_u64()
        .filter(|n| (1..=AUDIO_LIMIT).contains(n))
        .context("Invalid recording size")
}

pub async fn audio(app: &App, song: &Song, target: &Path) -> Result<Value> {
    let id = song
        .external_id
        .as_deref()
        .filter(|v| valid_external_id(v))
        .context("Invalid recording ID")?;
    let request = json!({"externalId":id, "surface":surface(song.catalog_source.as_deref()==Some("video")),
        "alternate":song.requested_external_id.is_some()});
    if !registry::configured() {
        ensure!(valid_id(id), "No matching catalog");
        return audio_one(app, song, target, None, id, &request).await;
    }
    let mut error = None;
    for plugin in registry::candidates("audio", &request) {
        let raw = plugin.raw(id).context("Invalid catalog")?;
        let mut body = request.clone();
        body["externalId"] = json!(raw);
        body["protocolVersion"] = json!(1);
        match audio_one(app, song, target, Some(&plugin), raw, &body).await {
            Ok(meta) => return Ok(meta),
            Err(e) => registry::prefer_error(&mut error, e),
        }
    }
    if error.is_none()
        && let Some(scope) = registry::missing_manifest(id)
    {
        return Err(retry::record(&app.conn.lock().unwrap(), &scope, Some(65))?.into());
    }
    Err(error.unwrap_or_else(|| anyhow::anyhow!("No matching audio provider")))
}

async fn audio_one(
    app: &App,
    song: &Song,
    target: &Path,
    plugin: Option<&Plugin>,
    id: &str,
    request: &Value,
) -> Result<Value> {
    let (mut child, mut input) = start(
        app,
        plugin,
        "audio",
        request,
        230,
        AUDIO_LIMIT + 1024 * 1024,
    )
    .await?;
    for _ in 0..4096 {
        let mut frame: Value = serde_json::from_slice(&line(&mut input).await?)
            .context("Invalid recording response")?;
        if let Some(p) = frame["progress"].as_f64() {
            ensure!((0.0..=100.0).contains(&p), "Invalid download progress");
            let mut timing = app.timing.lock().unwrap();
            let seen = timing.download_progress.entry(song.id.clone()).or_default();
            *seen = (*seen).max(p.ceil().min(99.) as u8);
            continue;
        }
        match frame["error"].as_str() {
            Some("unavailable") => return Err(Unavailable.into()),
            Some("rate_limited") => {
                return Err(retry::record(
                    &app.conn.lock().unwrap(),
                    &plugin
                        .map(|p| p.scope("audio"))
                        .unwrap_or_else(|| "video".into()),
                    frame["retryAfter"].as_u64(),
                )?
                .into());
            }
            Some(_) => bail!("Recording retrieval failed."),
            None => (),
        }
        if plugin.is_none() {
            normalize_record(&mut frame)?;
        }
        let size = validate_audio(&frame, id)?;
        // Each attempt gets its own scratch file in the job's temporary
        // directory. Never publish a partial transfer or reuse its bytes.
        let scratch = target.with_file_name(uid());
        let mut file = tokio::fs::File::create_new(&scratch).await?;
        let received = tokio::io::copy(&mut input.take(size + 1), &mut file).await?;
        ensure!(
            received == size && child.wait().await?.success(),
            "Incomplete recording transfer"
        );
        file.flush().await?;
        drop(file);
        tokio::fs::hard_link(&scratch, target).await?;
        return Ok(frame["meta"].take());
    }
    bail!("Too many download updates")
}

// Give queue tests a configured service without changing other tests' process environment.
#[cfg(test)]
pub fn run_with_service() -> Result<bool> {
    const TEST_API: &str = "http://127.0.0.1:1";
    if env::var("PJEVO_PROVIDER_API").as_deref() == Ok(TEST_API) && enabled() {
        return Ok(false);
    }
    let status = std::process::Command::new(env::current_exe()?)
        .args(["--exact", std::thread::current().name().unwrap()])
        .env_clear()
        .env("PJEVO_PROVIDER_API", TEST_API)
        .env("PJEVO_PROVIDER_TOKEN", "test".repeat(8))
        .env("PATH", "")
        .status()?;
    ensure!(status.success(), "Provider queue test failed");
    Ok(true)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn restrict_credentials_to_private_relay_or_fixed_origins() {
        let token = Some("abcdefghijklmnopqrstuvwxyz0123456789");
        let public = Some("https://pjevo.test");
        for bad in [
            "http://localhost:4792",
            "http://provider.test",
            "https://provider.test/",
            "https://token@example.com",
            "https://pjevo.test",
            "http://127.0.0.1:0",
        ] {
            assert!(check_endpoint(bad, public, token).is_err());
        }
        assert!(check_endpoint(RELAY, public, None).is_ok());
        assert!(check_endpoint(RELAY, None, None).is_err());
        assert!(check_endpoint("http://127.0.0.1:4792", public, token).is_ok());
        assert!(check_endpoint("https://provider.test", public, token).is_ok());
        assert!(check_endpoint("https://provider.test", public, Some("bad\n")).is_err());
        assert!(check_endpoint("https://provider.test", public, None).is_err());
    }
    #[test]
    fn recording_identity_length_and_media_type_are_required() {
        let mut msg =
            json!({"externalId":"abcdefghijk","meta":{"vcodec":"none"},"size":150*1024*1024});
        assert!(validate_audio(&msg, "abcdefghijk").is_ok());
        assert!(validate_audio(&msg, "zzzzzzzzzzz").is_err());
        for size in [0, 150 * 1024 * 1024 + 1] {
            msg["size"] = json!(size);
            assert!(validate_audio(&msg, "abcdefghijk").is_err());
        }
        msg["size"] = json!(1);
        msg["meta"] = json!({});
        assert!(validate_audio(&msg, "abcdefghijk").is_err());
        msg["meta"]["vcodec"] = json!("vp9");
        assert!(validate_audio(&msg, "abcdefghijk").is_err());
    }
}
