use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use axum::body::Body;
use axum::extract::{OriginalUri, Query, State};
use axum::http::{header, HeaderValue, Method, StatusCode};
use axum::response::Response;
use axum::routing::get;
use axum::Router;
use percent_encoding::percent_decode_str;
use serde::Deserialize;
use serde_json::{json, Value};
use tokio_util::io::ReaderStream;

use crate::catalog::{
    is_valid_category_key, section_defaults, synthesize_movie, Catalog, LookupResult,
};
use crate::proxy::{dhaka_redirect_policy, local_list, local_stream};
use crate::tmdb::Tmdb;

const API_CACHE: &str = "public, max-age=60";
const TRAILER_CACHE: &str = "public, max-age=3600";
const MEDIA_CACHE: &str = "public, max-age=300";

#[derive(Clone)]
pub struct AppState {
    pub web_dir: Arc<PathBuf>,
    pub catalog: Arc<Catalog>,
    pub tmdb: Arc<Tmdb>,
    pub client: reqwest::Client,
    pub proxy_client: reqwest::Client,
}

pub fn build_router(web_dir: PathBuf) -> (Router, AppState) {
    let client = reqwest::Client::builder()
        .user_agent("DhakaFLIX/1.0")
        .connect_timeout(Duration::from_secs(15))
        .timeout(Duration::from_secs(20))
        // Do not forward a configured TMDb credential to a redirect target.
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .expect("valid DhakaFLIX metadata HTTP client");
    let proxy_client = reqwest::Client::builder()
        .user_agent("DhakaFLIX/1.0")
        .connect_timeout(Duration::from_secs(15))
        // No client-wide total timeout: reqwest includes the response body in
        // that deadline, which would terminate otherwise healthy long videos.
        // local_list/local_stream bound their connection/header waits instead.
        .redirect(dhaka_redirect_policy())
        .build()
        .expect("valid DhakaFLIX proxy HTTP client");
    let metadata_path = std::env::var_os("DHAKAFLIX_METADATA_PATH")
        .map(PathBuf::from)
        .or_else(|| {
            let bundled = web_dir.join("metadata/local.json");
            if bundled.is_file() {
                Some(bundled)
            } else {
                web_dir
                    .parent()
                    .map(|parent| parent.join("data/metadata/local.json"))
                    .filter(|path| path.is_file())
                    .or(Some(web_dir.join("metadata/local.json")))
            }
        });
    let state = AppState {
        catalog: Arc::new(Catalog::new(&web_dir)),
        tmdb: Arc::new(Tmdb::with_metadata_path(client.clone(), metadata_path)),
        client,
        proxy_client,
        web_dir: Arc::new(web_dir),
    };

    let router = Router::new()
        .route("/api/dhakaflix/catalog", get(catalog_handler))
        .route("/api/search", get(search_handler))
        .route("/api/media/movie", get(movie_handler))
        .route("/api/media/trailer", get(trailer_handler))
        .route("/api/media/movies", get(popular_movies))
        .route("/api/media/shows", get(popular_shows))
        .route("/api/media/trending", get(trending_media))
        .route("/api/media/upcoming", get(upcoming_media))
        .route("/api/local/list", get(local_list))
        .route(
            "/api/local/stream/{*path}",
            get(local_stream).head(local_stream),
        )
        .fallback(static_handler)
        .with_state(state.clone());
    (router, state)
}

pub fn json_response(status: StatusCode, value: &Value, cache: Option<&str>) -> Response {
    let body = serde_json::to_vec(value).unwrap_or_else(|_| b"{}".to_vec());
    let mut response = Response::new(Body::from(body));
    *response.status_mut() = status;
    response.headers_mut().insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static("application/json"),
    );
    if let Some(cache) = cache {
        if let Ok(value) = HeaderValue::from_str(cache) {
            response.headers_mut().insert(header::CACHE_CONTROL, value);
        }
    }
    response
}

pub fn text_response(status: StatusCode, message: &str, cache: Option<&str>) -> Response {
    let mut response = Response::new(Body::from(message.to_string()));
    *response.status_mut() = status;
    response.headers_mut().insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static("text/plain; charset=utf-8"),
    );
    if let Some(cache) = cache {
        if let Ok(value) = HeaderValue::from_str(cache) {
            response.headers_mut().insert(header::CACHE_CONTROL, value);
        }
    }
    response
}

#[derive(Deserialize)]
struct CatalogQuery {
    category: Option<String>,
    page: Option<String>,
    limit: Option<String>,
}

