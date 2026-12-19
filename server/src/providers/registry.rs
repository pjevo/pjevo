//! Operator-owned routing. A manifest can describe its protocol, never change
//! the endpoint, credentials, priority or recording identity namespace.
use super::*;
use serde::{Deserialize, Serialize};
use std::{
    collections::{BTreeMap, HashSet},
    fs,
    sync::{Arc, OnceLock, RwLock},
};
use tokio::task::JoinSet;

static REGISTRY: OnceLock<Registry> = OnceLock::new();
struct Registry {
    entries: Vec<Arc<Entry>>,
    private_vars: Vec<String>,
    active: RwLock<Vec<Arc<Plugin>>>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Config {
    providers: Vec<Entry>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Entry {
    id: String,
    #[serde(default)]
    namespace: String,
    #[serde(default)]
    legacy_ids: bool,
    #[serde(default = "yes")]
    enabled: bool,
    #[serde(default = "normal")]
    priority: u16,
    endpoint: String,
    token_env: Option<String>,
    token_file: Option<String>,
    #[serde(skip)]
    token: Option<String>,
}
fn yes() -> bool {
    true
}
fn normal() -> u16 {
    100
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Manifest {
    protocol_version: u32,
    id: String,
    name: String,
    transport: String,
    capabilities: Vec<String>,
    #[serde(default)]
    surfaces: Vec<String>,
    #[serde(default)]
    domains: Vec<String>,
    #[serde(default)]
    links: BTreeMap<String, String>,
    #[serde(default)]
    recordings: BTreeMap<String, RecordingMapping>,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct RecordingMapping {
    external_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    catalog_source: Option<String>,
}

pub(super) struct Plugin {
    entry: Arc<Entry>,
    manifest: Manifest,
}

fn slug(id: &str) -> bool {
    id.len() <= 48
        && id.as_bytes().first().is_some_and(u8::is_ascii_lowercase)
        && !id.ends_with('-')
        && id
            .bytes()
            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == b'-')
}

pub(crate) fn valid_external_id(id: &str) -> bool {
    match id.split_once('~') {
        Some((ns, raw)) => slug(ns) && valid_id(raw),
        None => valid_id(id),
    }
}

pub(crate) fn link_host(raw: &str) -> Option<String> {
    if raw.len() > 2048
        || !raw.get(..8)?.eq_ignore_ascii_case("https://")
        || raw.contains('\\')
        || raw.chars().any(|c| c.is_control() || c.is_whitespace())
    {
        return None;
    }
    let authority = raw[8..].split(['/', '?', '#']).next()?;
    let parsed = url::Url::parse(raw).ok()?;
    let host = parsed.host_str()?;
    (authority.eq_ignore_ascii_case(host) && profile::valid_host(host)).then(|| host.to_string())
}

impl Config {
    fn parse(data: &[u8]) -> Result<Registry> {
        ensure!(data.len() <= 65536, "Registry too large");
        let mut config: Config = serde_json::from_slice(data)
            .map_err(|_| anyhow::anyhow!("Invalid provider registry JSON or fields"))?;
        ensure!(config.providers.len() <= 16, "Too many providers");
        let mut ids = HashSet::new();
        let mut legacy = None;
        for entry in &mut config.providers {
            ensure!(
                slug(&entry.id) && ids.insert(entry.id.clone()),
                "Invalid or duplicate plugin ID"
            );
            if entry.namespace.is_empty() {
                entry.namespace.clone_from(&entry.id);
            }
            ensure!(
                slug(&entry.namespace) && entry.priority > 0,
                "Invalid namespace or priority"
            );
            if entry.legacy_ids {
                ensure!(
                    legacy.replace(entry.namespace.clone()).is_none(),
                    "Only one unprefixed catalog is allowed"
                );
            }
        }
        let private_vars = config
            .providers
            .iter()
            .filter_map(|e| e.token_env.clone())
            .collect();
        config.providers.retain(|e| e.enabled);
        config.providers.sort_by_key(|e| e.priority);
        let public = env::var("PJEVO_PUBLIC_ORIGIN").ok();
        let mut credentials = HashSet::new();
        for entry in &mut config.providers {
            entry.legacy_ids = legacy.as_ref() == Some(&entry.namespace);
            entry.token = match (&entry.token_env, &entry.token_file) {
                (Some(var), None)
                    if !var.is_empty()
                        && var.bytes().all(|c| c.is_ascii_alphanumeric() || c == b'_') =>
                {
                    Some(env::var(var).context("Missing plugin token variable")?)
                }
                (None, Some(file)) if Path::new(file).is_absolute() => Some(
                    fs::read_to_string(file)
                        .context("Cannot read plugin token file")?
                        .trim()
                        .to_owned(),
                ),
                (None, None) => None,
                _ => bail!("Configure one plugin tokenEnv or absolute tokenFile"),
            };
            let origin = if entry.endpoint == format!("{RELAY}/{}", entry.id) {
                RELAY
            } else {
                ensure!(entry.endpoint != RELAY, "Expected scoped provider relay");
                &entry.endpoint
            };
            check_endpoint(origin, public.as_deref(), entry.token.as_deref())?;
            if let Some(token) = entry.token.as_deref() {
                ensure!(
                    credentials.insert(token),
                    "Use a distinct token for each plugin"
                );
            }
        }
        let entries = config.providers.into_iter().map(Arc::new).collect();
        Ok(Registry {
            entries,
            private_vars,
            active: RwLock::default(),
        })
    }
}

impl Plugin {
    fn new(entry: Arc<Entry>, mut manifest: Manifest) -> Result<Self> {
        ensure!(
            manifest.protocol_version == 1
                && manifest.id == entry.id
                && manifest.transport == "private-post"
                && !manifest.name.trim().is_empty()
                && manifest.name.len() <= 100
                && !manifest.name.chars().any(char::is_control),
            "Incompatible manifest"
        );
        manifest.capabilities.retain(|cap| {
            matches!(
                cap.as_str(),
                "search"
                    | "resolve"
                    | "charts"
                    | "suggestions"
                    | "audio"
                    | "artwork"
                    | "alternates"
                    | "lyrics"
                    | "metadataLyrics"
            )
        });
        ensure!(
            !manifest.capabilities.is_empty()
                && manifest.capabilities.len() <= 16
                && manifest.surfaces.len() <= 2
                && manifest
                    .surfaces
                    .iter()
                    .all(|s| matches!(s.as_str(), "music" | "video"))
                && manifest.domains.len() <= 32
                && manifest.domains.iter().all(|s| profile::valid_host(s)),
            "Invalid capabilities or domains"
        );
        for (surface, template) in &manifest.links {
            ensure!(
                manifest.surfaces.contains(surface)
                    && template.matches("{id}").count() == 1
                    && link_host(&template.replace("{id}", "sample"))
                        .is_some_and(|host| manifest.domains.contains(&host))
                    && link_host(template).is_some(),
                "Unsafe public link template"
            );
        }
        ensure!(
            manifest.recordings.len() <= 256,
            "Too many recording references"
        );
        for (reference, recording) in &mut manifest.recordings {
            let surface = recording.catalog_source.as_deref().unwrap_or("music");
            ensure!(
                slug(reference)
                    && valid_id(&recording.external_id)
                    && matches!(surface, "music" | "video")
                    && (manifest.surfaces.is_empty()
                        || manifest.surfaces.iter().any(|s| s == surface)),
                "Invalid recording reference"
            );
            // In app responses music is the default, just as in search results.
            if surface == "music" {
                recording.catalog_source = None;
            }
            if !entry.legacy_ids {
                recording.external_id = format!("{}~{}", entry.namespace, recording.external_id);
            }
        }
        Ok(Self { entry, manifest })
    }

    fn public(&self) -> Value {
        let m = &self.manifest;
        let mut info = json!({"id":m.id,"name":m.name,"namespace":self.entry.namespace,
            "legacyIds":self.entry.legacy_ids,"capabilities":m.capabilities,"surfaces":m.surfaces,
            "domains":m.domains,"links":m.links});
        if !m.recordings.is_empty() {
            info["recordings"] = json!(m.recordings);
        }
        info
    }

    pub(super) fn endpoint(&self) -> &str {
        &self.entry.endpoint
    }
    pub(super) fn token(&self) -> Option<&str> {
        self.entry.token.as_deref()
    }
    pub(super) fn scope(&self, operation: &str) -> String {
        format!("plugin:{}:{operation}", self.entry.id)
    }
    fn has(&self, capability: &str) -> bool {
        self.manifest.capabilities.iter().any(|s| s == capability)
    }
    fn surface(&self, surface: &str) -> bool {
        self.manifest.surfaces.is_empty() || self.manifest.surfaces.iter().any(|s| s == surface)
    }
    pub(super) fn raw<'a>(&self, id: &'a str) -> Option<&'a str> {
        let raw = if self.entry.legacy_ids {
            id
        } else {
            let (ns, raw) = id.split_once('~')?;
            if self.entry.namespace != ns {
                return None;
            }
            raw
        };
        valid_id(raw).then_some(raw)
    }
    fn qualify(&self, row: &mut Value) -> bool {
        let Some(id) = row["externalId"].as_str().filter(|v| valid_id(v)) else {
            return false;
        };
        if !self.entry.legacy_ids {
            row["externalId"] = json!(format!("{}~{id}", self.entry.namespace));
        }
        true
    }
}

async fn discover(entry: Arc<Entry>) -> Result<Plugin> {
    let output = Command::new("curl")
        .env_clear()
        .env("PATH", env::var_os("PATH").unwrap_or_default())
        .args([
            "-q",
            "--silent",
            "--noproxy",
            "*",
            "--max-time",
            "4",
            "--max-filesize",
            "32768",
            "--write-out",
            "\n%{http_code}",
            "--url",
            &format!("{}/v1/manifest", entry.endpoint),
        ])
        .kill_on_drop(true)
        .output()
        .await?;
    ensure!(
        output.status.success() && output.stdout.len() <= 32772,
        "Manifest unavailable"
    );
    let body = output
        .stdout
        .strip_suffix(b"\n200")
        .context("Manifest HTTP status")?;
    Plugin::new(entry, serde_json::from_slice(body)?)
}

impl Registry {
    async fn refresh(&self) {
        let mut tasks = JoinSet::new();
        let mut active = plugins();
        for entry in &self.entries {
            if !active.iter().any(|p| p.entry.id == entry.id) {
                tasks.spawn(discover(entry.clone()));
            }
        }
        while let Some(result) = tasks.join_next().await {
            if let Ok(Ok(plugin)) = result {
                active.push(Arc::new(plugin));
            }
        }
        active.sort_by_key(|p| self.entries.iter().position(|e| e.id == p.entry.id));
        *self.active.write().unwrap() = active;
    }
}

fn read_config() -> Result<Option<Registry>> {
    let data = match (
        env::var_os("PJEVO_PROVIDERS"),
        env::var_os("PJEVO_PROVIDERS_JSON"),
    ) {
        (None, None) => return Ok(None),
        (Some(path), None) => fs::read(path).context("Cannot read provider registry")?,
        (None, Some(value)) => value
            .into_string()
            .map_err(|_| anyhow::anyhow!("Invalid registry"))?
            .into_bytes(),
        _ => bail!("Choose a provider registry file or inline JSON"),
    };
    ensure!(
        env::var_os("PJEVO_PROVIDER_API").is_none()
            && env::var_os("PJEVO_PROVIDER_ORIGIN").is_none(),
        "Provider registry conflicts with single-provider settings"
    );
    Ok(Some(Config::parse(&data)?))
}

pub(crate) fn check_registry() -> Result<()> {
    read_config().map(|_| ())
}

pub(crate) async fn initialize() -> Result<()> {
    let Some(config) = read_config()? else {
        return Ok(());
    };
    let registry = REGISTRY.get_or_init(|| config);
    if !worker::offline() && !registry.entries.is_empty() {
        registry.refresh().await;
        if plugins().len() < registry.entries.len() {
            eprintln!("Some provider manifests are unavailable or invalid. Discovery will retry.");
        }
        tokio::spawn(async move {
            while plugins().len() < registry.entries.len() {
                tokio::time::sleep(Duration::from_secs(60)).await;
                registry.refresh().await;
            }
        });
    }
    Ok(())
}

pub(super) fn available() -> bool {
    REGISTRY.get().is_some_and(|r| !r.entries.is_empty())
}

pub(super) fn configured() -> bool {
    REGISTRY.get().is_some()
}

pub(super) fn plugins() -> Vec<Arc<Plugin>> {
    REGISTRY
        .get()
        .map(|r| r.active.read().unwrap().clone())
        .unwrap_or_default()
}

pub(super) fn public() -> Value {
    Value::Array(plugins().iter().map(|p| p.public()).collect())
}

pub(crate) fn sanitize(cmd: &mut Command) {
    cmd.env_remove("PJEVO_PROVIDERS_JSON")
        .env_remove("PJEVO_PROVIDERS");
    if let Some(registry) = REGISTRY.get() {
        for key in &registry.private_vars {
            cmd.env_remove(key);
        }
    }
}

pub(crate) fn catalog_cache_key() -> String {
    use sha2::{Digest, Sha256};
    let mut hash = Sha256::new();
    for plugin in plugins() {
        let m = &plugin.manifest;
        hash.update(
            json!([
                m.id,
                plugin.entry.namespace,
                plugin.entry.legacy_ids,
                m.capabilities,
                m.surfaces
            ])
            .to_string(),
        );
    }
    format!("{:x}", hash.finalize())
}

pub(crate) fn metadata_lyrics() -> bool {
    !worker::offline()
        && plugins()
            .iter()
            .any(|p| p.has("lyrics") && p.has("metadataLyrics"))
}

pub(crate) fn can_acquire(id: &str, surface: &str) -> bool {
    if !configured() {
        return enabled() && valid_id(id);
    }
    plugins()
        .iter()
        .any(|p| p.has("audio") && p.surface(surface) && p.raw(id).is_some())
}

pub(crate) fn can_resolve(link: &str) -> bool {
    link_host(link).is_some_and(|host| {
        plugins()
            .iter()
            .any(|p| p.has("resolve") && p.manifest.domains.contains(&host))
    })
}

// A temporary discovery failure during a restart must not turn a paid
// acquisition into a permanent failure before the next manifest check.
pub(super) fn missing_manifest(id: &str) -> Option<String> {
    let registry = REGISTRY.get()?;
    let available = plugins();
    let namespace = id.split_once('~').map(|(ns, _)| ns);
    let entry = registry.entries.iter().find(|e| {
        let owns = if e.legacy_ids {
            namespace.is_none()
        } else {
            namespace == Some(e.namespace.as_str())
        };
        owns && !available.iter().any(|p| p.entry.id == e.id)
    })?;
    Some(format!("plugin:{}:manifest", entry.id))
}

pub(super) fn candidates(action: &str, body: &Value) -> Vec<Arc<Plugin>> {
    let host = body["url"].as_str().and_then(link_host);
    let id = body["externalId"].as_str();
    let capability = if action == "search" && body["q"] == "__pjevo_global_top__" {
        "charts"
    } else {
        action
    };
    let mut list: Vec<_> = plugins()
        .into_iter()
        .filter(|p| {
            if !p.has(capability) || body["surface"].as_str().is_some_and(|s| !p.surface(s)) {
                return false;
            }
            match action {
                "resolve" => host
                    .as_ref()
                    .is_some_and(|h| p.manifest.domains.contains(h)),
                "search" => true,
                "lyrics" if p.has("metadataLyrics") => true,
                "suggestions" if id.is_none() => true,
                _ => id.is_some_and(|id| p.raw(id).is_some()),
            }
        })
        .collect();
    // A matched recording takes precedence over metadata-only lyric lookups.
    if action == "lyrics"
        && let Some(id) = id
    {
        list.sort_by_key(|p| p.raw(id).is_none());
    }
    list
}

impl Plugin {
    fn body(&self, mut body: Value) -> Value {
        if let Some(id) = body["externalId"].as_str() {
            if let Some(raw) = self.raw(id) {
                body["externalId"] = json!(raw);
            } else {
                // Only an explicitly supported metadata lookup can cross namespaces.
                body.as_object_mut().unwrap().remove("externalId");
            }
        }
        if let Some(all) = body["cooldowns"].as_object() {
            let prefix = self.scope("limit:");
            let mut selected = json!({});
            for (key, value) in all {
                if let Some(scope) = key.strip_prefix(&prefix) {
                    selected[scope] = value.clone();
                }
            }
            body["cooldowns"] = selected;
        }
        body["protocolVersion"] = json!(1);
        body
    }

