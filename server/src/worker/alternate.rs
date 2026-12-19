//! Only a recording-specific refusal warrants looking for a new source.
//! A service outage, bot challenge or failed transfer must not fan out.
use super::*;

pub(super) fn unavailable(error: &anyhow::Error) -> bool {
    error.is::<crate::providers::Unavailable>()
}

async fn candidates(app: &App, original: &Song) -> Result<Vec<Song>> {
    let _slot = app.search.acquire().await?;
    let input = serde_json::json!({
        "externalId": original.external_id, "catalogSource": original.catalog_source,
        "title": original.title, "artist": original.artist, "duration": original.duration,
        "cooldowns": retry::cooldowns(app)?,
    });
    let bytes = crate::providers::request(app, "alternates", &input, 18).await?;
    let result: Value = serde_json::from_slice(&bytes)?;
    let rows = result["candidates"]
        .as_array()
        .map(Vec::as_slice)
        .unwrap_or_default();
    if result["videoLimited"] == true {
        return Err(retry::record(&app.conn.lock().unwrap(), "video", None)?.into());
    }
    retry::check_response(app, &result, !rows.is_empty())?;
    let mut matches = Vec::new();
    for row in rows {
        let Some(video) = row["externalId"]
            .as_str()
            .filter(|v| crate::providers::valid_external_id(v))
        else {
            continue;
        };
        let Some(duration) = row["duration"].as_f64().filter(|&n| n > 0. && n <= 1200.) else {
            continue;
        };
        if video == original.external_id.as_deref().unwrap_or_default()
            || matches
                .iter()
                .any(|s: &Song| s.external_id.as_deref() == Some(video))
            || find_video(&app.conn.lock().unwrap(), video)?.is_some()
        {
            continue;
        }
        let mut song = original.clone();
        song.requested_external_id = song.external_id.replace(video.to_owned());
        song.catalog_source = (row["catalogSource"] == "video").then(|| "video".into());
        song.cover = Some(crate::providers::cover(video));
        song.duration = duration;
        song.artist =
            crate::clean(row["artist"].as_str().map(str::to_owned)).unwrap_or(song.artist);
        song.artists = crate::providers::clean_artists(&row["artists"]);
        song.album = crate::clean(row["album"].as_str().map(str::to_owned)).unwrap_or_default();
        song.title = crate::clean(row["title"].as_str().map(str::to_owned)).unwrap_or(song.title);
        matches.push(song);
        if matches.len() == 2 {
            break;
        }
    }
    Ok(matches)
}

pub(super) async fn try_other(app: &App, song: &Song, folder: &Path) -> Result<bool> {
    if !crate::providers::enabled()
        || song.requested_external_id.is_some()
        || song.catalog_placeholder().as_ref() == Some(&song.title)
    {
        return Ok(false);
    }
    for candidate in candidates(app, song).await? {
        // Another transfer may have reported a limit during the lookup.
        if let Some(wait) = retry::Limits::load(&app.conn.lock().unwrap())?.get("video") {
            return Err(wait.clone().into());
        }
        app.timing
            .lock()
            .unwrap()
            .download_progress
            .remove(&song.id);
        match download_one(app, &candidate, folder).await {
            Ok(()) => return Ok(true),
            Err(error)
                if unavailable(&error)
                    || error.to_string().starts_with("No suitable recording") =>
            {
                continue;
            }
            Err(error) => return Err(error),
        }
    }
    Ok(false)
}
