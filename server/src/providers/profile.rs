//! An operator can supply link domains and a field map for an older catalog.
//! Only the link hosts are public. Never take a fetch destination from a link.
use anyhow::{Context, Result, ensure};
use rusqlite::Connection;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use std::{borrow::Cow, env, fs, sync::OnceLock};

static PROFILE: OnceLock<Profile> = OnceLock::new();

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Profile {
    domain: String,
    short_domain: Option<String>,
    wire: Option<Wire>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Links {
    pub domain: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub short_domain: Option<String>,
}

// Optional translation at the protocol boundary, never global text replacement.
// In particular, titles, note text, lyrics and audio bytes must be opaque.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Wire {
    id_field: String,
    requested_field: String,
    source_field: String,
    limited_field: String,
    video_surface: String,
    music_surface: String,
    music_limit: String,
    music_label: String,
    video_label: String,
}

fn valid_host(host: &str) -> bool {
    host.len() <= 247
        && host.contains('.')
        && host.split('.').all(|label| {
            (1..=63).contains(&label.len())
                && !label.starts_with('-')
                && !label.ends_with('-')
                && label
                    .bytes()
                    .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
        })
        && host
            .rsplit('.')
            .next()
            .is_some_and(|s| s.len() >= 2 && s.bytes().all(|b| b.is_ascii_lowercase()))
}

fn parse(data: &[u8]) -> Result<Profile> {
    ensure!(data.len() <= 8192, "Provider profile too large");
    let profile: Profile = serde_json::from_slice(data).context("Invalid provider profile")?;
    let domain = &profile.domain;
    ensure!(
        valid_host(domain)
            && profile.short_domain.as_ref().is_none_or(|s| valid_host(s)
                && s != domain
                && s != &format!("music.{domain}")
                && s != &format!("www.{domain}")
                && s != &format!("m.{domain}")),
        "Invalid catalog domains"
    );
    if let Some(w) = &profile.wire {
        let fields = [
            &w.id_field,
            &w.requested_field,
            &w.source_field,
            &w.limited_field,
        ];
        for (i, key) in fields.iter().enumerate() {
            ensure!(
                super::valid_id(key) && !fields[..i].contains(key),
                "Invalid catalog field mapping"
            );
        }
        ensure!(
            [&w.video_surface, &w.music_surface, &w.music_limit]
                .iter()
                .all(|v| super::valid_id(v))
                && w.video_surface != w.music_surface
                && w.video_surface != w.music_limit
                && [&w.music_label, &w.video_label]
                    .iter()
                    .all(|v| !v.trim().is_empty()
                        && v.len() <= 80
                        && !v.chars().any(char::is_control)),
            "Invalid catalog name mapping"
        );
    }
    Ok(profile)
}

pub(crate) fn load_profile() -> Result<()> {
    let path = env::var_os("PJEVO_PROVIDER_PROFILE");
    let inline = env::var_os("PJEVO_PROVIDER_PROFILE_JSON");
    let data = match (path, inline) {
        (None, None) => return Ok(()),
        (Some(path), None) => fs::read(path).context("Cannot read provider profile")?,
        (None, Some(value)) => value
            .into_string()
            .map_err(|_| anyhow::anyhow!("Invalid provider profile"))?
            .into_bytes(),
        _ => anyhow::bail!("Configure only one provider profile"),
    };
    PROFILE
        .set(parse(&data)?)
        .map_err(|_| anyhow::anyhow!("Provider profile already set"))
}

pub(super) fn configured_links() -> Option<Links> {
    PROFILE.get().map(|p| Links {
        domain: p.domain.clone(),
        short_domain: p.short_domain.clone(),
    })
}

pub(crate) fn links() -> Links {
    configured_links().unwrap_or_else(|| Links {
        domain: "catalog.example".into(),
        short_domain: Some("short.example".into()),
    })
}

fn wire() -> Option<&'static Wire> {
    PROFILE.get()?.wire.as_ref()
}

