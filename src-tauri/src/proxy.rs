#![cfg_attr(test, allow(dead_code))]

use axum::body::Body;
use axum::extract::{Path, Query, State};
use axum::http::{header, HeaderMap, HeaderName, HeaderValue, Method, StatusCode};
use axum::response::Response;
use percent_encoding::{percent_decode_str, utf8_percent_encode, NON_ALPHANUMERIC};
use reqwest::Url;
use serde::Deserialize;
use std::time::Duration;

use crate::server::{text_response, AppState};

const MAX_LISTING_BYTES: usize = 2 * 1024 * 1024;
const FORWARDED_HEADERS: [&str; 6] = [
    "content-type",
    "content-length",
    "content-range",
    "accept-ranges",
    "last-modified",
    "etag",
];

#[derive(Deserialize)]
pub struct UrlQuery {
    url: Option<String>,
    download: Option<String>,
}

/// Accepts only requests sent to localhost / 127.0.0.1 / ::1.
pub fn is_local_request_host(host_header: Option<&str>) -> bool {
    let Some(raw) = host_header else {
        return false;
    };
    let host = raw.trim().to_lowercase();
    let (name, port) = if let Some(bracketed) = host.strip_prefix('[') {
        let Some(end) = bracketed.find(']') else {
            return false;
        };
        let name = &bracketed[..end];
        if name != "::1" {
            return false;
        }
        let remainder = &bracketed[end + 1..];
        let port = if remainder.is_empty() {
            None
        } else {
            let Some(port) = remainder.strip_prefix(':') else {
                return false;
            };
            Some(port)
        };
        (name, port)
    } else if let Some((name, port)) = host.rsplit_once(':') {
        if name.contains(':') {
            return false;
        }
        (name, Some(port))
    } else {
        (host.as_str(), None)
    };
    if !matches!(name, "localhost" | "127.0.0.1" | "::1") {
        return false;
    }
    port.is_none_or(|value| {
        value.len() <= 5
            && !value.is_empty()
            && value.bytes().all(|byte| byte.is_ascii_digit())
            && value.parse::<u16>().is_ok_and(|port| port >= 1)
    })
}

/// Follows redirects only when they stay on the DhakaFLIX BDIX subnet.
pub fn dhaka_redirect_policy() -> reqwest::redirect::Policy {
    reqwest::redirect::Policy::custom(|attempt| {
        if attempt.previous().len() >= 5 {
            attempt.error("too many redirects")
        } else if parse_dhaka_url(Some(attempt.url().as_str())).is_some() {
            attempt.follow()
        } else {
            attempt.error("redirect left the DhakaFLIX subnet")
        }
    })
}

/// Accepts only plain http URLs on the DhakaFLIX BDIX subnet (172.16.50.1-254).
pub fn parse_dhaka_url(input: Option<&str>) -> Option<Url> {
    let raw = input?.trim();
    let url = Url::parse(raw).ok()?;
    if url.scheme() != "http" {
        return None;
    }
    if !url.username().is_empty() || url.password().is_some() {
        return None;
    }
    let host = url.host_str()?;
    let octets: Vec<&str> = host.split('.').collect();
    if octets.len() != 4 || octets[..3] != ["172", "16", "50"] {
        return None;
    }
    if octets
        .iter()
        .any(|part| part.is_empty() || !part.chars().all(|c| c.is_ascii_digit()))
    {
        return None;
    }
    let last: u8 = octets[3].parse().ok()?;
    if !(1..=254).contains(&last) {
        return None;
    }
    Some(url)
}

/// A full 200 response to a Range request must not advertise random access.
pub fn should_forward_accept_ranges(request_range: Option<&str>, status: StatusCode) -> bool {
    request_range.is_none()
        || status == StatusCode::PARTIAL_CONTENT
        || status == StatusCode::RANGE_NOT_SATISFIABLE
}

/// Returns a video Content-Type from a file name when DhakaFLIX sends none.
pub fn guess_video_content_type(file_name: &str) -> Option<&'static str> {
    let trimmed = file_name.trim();
    let ext = trimmed.rsplit_once('.')?.1.to_lowercase();
    match ext.as_str() {
        "mkv" => Some("video/x-matroska"),
        "mp4" => Some("video/mp4"),
        "m4v" => Some("video/x-m4v"),
        "webm" => Some("video/webm"),
        "avi" => Some("video/x-msvideo"),
        "mov" => Some("video/quicktime"),
        "wmv" => Some("video/x-ms-wmv"),
        "ts" => Some("video/mp2t"),
        _ => None,
    }
}

fn file_name_from_path(pathname: &str) -> String {
    let last = pathname.rsplit('/').next().unwrap_or("");
    match percent_decode_str(last).decode_utf8() {
        Ok(name) if !name.is_empty() => name.to_string(),
        _ if !last.is_empty() => last.to_string(),
        _ => "video".to_string(),
    }
}