async fn catalog_handler(
    State(state): State<AppState>,
    Query(query): Query<CatalogQuery>,
) -> Response {
    let category_key = query
        .category
        .filter(|value| !value.is_empty())
        .unwrap_or_else(|| "movies1080p".to_string());
    if !is_valid_category_key(&category_key) {
        return json_response(
            StatusCode::BAD_REQUEST,
            &json!({"error": "Invalid category"}),
            None,
        );
    }
    let page = query
        .page
        .and_then(|value| value.parse::<usize>().ok())
        .unwrap_or(1)
        .max(1);
    let limit = query
        .limit
        .and_then(|value| value.parse::<usize>().ok())
        .unwrap_or(24)
        .clamp(1, 100);

    let task_state = state.clone();
    match tokio::task::spawn_blocking(move || {
        catalog_response(&task_state, &category_key, page, limit)
    })
    .await
    {
        Ok(response) => response,
        Err(_) => json_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            &json!({"error": "Catalog lookup failed"}),
            None,
        ),
    }
}

fn catalog_response(state: &AppState, category_key: &str, page: usize, limit: usize) -> Response {
    let start_index = (page - 1).saturating_mul(limit);

    if category_key == "home" {
        return match state.catalog.get_home() {
            Some(home) => json_response(StatusCode::OK, home.as_ref(), Some(API_CACHE)),
            None => json_response(
                StatusCode::NOT_FOUND,
                &json!({"error": "Catalog category not found", "items": []}),
                None,
            ),
        };
    }

    let Some(catalog) = state.catalog.get_category(category_key) else {
        return json_response(
            StatusCode::NOT_FOUND,
            &json!({"error": "Catalog category not found", "items": []}),
            None,
        );
    };
    let (default_label, default_server) = section_defaults(category_key);
    let all_items: &[Value] = catalog
        .get("items")
        .and_then(Value::as_array)
        .map(Vec::as_slice)
        .unwrap_or(&[]);
    let total = all_items.len();
    let paginated: Vec<Value> = all_items
        .iter()
        .skip(start_index)
        .take(limit)
        .cloned()
        .collect();
    let has_more = start_index.saturating_add(limit) < total;

    let category_label = catalog
        .get("category")
        .and_then(Value::as_str)
        .filter(|value| !value.is_empty())
        .unwrap_or(default_label);
    let server_label = catalog
        .get("server")
        .and_then(Value::as_str)
        .filter(|value| !value.is_empty())
        .unwrap_or(default_server);

    let body = json!({
        "category": category_label,
        "server": server_label,
        "page": page,
        "limit": limit,
        "total": total,
        "hasMore": has_more,
        "items": paginated,
    });
    json_response(StatusCode::OK, &body, Some(API_CACHE))
}

#[derive(Deserialize)]
struct SearchQuery {
    q: Option<String>,
    limit: Option<String>,
}

async fn search_handler(
    State(state): State<AppState>,
    Query(query): Query<SearchQuery>,
) -> Response {
    let q = query.q.unwrap_or_default();
    let limit = query
        .limit
        .and_then(|value| value.parse::<usize>().ok())
        .unwrap_or(24)
        .clamp(1, 50);
    if q.trim().is_empty() {
        return json_response(
            StatusCode::OK,
            &json!({"results": [], "total": 0}),
            Some(API_CACHE),
        );
    }
    let catalog = state.catalog.clone();
    let q_for_task = q.clone();
    let items = match tokio::task::spawn_blocking(move || catalog.search(&q_for_task, limit)).await
    {
        Ok(items) => items,
        Err(_) => {
            return json_response(
                StatusCode::INTERNAL_SERVER_ERROR,
                &json!({"error": "Search failed", "results": []}),
                None,
            )
        }
    };
    let total = items.len();
    let body = json!({
        "query": q,
        "total": total,
        "results": items,
    });
    json_response(StatusCode::OK, &body, Some(API_CACHE))
}

#[derive(Deserialize)]
struct MovieQuery {
    id: Option<String>,
}

async fn movie_handler(State(state): State<AppState>, Query(query): Query<MovieQuery>) -> Response {
    let Some(id) = query.id.filter(|value| !value.trim().is_empty()) else {
        return json_response(
            StatusCode::BAD_REQUEST,
            &json!({"error": "Missing id parameter"}),
            None,
        );
    };
    let lookup_state = state.clone();
    let lookup_id = id.clone();
    let lookup = match tokio::task::spawn_blocking(move || {
        lookup_state.catalog.find_local(&lookup_id)
    })
    .await
    {
        Ok(lookup) => lookup,
        Err(_) => {
            return json_response(
                StatusCode::INTERNAL_SERVER_ERROR,
                &json!({"error": "Movie lookup failed"}),
                None,
            )
        }
    };
    let movie = match lookup {
        LookupResult::Found(movie) => Some(movie),
        LookupResult::Synthesize { id, url } => synthesize_movie(&id, &url, &state.tmdb).await,
        LookupResult::NotFound => None,
    };
    match movie {
        Some(movie) => json_response(StatusCode::OK, &json!({"movie": movie}), Some(API_CACHE)),
        None => json_response(
            StatusCode::NOT_FOUND,
            &json!({"error": "Movie not found"}),
            None,
        ),
    }
}