    fn signals(&self, app: &App, data: &mut Value, usable: bool) -> Result<()> {
        let Some(obj) = data.as_object_mut() else {
            return Ok(());
        };
        let mut limits = match obj.remove("rateLimits") {
            Some(Value::Array(list)) => list,
            _ => Vec::new(),
        };
        if let Some(first) = obj.remove("rateLimit")
            && limits.is_empty()
        {
            limits.push(first);
        }
        if obj.remove("videoLimited") == Some(Value::Bool(true)) {
            limits.push(json!({"provider":"video"}));
        }
        let c = app.conn.lock().unwrap();
        let mut waits = vec![];
        for limit in limits.iter().take(8) {
            let Some(name) = limit["provider"].as_str().filter(|s| slug(s)) else {
                continue;
            };
            let scope = self.scope(&format!("limit:{name}"));
            let wait = if limit["known"] == true {
                retry::saved(&c, &scope)?.context("Unknown plugin limit")?
            } else {
                retry::record(&c, &scope, limit["retryAfter"].as_u64())?
            };
            waits.push(wait);
        }
        if !usable && let Some(wait) = waits.into_iter().min_by_key(|w| w.retry_at) {
            return Err(wait.into());
        }
        Ok(())
    }

    async fn call(&self, app: &App, action: &str, body: &Value, seconds: u64) -> Result<Vec<u8>> {
        let bytes =
            super::request_one(app, Some(self), action, &self.body(body.clone()), seconds).await?;
        if action == "artwork" {
            ensure!(super::valid_image(&bytes), "Invalid artwork");
            return Ok(bytes);
        }
        let mut data: Value = serde_json::from_slice(&bytes)?;
        if action == "lyrics" {
            // Tag new provider credits for the alignment and repair pipeline.
            // The plugin only needs to supply a display label.
            if let Some(Value::String(credit)) = data.get_mut("credit") {
                ensure!(
                    !credit.trim().is_empty()
                        && !credit.chars().any(char::is_control)
                        && credit.len() <= 300,
                    "Invalid lyric credit"
                );
                if let Some(src) = credit.strip_prefix("Plain lyrics · ") {
                    if src != "Music catalog" && !src.starts_with("Music catalog · ") {
                        *credit = format!("Plain lyrics · Music catalog · {src}");
                    }
                } else if !credit.starts_with("Music catalog · ") {
                    *credit = format!("Music catalog · {credit}");
                }
            }
            let usable = matches!(
                worker::parse_match(
                    &serde_json::to_vec(&data)?,
                    body["duration"].as_f64().unwrap_or_default()
                ),
                Some(worker::CatalogMatch::Timed(..))
            );
            self.signals(app, &mut data, usable)?;
        } else {
            let rows = if action == "alternates" {
                data.get_mut("candidates").context("Missing candidates")?
            } else {
                &mut data
            };
            let rows = rows.as_array_mut().context("Expected recording rows")?;
            // Filtering malformed rows must never turn an ambiguous link into a match.
            if action == "resolve" && rows.len() != 1 {
                rows.clear();
            }
            rows.truncate(150);
            rows.retain_mut(|row| {
                let surface = match &row["catalogSource"] {
                    Value::Null => body["surface"].as_str().unwrap_or("music"),
                    Value::String(s) if matches!(s.as_str(), "music" | "video") => s.as_str(),
                    _ => return false,
                };
                self.surface(surface)
                    && row["title"]
                        .as_str()
                        .is_some_and(|s| !s.trim().is_empty() && s.len() <= 1024)
                    && row["artist"].as_str().is_some_and(|s| s.len() <= 1024)
                    && self.qualify(row)
            });
            if action == "alternates" {
                let found = !rows.is_empty();
                self.signals(app, &mut data, found)?;
            }
        }
        Ok(serde_json::to_vec(&data)?)
    }
}

pub(super) fn prefer_error(last: &mut Option<anyhow::Error>, error: anyhow::Error) {
    // Defer a job until the earliest viable retry. A transient failure must
    // never turn a different service's refusal into an alternate recording.
    let replace = match (
        last.as_ref().and_then(|e| e.downcast_ref::<retry::Retry>()),
        error.downcast_ref::<retry::Retry>(),
    ) {
        (Some(a), Some(b)) => b.retry_at < a.retry_at,
        (Some(_), _) => false,
        _ => last.is_none() || !error.is::<Unavailable>(),
    };
    if replace {
        *last = Some(error);
    }
}

async fn combined(
    app: &App,
    action: &str,
    body: &Value,
    seconds: u64,
    providers: Vec<Arc<Plugin>>,
) -> Result<Vec<u8>> {
    let mut tasks = JoinSet::new();
    for (rank, plugin) in providers.into_iter().enumerate() {
        let (app, body, action) = (app.clone(), body.clone(), action.to_string());
        tasks.spawn(async move { (rank, plugin.call(&app, &action, &body, seconds).await) });
    }
    let mut batches = vec![];
    let mut error = None;
    while let Some(task) = tasks.join_next().await {
        match task? {
            (rank, Ok(bytes)) => {
                batches.push((rank, serde_json::from_slice::<Vec<Value>>(&bytes)?))
            }
            (_, Err(e)) => prefer_error(&mut error, e),
        }
    }
    if batches.is_empty()
        && let Some(e) = error
    {
        return Err(e);
    }
    batches.sort_by_key(|(rank, _)| *rank);
    let mut seen = HashSet::new();
    let rows: Vec<_> = batches
        .into_iter()
        .flat_map(|(_, rows)| rows)
        .filter(|row| seen.insert(row["externalId"].clone()))
        .take(100)
        .collect();
    Ok(serde_json::to_vec(&rows)?)
}

pub(super) async fn request(
    app: &App,
    action: &str,
    body: &Value,
    seconds: u64,
) -> Result<Vec<u8>> {
    let list = candidates(action, body);
    if list.is_empty()
        && matches!(action, "lyrics" | "alternates" | "artwork")
        && let Some(scope) = body["externalId"].as_str().and_then(missing_manifest)
    {
        return Err(retry::record(&app.conn.lock().unwrap(), &scope, Some(65))?.into());
    }
    if matches!(action, "search" | "suggestions") {
        return combined(app, action, body, seconds, list).await;
    }
    let mut error = None;
    let mut fallback = None;
    for plugin in list {
        let bytes = match plugin.call(app, action, body, seconds).await {
            Err(e) => {
                prefer_error(&mut error, e);
                continue;
            }
            Ok(bytes) => bytes,
        };
        let usable = match action {
            "lyrics" => {
                match worker::parse_match(&bytes, body["duration"].as_f64().unwrap_or_default()) {
                    Some(worker::CatalogMatch::Timed(..)) => true,
                    Some(worker::CatalogMatch::Plain(_)) => {
                        fallback.get_or_insert(bytes);
                        continue;
                    }
                    None => false,
                }
            }
            "resolve" => serde_json::from_slice::<Vec<Value>>(&bytes)?.len() == 1,
            "alternates" => serde_json::from_slice::<Value>(&bytes)?["candidates"]
                .as_array()
                .is_some_and(|c| !c.is_empty()),
            _ => true,
        };
        if usable {
            return Ok(bytes);
        }
    }
    if let Some(plain) = fallback
        && !error.as_ref().is_some_and(|e| e.is::<retry::Retry>())
    {
        return Ok(plain);
    }
    if let Some(e) = error {
        return Err(e);
    }
    match action {
        "lyrics" => Ok(br#"{"lyrics":[]}"#.to_vec()),
        "alternates" => Ok(br#"{"candidates":[]}"#.to_vec()),
        "resolve" => Ok(b"[]".to_vec()),
        _ => bail!("No matching plugin"),
    }
}