pub async fn local_list(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(query): Query<UrlQuery>,
) -> Response {
    if !is_local_request_host(headers.get(header::HOST).and_then(|v| v.to_str().ok())) {
        return text_response(StatusCode::FORBIDDEN, "Local access only", None);
    }
    let Some(target) = parse_dhaka_url(query.url.as_deref()) else {
        return text_response(StatusCode::BAD_REQUEST, "Invalid DhakaFLIX URL", None);
    };

    let res = state
        .proxy_client
        .get(target)
        .timeout(Duration::from_secs(15))
        .header(header::ACCEPT, "text/html,application/xhtml+xml,*/*")
        .send()
        .await;

    let Ok(mut upstream) = res else {
        return text_response(
            StatusCode::BAD_GATEWAY,
            "DhakaFLIX folder not reachable",
            None,
        );
    };
    let status = upstream.status();
    if !status.is_success() {
        return text_response(
            StatusCode::from_u16(status.as_u16()).unwrap_or(StatusCode::BAD_GATEWAY),
            "DhakaFLIX folder request failed",
            None,
        );
    }
    if upstream
        .content_length()
        .is_some_and(|length| length > MAX_LISTING_BYTES as u64)
    {
        return text_response(
            StatusCode::PAYLOAD_TOO_LARGE,
            "DhakaFLIX folder listing is too large",
            None,
        );
    }
    let mut bytes = Vec::new();
    loop {
        match upstream.chunk().await {
            Ok(Some(chunk)) => {
                if bytes.len().saturating_add(chunk.len()) > MAX_LISTING_BYTES {
                    return text_response(
                        StatusCode::PAYLOAD_TOO_LARGE,
                        "DhakaFLIX folder listing is too large",
                        None,
                    );
                }
                bytes.extend_from_slice(&chunk);
            }
            Ok(None) => break,
            Err(_) => {
                return text_response(
                    StatusCode::BAD_GATEWAY,
                    "Could not read DhakaFLIX folder listing",
                    None,
                );
            }
        }
    }
    let text = String::from_utf8_lossy(&bytes).into_owned();
    let mut response = Response::new(Body::from(text));
    *response.status_mut() = StatusCode::OK;
    response.headers_mut().insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static("text/html; charset=utf-8"),
    );
    response
        .headers_mut()
        .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    response
}

fn has_unsupported_content_encoding(headers: &HeaderMap) -> bool {
    headers.get(header::CONTENT_ENCODING).is_some_and(|value| {
        !value
            .to_str()
            .is_ok_and(|encoding| encoding.trim().eq_ignore_ascii_case("identity"))
    })
}