#[derive(Deserialize)]
struct TrailerQuery {
    title: Option<String>,
    year: Option<String>,
    #[serde(rename = "type")]
    media_type: Option<String>,
}

async fn trailer_handler(
    State(state): State<AppState>,
    Query(query): Query<TrailerQuery>,
) -> Response {
    let Some(title) = query
        .title
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty())
    else {
        return json_response(
            StatusCode::BAD_REQUEST,
            &json!({"error": "Missing title parameter"}),
            None,
        );
    };
    let year = match query.year.as_deref() {
        None | Some("") => None,
        Some(value) => match value.parse::<i64>() {
            Ok(year) if (1000..=9999).contains(&year) => Some(year),
            _ => {
                return json_response(
                    StatusCode::BAD_REQUEST,
                    &json!({"error": "Invalid year parameter"}),
                    None,
                )
            }
        },
    };
    let media_type = match query.media_type.as_deref() {
        None => None,
        Some("tv") => Some("tv"),
        Some("movie") => Some("movie"),
        Some(_) => {
            return json_response(
                StatusCode::BAD_REQUEST,
                &json!({"error": "Invalid type parameter"}),
                None,
            )
        }
    };
    let payload = state.tmdb.trailer(&title, year, media_type).await;
    json_response(StatusCode::OK, &payload, Some(TRAILER_CACHE))
}

async fn media_response(state: AppState, path: &str, media_type: Option<&str>) -> Response {
    match state.tmdb.list_with_source(path, media_type).await {
        Ok((results, source)) => json_response(
            StatusCode::OK,
            &json!({
                "results": results,
                "source": source,
                "isLive": source == "tmdb-live",
                "notice": if source == "local-snapshot" {
                    "Local metadata snapshot only; this is not a live TMDb list."
                } else {
                    ""
                },
            }),
            Some(MEDIA_CACHE),
        ),
        Err(error) => json_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            &json!({"error": error, "results": [], "source": "unavailable"}),
            None,
        ),
    }
}

async fn popular_movies(State(state): State<AppState>) -> Response {
    media_response(state, "/movie/popular", Some("movie")).await
}

async fn popular_shows(State(state): State<AppState>) -> Response {
    media_response(state, "/tv/popular", Some("tv")).await
}

async fn trending_media(State(state): State<AppState>) -> Response {
    media_response(state, "/trending/all/day", None).await
}

async fn upcoming_media(State(state): State<AppState>) -> Response {
    media_response(state, "/movie/upcoming", Some("movie")).await
}

async fn streamed_file_response(
    path: &Path,
    status: StatusCode,
    mime: &str,
    cache: &str,
    is_head: bool,
    served_gzip: bool,
) -> Response {
    let Ok(metadata) = tokio::fs::metadata(path).await else {
        return text_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            "Could not read file",
            None,
        );
    };
    let body = if is_head {
        Body::empty()
    } else {
        match tokio::fs::File::open(path).await {
            Ok(file) => Body::from_stream(ReaderStream::new(file)),
            Err(_) => {
                return text_response(
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "Could not read file",
                    None,
                );
            }
        }
    };
    let mut response = Response::new(body);
    *response.status_mut() = status;
    if let Ok(value) = HeaderValue::from_str(mime) {
        response.headers_mut().insert(header::CONTENT_TYPE, value);
    }
    if let Ok(value) = HeaderValue::from_str(cache) {
        response.headers_mut().insert(header::CACHE_CONTROL, value);
    }
    if let Ok(value) = HeaderValue::from_str(&metadata.len().to_string()) {
        response.headers_mut().insert(header::CONTENT_LENGTH, value);
    }
    if served_gzip {
        response
            .headers_mut()
            .insert(header::CONTENT_ENCODING, HeaderValue::from_static("gzip"));
    }
    response
}

