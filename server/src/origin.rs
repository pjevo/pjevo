use crate::{ApiError, providers};
use anyhow::{Context, Result, ensure};
use axum::{
    extract::{Request, State},
    http::{HeaderMap, StatusCode, header},
    middleware::Next,
    response::{IntoResponse, Response},
};
use std::{
    env,
    net::{IpAddr, SocketAddr},
};
use url::Url;

#[derive(Clone)]
pub struct Policy {
    port: u16,
    public: Option<String>,
    csp: Option<header::HeaderValue>,
}

pub(crate) fn https_origin(value: &str) -> bool {
    value
        .bytes()
        .all(|b| b.is_ascii_alphanumeric() || b".-:/[]".contains(&b))
        && Url::parse(value).is_ok_and(|url| {
            url.scheme() == "https"
                && url.port() != Some(0)
                && url.origin().ascii_serialization() == value
        })
}

fn configured(name: &str) -> Result<Option<String>> {
    let Some(value) = env::var_os(name) else {
        return Ok(None);
    };
    let value = value
        .into_string()
        .ok()
        .with_context(|| format!("Invalid {name}"))?;
    ensure!(
        https_origin(&value),
        "{name} must be a canonical HTTPS origin without a trailing slash"
    );
    Ok(Some(value))
}

impl Policy {
    pub fn new(port: u16) -> Result<Self> {
        let public = configured("PJEVO_PUBLIC_ORIGIN")?;
        let remote = configured("PJEVO_PROVIDER_ORIGIN")?;
        ensure!(
            public.is_none() || public != remote,
            "Use a separate catalog provider origin"
        );
        let csp = {
            let extra = providers::remote_origin()
                .map(|origin| format!(" {origin}"))
                .unwrap_or_default();
            Some(format!("default-src 'self'; style-src 'self' 'unsafe-inline'; font-src 'self' data:; img-src 'self' data:{extra}; connect-src 'self'{extra}; media-src 'self' blob:; object-src 'none'; frame-ancestors 'none'").parse()?)
        };
        Ok(Self { port, public, csp })
    }

    fn local(&self, value: &str) -> bool {
        [self.port, 5173]
            .iter()
            .any(|p| value == format!("127.0.0.1:{p}") || value == format!("localhost:{p}"))
    }

    fn accepts(&self, h: &HeaderMap, safe: bool) -> bool {
        for name in ["host", "origin", "x-forwarded-proto", "sec-fetch-site"] {
            if h.get_all(name).iter().count() > 1 {
                return false;
            }
        }
        let Some(host) = h.get(header::HOST).and_then(|v| v.to_str().ok()) else {
            return false;
        };
        let origin = h.get(header::ORIGIN);
        if let Some(public) = &self.public {
            return public.strip_prefix("https://") == Some(host)
                && h.get("x-forwarded-proto").is_some_and(|s| s == "https")
                && origin.map_or(safe, |s| s == public.as_str());
        }
        self.local(host)
            && origin.is_none_or(|v| {
                v.to_str()
                    .ok()
                    .and_then(|s| s.strip_prefix("http://"))
                    .is_some_and(|s| self.local(s))
            })
    }
}

// Only the hosted edge replaces this header with the verified client address.
// Local clients cannot influence throttling with forwarding headers.
pub fn client_ip(req: &Request) -> String {
    let peer = req
        .extensions()
        .get::<axum::extract::ConnectInfo<SocketAddr>>()
        .map(|p| p.ip());
    if providers::hosted()
        && peer.is_some_and(|ip| ip.is_loopback())
        && let Some(ip) = req
            .headers()
            .get("x-pjevo-client-ip")
            .and_then(|v| v.to_str().ok())
            .and_then(|v| v.parse::<IpAddr>().ok())
    {
        return ip.to_canonical().to_string();
    }
    peer.map(|ip| ip.to_string()).unwrap_or_default()
}

pub async fn guard(State(policy): State<Policy>, req: Request, next: Next) -> Response {
    let path = req.uri().path();
    if path == "/processor" || path.starts_with("/processor/") {
        return ApiError::not_found().into_response();
    }
    // In account mode, opening a 127.0.0.1 bookmark navigates to localhost
    // for passkeys. Browsers treat this top-level navigation as cross-site.
    // Keep API calls, media and subresources subject to the existing guard.
    let local_account_page = policy.public.is_none()
        && crate::accounts::enabled()
        && req
            .headers()
            .get(header::HOST)
            .is_some_and(|host| host.as_bytes().starts_with(b"localhost:"));
    let document = (policy.public.is_some() || local_account_page)
        && req.method() == axum::http::Method::GET
        && req
            .headers()
            .get("sec-fetch-mode")
            .is_some_and(|s| s == "navigate")
        && req
            .headers()
            .get("sec-fetch-dest")
            .is_some_and(|s| s == "document")
        && !path.starts_with("/api/")
        && !path.starts_with("/media/");
    if !policy.accepts(req.headers(), req.method().is_safe())
        || (!document
            && req
                .headers()
                .get("sec-fetch-site")
                .is_some_and(|s| s == "cross-site"))
    {
        return ApiError(
            StatusCode::FORBIDDEN,
            "Use the configured Pjevo address".into(),
        )
        .into_response();
    }
    let private =
        path.starts_with("/api/") || (policy.public.is_some() && path.starts_with("/media/"));
    let mut res = next.run(req).await;
    let headers = res.headers_mut();
    headers.insert(header::X_CONTENT_TYPE_OPTIONS, "nosniff".parse().unwrap());
    headers.insert(header::X_FRAME_OPTIONS, "DENY".parse().unwrap());
    headers.insert(header::REFERRER_POLICY, "no-referrer".parse().unwrap());
    if let Some(csp) = policy.csp {
        headers.insert(header::CONTENT_SECURITY_POLICY, csp);
    }
    if private {
        headers
            .entry(header::CACHE_CONTROL)
            .or_insert(header::HeaderValue::from_static("no-store"));
    }
    res
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn exact_https_origins_only() {
        assert!(https_origin("https://pjevo.com:8443"));
        for bad in [
            "",
            "null",
            "http://app.test",
            "https://app.test/",
            "https://app.test:0/path",
            "https://user@app.test",
            "https://app.test?",
            "https://app.test#x",
            "https://app.test; connect-src *",
        ] {
            assert!(!https_origin(bad));
        }
    }
    #[test]
    fn hosted_requires_proxy_and_same_origin_writes() {
        let mut h = HeaderMap::new();
        let mut p = Policy {
            port: 4787,
            public: None,
            csp: None,
        };
        h.insert("host", "localhost:4787".parse().unwrap());
        assert!(p.accepts(&h, false));
        p.public = Some("https://pjevo.test:8443".into());
        assert!(!p.accepts(&h, true));
        h.insert("host", "pjevo.test:8443".parse().unwrap());
        assert!(!p.accepts(&h, true));
        h.insert("x-forwarded-proto", "https".parse().unwrap());
        assert!(p.accepts(&h, true));
        assert!(!p.accepts(&h, false));
        h.insert("origin", "https://pjevo.test:8443".parse().unwrap());
        assert!(p.accepts(&h, false));
        h.append("origin", "https://pjevo.test:8443".parse().unwrap());
        assert!(!p.accepts(&h, true));
    }
}