pub async fn local_stream(
    State(state): State<AppState>,
    method: Method,
    headers: HeaderMap,
    Path(_path): Path<String>,
    Query(query): Query<UrlQuery>,
) -> Response {
    if !is_local_request_host(headers.get(header::HOST).and_then(|v| v.to_str().ok())) {
        return text_response(StatusCode::FORBIDDEN, "Local access only", None);
    }
    let Some(target) = parse_dhaka_url(query.url.as_deref()) else {
        return text_response(StatusCode::BAD_REQUEST, "Invalid DhakaFLIX URL", None);
    };

    // Derive MIME and download names from the validated target rather than a
    // caller-controlled local path segment.
    let file_name = file_name_from_path(target.path());
    let is_head = method == Method::HEAD;
    let upstream_method = if is_head { Method::HEAD } else { Method::GET };
    let mut request = state.proxy_client.request(upstream_method, target);
    if let Some(range) = headers.get(header::RANGE).and_then(|v| v.to_str().ok()) {
        request = request.header(header::RANGE, range);
    }
    if let Some(if_range) = headers.get(header::IF_RANGE).and_then(|v| v.to_str().ok()) {
        request = request.header(header::IF_RANGE, if_range);
    }
    request = request
        .header(header::ACCEPT, "*/*")
        .header(header::ACCEPT_ENCODING, "identity");

    let upstream = match tokio::time::timeout(Duration::from_secs(30), request.send()).await {
        Ok(Ok(response)) => response,
        Ok(Err(_)) => {
            return text_response(
                StatusCode::BAD_GATEWAY,
                "DhakaFLIX stream not reachable",
                None,
            )
        }
        Err(_) => {
            return text_response(
                StatusCode::GATEWAY_TIMEOUT,
                "DhakaFLIX stream response timed out",
                None,
            )
        }
    };

    // This reqwest build does not decode content codings. Never forward an
    // encoded body while omitting Content-Encoding and trusting its old length.
    if has_unsupported_content_encoding(upstream.headers()) {
        return text_response(
            StatusCode::BAD_GATEWAY,
            "DhakaFLIX stream returned an unsupported content encoding",
            None,
        );
    }

    let status =
        StatusCode::from_u16(upstream.status().as_u16()).unwrap_or(StatusCode::BAD_GATEWAY);
    let mut response_headers = HeaderMap::new();
    for name in FORWARDED_HEADERS {
        if let Some(value) = upstream.headers().get(name) {
            if let Ok(header_name) = HeaderName::from_bytes(name.as_bytes()) {
                response_headers.insert(header_name, value.clone());
            }
        }
    }

    if !response_headers.contains_key(header::CONTENT_TYPE) {
        if let Some(guessed) = guess_video_content_type(&file_name) {
            if let Ok(value) = HeaderValue::from_str(guessed) {
                response_headers.insert(header::CONTENT_TYPE, value);
            }
        }
    }
    // Do not claim random access when this Range request received a full 200.
    // Movi can then use its forward-only linear playback path.
    if !should_forward_accept_ranges(
        headers
            .get(header::RANGE)
            .and_then(|value| value.to_str().ok()),
        status,
    ) {
        response_headers.remove(header::ACCEPT_RANGES);
    }
    if status != StatusCode::PARTIAL_CONTENT && status != StatusCode::RANGE_NOT_SATISFIABLE {
        response_headers.remove(header::CONTENT_RANGE);
    }
    response_headers.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    response_headers.insert(
        HeaderName::from_static("x-content-type-options"),
        HeaderValue::from_static("nosniff"),
    );

    if query.download.as_deref() == Some("1") {
        let safe_name: String = file_name
            .chars()
            .filter(|c| !matches!(c, '"' | '\r' | '\n' | '/' | '\\'))
            .collect();
        let encoded = utf8_percent_encode(&safe_name, NON_ALPHANUMERIC).to_string();
        let disposition =
            format!("attachment; filename=\"{safe_name}\"; filename*=UTF-8''{encoded}");
        if let Ok(value) = HeaderValue::from_str(&disposition) {
            response_headers.insert(header::CONTENT_DISPOSITION, value);
        }
    }

    let body = if is_head {
        Body::empty()
    } else {
        Body::from_stream(upstream.bytes_stream())
    };
    let mut response = Response::new(body);
    *response.status_mut() = status;
    *response.headers_mut() = response_headers;
    response
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn accepts_loopback_hosts_only() {
        assert!(is_local_request_host(Some("127.0.0.1:4123")));
        assert!(is_local_request_host(Some("localhost:3000")));
        assert!(is_local_request_host(Some("[::1]:3000")));
        assert!(!is_local_request_host(Some("example.com")));
        assert!(!is_local_request_host(Some("[::1].example.com")));
        assert!(!is_local_request_host(Some("[::1]evil")));
        assert!(!is_local_request_host(Some("[localhost]:3000")));
        assert!(!is_local_request_host(Some("localhost:")));
        assert!(!is_local_request_host(Some("localhost:65536")));
        assert!(!is_local_request_host(Some("::1")));
        assert!(!is_local_request_host(None));
    }

    #[test]
    fn validates_dhakaflix_urls() {
        assert!(parse_dhaka_url(Some("http://172.16.50.14/DHAKA-FLIX-14/Movie/")).is_some());
        assert!(parse_dhaka_url(Some("https://172.16.50.14/x")).is_none());
        assert!(parse_dhaka_url(Some("http://172.16.51.14/x")).is_none());
        assert!(parse_dhaka_url(Some("http://172.16.50.0/x")).is_none());
        assert!(parse_dhaka_url(Some("http://user:pass@172.16.50.14/x")).is_none());
        assert!(parse_dhaka_url(None).is_none());
    }

    #[test]
    fn ignored_ranges_do_not_advertise_random_access() {
        assert!(!should_forward_accept_ranges(
            Some("bytes=100-"),
            StatusCode::OK
        ));
        assert!(should_forward_accept_ranges(
            Some("bytes=100-"),
            StatusCode::PARTIAL_CONTENT
        ));
        assert!(should_forward_accept_ranges(None, StatusCode::OK));
    }

    #[test]
    fn rejects_encoded_streams_unless_they_are_identity() {
        let mut headers = HeaderMap::new();
        assert!(!has_unsupported_content_encoding(&headers));
        headers.insert(
            header::CONTENT_ENCODING,
            HeaderValue::from_static("identity"),
        );
        assert!(!has_unsupported_content_encoding(&headers));
        headers.insert(header::CONTENT_ENCODING, HeaderValue::from_static("gzip"));
        assert!(has_unsupported_content_encoding(&headers));
        headers.insert(
            header::CONTENT_ENCODING,
            HeaderValue::from_bytes(b"\xff").unwrap(),
        );
        assert!(has_unsupported_content_encoding(&headers));
    }

    #[test]
    fn guesses_video_content_types() {
        assert_eq!(
            guess_video_content_type("Movie.1080p.mkv"),
            Some("video/x-matroska")
        );
        assert_eq!(guess_video_content_type("clip.MP4"), Some("video/mp4"));
        assert_eq!(guess_video_content_type("readme.txt"), None);
    }
}