async fn static_handler(
    State(state): State<AppState>,
    OriginalUri(uri): OriginalUri,
    method: Method,
) -> Response {
    if method != Method::GET && method != Method::HEAD {
        return text_response(StatusCode::METHOD_NOT_ALLOWED, "Method not allowed", None);
    }
    let is_head = method == Method::HEAD;
    let raw_path = uri.path();
    let decoded = match percent_decode_str(raw_path).decode_utf8() {
        Ok(value) => value.to_string(),
        Err(_) => return text_response(StatusCode::BAD_REQUEST, "Bad path", None),
    };
    let rel = decoded.trim_start_matches('/');
    if rel.contains('\0')
        || rel.contains('\\')
        || rel.contains(':')
        || rel.split('/').any(|part| part == "..")
    {
        return text_response(StatusCode::BAD_REQUEST, "Bad path", None);
    }

    let web_dir = state.web_dir.as_path();
    let mut candidates: Vec<PathBuf> = Vec::new();
    if rel.is_empty() {
        candidates.push(web_dir.join("index.html"));
    } else {
        candidates.push(web_dir.join(rel));
        if Path::new(rel).extension().is_none() {
            candidates.push(web_dir.join(format!("{rel}.html")));
            candidates.push(web_dir.join(rel).join("index.html"));
        }
    }
    let mut served_gzip = false;
    let mut found = candidates.into_iter().find(|path| path.is_file());
    if found.is_none() && rel.ends_with(".json") {
        let gz_path = web_dir.join(format!("{rel}.gz"));
        if gz_path.is_file() {
            found = Some(gz_path);
            served_gzip = true;
        }
    }

    let Some(path) = found else {
        let not_found = web_dir.join("404.html");
        if not_found.is_file() {
            return streamed_file_response(
                &not_found,
                StatusCode::NOT_FOUND,
                "text/html; charset=utf-8",
                "no-store",
                is_head,
                false,
            )
            .await;
        }
        return text_response(StatusCode::NOT_FOUND, "Not found", None);
    };

    let mime = if served_gzip {
        "application/json"
    } else {
        mime_for_path(&path)
    };
    let cache = if rel.starts_with("_next/static/") {
        "public, max-age=31536000, immutable"
    } else if rel.starts_with("catalog/") {
        "public, max-age=3600"
    } else if mime.starts_with("text/html") || mime.starts_with("application/json") {
        "no-cache"
    } else {
        "public, max-age=3600"
    };

    streamed_file_response(&path, StatusCode::OK, mime, cache, is_head, served_gzip).await
}

