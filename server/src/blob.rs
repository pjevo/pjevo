//! The private storage helper restores a resident audio placeholder atomically.
//! Never forward client headers, credentials, URLs or filesystem paths to it.
use crate::library::valid_id;
use anyhow::{Context, Result, ensure};
use axum::{
    body::Body,
    http::{Request, header},
};
use hyper::client::conn::http1;
use hyper_util::rt::TokioIo;
use std::{
    env,
    net::{Ipv4Addr, SocketAddrV4},
    time::Duration,
};
use tokio::{net::TcpStream, time::timeout};

fn parse(raw: &str) -> Result<SocketAddrV4> {
    let port = raw
        .strip_suffix('/')
        .unwrap_or(raw)
        .strip_prefix("http://127.0.0.1:")
        .and_then(|s| {
            s.parse::<u16>()
                .ok()
                .filter(|n| *n != 0 && n.to_string() == s)
        })
        .context("PJEVO_BLOB_ORIGIN must be http://127.0.0.1:<port>")?;
    Ok(SocketAddrV4::new(Ipv4Addr::LOCALHOST, port))
}

pub fn endpoint() -> Result<Option<SocketAddrV4>> {
    env::var_os("PJEVO_BLOB_ORIGIN")
        .map(|s| parse(s.to_str().context("Invalid PJEVO_BLOB_ORIGIN")?))
        .transpose()
}

fn valid_file(file: &str) -> bool {
    file == "source" || file.strip_suffix(".flac").is_some_and(valid_id)
}

pub async fn hydrate(song: &str, file: &str) -> Result<()> {
    let Some(address) = endpoint()? else {
        return Ok(());
    };
    ensure!(valid_id(song) && valid_file(file), "Invalid audio object");
    let payload = serde_json::to_vec(&serde_json::json!({"song":song,"file":file}))?;
    let request = Request::post("/hydrate")
        .header(header::HOST, address.to_string())
        .header(header::CONTENT_TYPE, "application/json")
        .header(header::CONNECTION, "close")
        .body(Body::from(payload))?;
    timeout(Duration::from_secs(120), async {
        let socket = TcpStream::connect(address).await?;
        let (mut client, connection) = http1::handshake(TokioIo::new(socket)).await?;
        // Drive the single exchange in this task. Cancellation also closes the socket.
        let response = client.send_request(request);
        tokio::pin!(response);
        let response = tokio::select! {
            result = &mut response => result?,
            result = connection => {
                result?;
                response.await?
            }
        };
        ensure!(
            response.status().is_success(),
            "Audio restore failed ({})",
            response.status()
        );
        Ok(())
    })
    .await
    .context("Audio restore timed out")?
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn only_private_helper_and_audio_objects() {
        assert_eq!(parse("http://127.0.0.1:4791/").unwrap().port(), 4791);
        for bad in [
            "https://127.0.0.1:4791",
            "http://localhost:4791",
            "http://127.0.0.1:0",
            "http://127.0.0.1:4791@other",
            "http://127.0.0.1:4791/path",
            "http://127.0.0.1:4791?",
        ] {
            assert!(parse(bad).is_err());
        }
        for file in ["source", "lead.flac", "repair-ab_2.flac"] {
            assert!(valid_file(file))
        }
        for file in [
            "../source",
            "a/b.flac",
            ".flac",
            "cover.jpg",
            "lead.flac.bak",
        ] {
            assert!(!valid_file(file))
        }
    }
}