fn rename(o: &mut Map<String, Value>, from: &str, to: &str) -> Result<()> {
    if from != to
        && let Some(value) = o.remove(from)
    {
        ensure!(!o.contains_key(to), "Conflicting catalog fields");
        o.insert(to.into(), value);
    }
    Ok(())
}

impl Wire {
    fn outbound(&self, value: &mut Value) -> Result<()> {
        let o = value
            .as_object_mut()
            .context("Expected a catalog request")?;
        for key in ["surface", "catalogSource"] {
            if let Some(v) = o.get_mut(key) {
                match v.as_str() {
                    Some("video") => *v = Value::String(self.video_surface.clone()),
                    Some("music") => *v = Value::String(self.music_surface.clone()),
                    _ => {}
                }
            }
        }
        rename(o, "externalId", &self.id_field)?;
        rename(o, "catalogSource", &self.source_field)?;
        if let Some(Value::Object(c)) = o.get_mut("cooldowns") {
            rename(c, "video", &self.video_surface)?;
            rename(c, "music", &self.music_limit)?;
        }
        Ok(())
    }

    fn limit(&self, info: &mut Value) {
        if let Some(v) = info.get_mut("provider") {
            if *v == self.video_surface {
                *v = Value::from("video");
            } else if *v == self.music_limit {
                *v = Value::from("music");
            }
        }
    }

    fn credit(&self, item: &mut Value) {
        for name in ["credit", "repairCredit", "repair_credit"] {
            if let Some(Value::String(s)) = item.get_mut(name) {
                *s = s.replace(&self.music_label, "Music catalog");
            }
        }
    }

    fn record(&self, row: &mut Value) -> Result<()> {
        let Some(o) = row.as_object_mut() else {
            return Ok(());
        };
        rename(o, &self.id_field, "externalId")?;
        rename(o, &self.requested_field, "requestedExternalId")?;
        rename(o, &self.source_field, "catalogSource")?;
        rename(o, &self.limited_field, "videoLimited")?;
        if o.get("catalogSource")
            .is_some_and(|v| *v == self.video_surface)
        {
            o.insert("catalogSource".into(), Value::from("video"));
        }
        for name in ["retry", "rateLimit"] {
            if let Some(limit) = o.get_mut(name) {
                self.limit(limit);
            }
        }
        if let Some(Value::Array(limits)) = o.get_mut("rateLimits") {
            for l in limits {
                self.limit(l);
            }
        }
        self.credit(row);
        Ok(())
    }

    fn response(&self, data: &mut Value) -> Result<()> {
        self.record(data)?;
        if let Some(rows) = if data.is_array() {
            data.as_array_mut()
        } else {
            data.get_mut("candidates").and_then(Value::as_array_mut)
        } {
            for r in rows {
                self.record(r)?;
            }
        }
        Ok(())
    }
}

pub(super) fn encode(data: &Value) -> Result<String> {
    if let Some(w) = wire() {
        let mut request = data.clone();
        w.outbound(&mut request)?;
        Ok(serde_json::to_string(&request)?)
    } else {
        Ok(serde_json::to_string(data)?)
    }
}

pub(super) fn decode(bytes: &mut Vec<u8>) -> Result<()> {
    if let Some(w) = wire() {
        let mut data: Value = serde_json::from_slice(bytes)?;
        w.response(&mut data)?;
        *bytes = serde_json::to_vec(&data)?;
    }
    Ok(())
}

pub(crate) fn normalize_record(item: &mut Value) -> Result<()> {
    if let Some(w) = wire() {
        w.record(item)?;
    }
    Ok(())
}

pub(crate) fn cache_credit(credit: &str) -> Cow<'_, str> {
    if let Some(w) = wire()
        && credit.contains("Music catalog")
    {
        return Cow::Owned(credit.replace("Music catalog", &w.music_label));
    }
    Cow::Borrowed(credit)
}

pub(crate) fn migrate_library(c: &Connection) -> Result<()> {
    migrate(c, wire())
}