fn mime_for_path(path: &Path) -> &'static str {
    let ext = path
        .extension()
        .and_then(|value| value.to_str())
        .unwrap_or("")
        .to_lowercase();
    match ext.as_str() {
        "html" | "htm" => "text/html; charset=utf-8",
        "js" | "mjs" => "text/javascript; charset=utf-8",
        "css" => "text/css; charset=utf-8",
        "json" => "application/json",
        "txt" => "text/plain; charset=utf-8",
        "svg" => "image/svg+xml",
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "ico" => "image/x-icon",
        "webp" => "image/webp",
        "wasm" => "application/wasm",
        "woff" => "font/woff",
        "woff2" => "font/woff2",
        "ttf" => "font/ttf",
        "map" => "application/json",
        "webmanifest" => "application/manifest+json",
        "xml" => "application/xml",
        _ => "application/octet-stream",
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    fn temp_web_dir() -> PathBuf {
        let dir =
            std::env::temp_dir().join(format!("dhakaflix-server-test-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(dir.join("catalog")).expect("create test web dir");
        fs::write(dir.join("index.html"), "<h1>DhakaFLIX</h1>").expect("write index");
        fs::write(dir.join("movie.html"), "<h1>Movie</h1>").expect("write movie");
        fs::write(
            dir.join("catalog").join("movies1080p.json"),
            r#"{"category":"English Movies -1080p","server":"Server 14","items":[{"id":"abc","title":"Test Movie","rawName":"Test Movie 2026 1080p","year":2026,"quality":"1080p","serverUrl":"http://172.16.50.14/x/","sourceServer":"Server 14","category":"English Movies -1080p","poster":"","modifiedDate":"2026"}]}"#,
        )
        .expect("write catalog");
        dir
    }

    #[tokio::test]
    async fn serves_bundled_catalog_when_present() {
        let web_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("web");
        if !web_dir.join("catalog").join("home.json").is_file() {
            return;
        }
        let (router, _state) = build_router(web_dir);
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
            .await
            .expect("bind real server");
        let addr = listener.local_addr().expect("read real addr");
        tokio::spawn(async move {
            let _ = axum::serve(listener, router).await;
        });
        let client = reqwest::Client::new();
        let base = format!("http://{addr}");

        let home = client
            .get(format!("{base}/catalog/home.json"))
            .send()
            .await
            .expect("GET home.json");
        assert!(home.status().is_success());

        let catalog: Value = client
            .get(format!(
                "{base}/api/dhakaflix/catalog?category=movies1080p&page=1&limit=24"
            ))
            .send()
            .await
            .expect("GET real catalog")
            .json()
            .await
            .expect("real catalog JSON");
        let total = catalog["total"].as_u64().unwrap_or(0);
        assert!(total > 24, "expected real catalog items, got {total}");
        assert_eq!(catalog["items"].as_array().map(Vec::len), Some(24));
        let id = catalog["items"][0]["id"]
            .as_str()
            .expect("first catalog id")
            .to_string();

        let search: Value = client
            .get(format!("{base}/api/search?q=the&limit=6"))
            .send()
            .await
            .expect("GET real search")
            .json()
            .await
            .expect("real search JSON");
        assert!(!search["results"]
            .as_array()
            .map(Vec::is_empty)
            .unwrap_or(true));

        let movie: Value = client
            .get(format!("{base}/api/media/movie"))
            .query(&[("id", id.as_str())])
            .send()
            .await
            .expect("GET real movie")
            .json()
            .await
            .expect("real movie JSON");
        assert_eq!(movie["movie"]["id"].as_str(), Some(id.as_str()));

        let series: Value = client
            .get(format!(
                "{base}/api/dhakaflix/catalog?category=tvSeries&page=10&limit=24"
            ))
            .send()
            .await
            .expect("GET real tv catalog")
            .json()
            .await
            .expect("real tv catalog JSON");
        let series_id = series["items"][0]["id"]
            .as_str()
            .expect("first tv id")
            .to_string();
        let series_movie: Value = client
            .get(format!("{base}/api/media/movie"))
            .query(&[("id", series_id.as_str())])
            .send()
            .await
            .expect("GET real tv movie")
            .json()
            .await
            .expect("real tv movie JSON");
        assert!(
            series_movie["movie"]["seasons"]
                .as_array()
                .map(|seasons| !seasons.is_empty())
                .unwrap_or(false),
            "expected tv seasons for {series_id}"
        );
    }

    #[tokio::test]
    async fn serves_static_files_and_api_routes() {
        let dir = temp_web_dir();
        let (router, _state) = build_router(dir.clone());
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
            .await
            .expect("bind test server");
        let addr = listener.local_addr().expect("read test addr");
        tokio::spawn(async move {
            let _ = axum::serve(listener, router).await;
        });
        let client = reqwest::Client::new();
        let base = format!("http://{addr}");

        let home = client.get(format!("{base}/")).send().await.expect("GET /");
        assert!(home.status().is_success());
        assert!(home.text().await.expect("home text").contains("DhakaFLIX"));

        let movie_page = client
            .get(format!("{base}/movie?id=abc"))
            .send()
            .await
            .expect("GET /movie");
        assert!(movie_page.status().is_success());
        assert!(movie_page
            .text()
            .await
            .expect("movie text")
            .contains("Movie"));

        let catalog: Value = client
            .get(format!(
                "{base}/api/dhakaflix/catalog?category=movies1080p&limit=1"
            ))
            .send()
            .await
            .expect("GET catalog")
            .json()
            .await
            .expect("catalog JSON");
        assert_eq!(catalog["total"], 1);
        assert_eq!(catalog["items"][0]["id"], "abc");

        let movie: Value = client
            .get(format!("{base}/api/media/movie?id=abc"))
            .send()
            .await
            .expect("GET movie")
            .json()
            .await
            .expect("movie JSON");
        assert_eq!(movie["movie"]["title"], "Test Movie");

        let search: Value = client
            .get(format!("{base}/api/search?q=test&limit=5"))
            .send()
            .await
            .expect("GET search")
            .json()
            .await
            .expect("search JSON");
        assert_eq!(search["results"][0]["id"], "abc");

        let bad_stream = client
            .get(format!(
                "{base}/api/local/stream/x.mkv?url=http://example.com/x.mkv"
            ))
            .send()
            .await
            .expect("GET bad stream");
        assert_eq!(bad_stream.status(), StatusCode::BAD_REQUEST);

        let bad_path = client
            .get(format!("{base}/%2e%2e%5cCargo.toml"))
            .send()
            .await
            .expect("GET bad path");
        assert_eq!(bad_path.status(), StatusCode::BAD_REQUEST);

        let bad_category = client
            .get(format!("{base}/api/dhakaflix/catalog?category=../secret"))
            .send()
            .await
            .expect("GET bad category");
        assert_eq!(bad_category.status(), StatusCode::BAD_REQUEST);

        let _ = fs::remove_dir_all(&dir);
    }
}