// A pre-profile library used different JSON keys and a uniqueness index on
// those keys. Change them in one transaction, retaining the indexed video ID.
fn migrate(c: &Connection, legacy: Option<&Wire>) -> Result<()> {
    let tx = c.unchecked_transaction()?;
    if tx
        .prepare("SELECT 1 FROM sqlite_master WHERE type='index' AND name='requested_video'")?
        .exists([])?
    {
        let mut rows = tx.prepare("SELECT id,video,body FROM songs WHERE video IS NOT NULL")?;
        let mut cursor = rows.query([])?;
        while let Some(row) = cursor.next()? {
            let w = legacy.context(
                "This library requires its original catalog field mapping. Set PJEVO_PROVIDER_PROFILE before upgrading.",
            )?;
            let id: String = row.get(0)?;
            let video: String = row.get(1)?;
            let mut item: Value = serde_json::from_str(row.get_ref(2)?.as_str()?)?;
            w.record(&mut item)?;
            ensure!(
                item["externalId"] == video,
                "Catalog profile does not match the library"
            );
            for (name, label) in [
                (&w.video_label, "Video catalog"),
                (&w.music_label, "Music catalog"),
            ] {
                if item["title"] == format!("{name} · {video}") {
                    item["title"] = format!("{label} · {video}").into();
                }
            }
            tx.execute(
                "UPDATE songs SET body=?1 WHERE id=?2",
                (serde_json::to_string(&item)?, id),
            )?;
        }
        if let Some(w) = legacy {
            for (old, new) in [(&w.video_surface, "video"), (&w.music_limit, "music")] {
                if old != new {
                    tx.execute(
                        "UPDATE provider_limits SET provider=?1 WHERE provider=?2",
                        (new, old),
                    )?;
                }
            }
            let mut repairs = tx.prepare("SELECT id,body FROM repairs")?;
            let mut cursor = repairs.query([])?;
            while let Some(row) = cursor.next()? {
                let mut item: Value = serde_json::from_str(row.get_ref(1)?.as_str()?)?;
                if let Some(retry) = item.pointer_mut("/job/retry") {
                    w.limit(retry);
                }
                for name in ["base", "proposal"] {
                    if let Some(v) = item.get_mut(name) {
                        w.credit(v);
                    }
                }
                tx.execute(
                    "UPDATE repairs SET body=?1 WHERE id=?2",
                    (serde_json::to_string(&item)?, row.get_ref(0)?.as_str()?),
                )?;
            }
        }
        tx.execute_batch("DROP INDEX requested_video")?;
    }
    tx.execute_batch("CREATE UNIQUE INDEX IF NOT EXISTS requested_recording ON songs(json_extract(body,'$.requestedExternalId'))")?;
    tx.commit()?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn example() -> Wire {
        parse(
            br#"{
          "domain":"songs.example","shortDomain":"go.example",
          "wire":{"idField":"clipId","requestedField":"requestedClipId",
          "sourceField":"clipSource","limitedField":"clipLimited",
          "videoSurface":"clips","musicSurface":"tracks","musicLimit":"library",
          "musicLabel":"Example Music","videoLabel":"Example Videos"}
        }"#,
        )
        .unwrap()
        .wire
        .unwrap()
    }

    #[test]
    fn profile_cannot_supply_credentials_or_an_arbitrary_origin() {
        for value in [
            "catalog.example:4000",
            "user@catalog.example",
            "https://catalog.example",
            "foo/bar.example",
            "music..example",
            "127.0.0.1",
            "bad-.example",
            "links.e",
        ] {
            assert!(parse(json!({"domain":value}).to_string().as_bytes()).is_err());
        }
        assert!(parse(br#"{"domain":"example.test","token":"unexpected"}"#).is_err());
        assert!(parse(br#"{"domain":"example.test","shortDomain":"music.example.test"}"#).is_err());
        assert!(parse(br#"{"domain":"example.test"}"#).is_ok());
    }

    #[test]
    fn maps_only_protocol_fields_including_alternates_and_limits() -> Result<()> {
        let w = example();
        let mut request = json!({"externalId":"abcdefghijk","catalogSource":"video","surface":"music",
            "title":"music","cooldowns":{"video":10,"music":20,"lrclib":30}});
        w.outbound(&mut request)?;
        assert_eq!(
            request,
            json!({"clipId":"abcdefghijk","clipSource":"clips","surface":"tracks",
            "title":"music","cooldowns":{"clips":10,"library":20,"lrclib":30}})
        );
        let mut response = json!({"candidates":[{"clipId":"abcdefghijk","clipSource":"clips","title":"Example Music"}],
           "clipLimited":true,"rateLimit":{"provider":"library","retryAfter":13},
           "rateLimits":[{"provider":"clips"},{"provider":"lrclib"}],
           "lyrics":[{"text":"Example Music"}],"credit":"Example Music · Source"});
        w.response(&mut response)?;
        assert_eq!(
            response["candidates"][0],
            json!({"externalId":"abcdefghijk","catalogSource":"video","title":"Example Music"})
        );
        assert_eq!(response["videoLimited"], true);
        assert_eq!(
            response["rateLimit"],
            json!({"provider":"music","retryAfter":13})
        );
        assert_eq!(
            response["rateLimits"],
            json!([{"provider":"video"},{"provider":"lrclib"}])
        );
        assert_eq!(response["credit"], "Music catalog · Source");
        assert_eq!(response["lyrics"][0]["text"], "Example Music");
        assert!(
            w.response(&mut json!({"clipId":"abcdefghijk","externalId":"lmnopqrstuv"}))
                .is_err()
        );
        Ok(())
    }

    #[test]
    fn existing_library_upgrade_is_atomic_and_preserves_recording_identity() -> Result<()> {
        let c = Connection::open_in_memory()?;
        c.execute_batch(
            "CREATE TABLE songs(id TEXT PRIMARY KEY, video TEXT UNIQUE, body TEXT);
            CREATE UNIQUE INDEX requested_video ON songs(json_extract(body,'$.requestedClipId'));
            CREATE TABLE repairs(id TEXT PRIMARY KEY,body TEXT);
            CREATE TABLE provider_limits(provider TEXT PRIMARY KEY);
            INSERT INTO provider_limits VALUES('library');",
        )?;
        let first = json!({"clipId":"abcdefghijk","requestedClipId":"zyxwvutsrqp","clipSource":"clips",
            "title":"Example Videos · abcdefghijk","retry":{"provider":"library"},"lyrics":[{"text":"Example Videos"}]});
        c.execute(
            "INSERT INTO songs VALUES ('one','abcdefghijk',?)",
            [first.to_string()],
        )?;
        c.execute("INSERT INTO songs VALUES ('two','lmnopqrstuv','{}')", [])?;
        let read = || -> Result<Value> {
            let raw: String =
                c.query_row("SELECT body FROM songs WHERE id='one'", [], |r| r.get(0))?;
            Ok(serde_json::from_str(&raw)?)
        };
        assert!(migrate(&c, None).is_err());
        assert!(migrate(&c, Some(&example())).is_err());
        assert_eq!(read()?, first);
        c.execute("DELETE FROM songs WHERE id='two'", [])?;
        migrate(&c, Some(&example()))?;
        migrate(&c, None)?;
        assert_eq!(
            read()?,
            json!({"externalId":"abcdefghijk","requestedExternalId":"zyxwvutsrqp",
            "catalogSource":"video","title":"Video catalog · abcdefghijk","retry":{"provider":"music"},
            "lyrics":[{"text":"Example Videos"}]})
        );
        assert!(
            c.execute(
                "INSERT INTO songs VALUES ('two','lmnopqrstuv',?)",
                [json!({"requestedExternalId":"zyxwvutsrqp"}).to_string()]
            )
            .is_err()
        );
        assert!(
            c.prepare("SELECT 1 FROM provider_limits WHERE provider='music'")?
                .exists([])?
        );
        Ok(())
    }
}
