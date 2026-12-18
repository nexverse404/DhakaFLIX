#![cfg_attr(test, allow(dead_code))]

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::Mutex;
use std::time::{Duration, Instant};

use dhakaflix_core::metadata::{load_optional, MetadataSnapshot, MetadataTitle};
use reqwest::Url;
use serde_json::{json, Map, Value};

const TMDB_BASE_URL: &str = "https://api.themoviedb.org/3";
const TMDB_IMAGE_BASE: &str = "https://image.tmdb.org/t/p";
const CACHE_TTL: Duration = Duration::from_secs(30 * 60);

/// Metadata access is local-first. A TMDb key is an explicit optional remote
/// fallback, never a credential embedded in the application.
pub struct Tmdb {
    client: reqwest::Client,
    api_key: Option<String>,
    local: MetadataSnapshot,
    search_cache: Mutex<HashMap<String, (Instant, Vec<Value>)>>,
    trailer_cache: Mutex<HashMap<String, (Instant, Value)>>,
}

impl Tmdb {
    pub fn new(client: reqwest::Client) -> Self {
        Self::with_metadata_path(client, None)
    }

    pub fn with_metadata_path(client: reqwest::Client, path: Option<PathBuf>) -> Self {
        let api_key = std::env::var("TMDB_API_KEY")
            .ok()
            .map(|value| value.trim().to_string())
            .filter(|value| !value.is_empty() && value != "your_tmdb_api_key_here");
        let path = path
            .or_else(|| std::env::var_os("DHAKAFLIX_METADATA_PATH").map(PathBuf::from))
            .or_else(|| Some(PathBuf::from("data/metadata/local.json")));
        Self {
            client,
            api_key,
            local: load_optional(path),
            search_cache: Mutex::new(HashMap::new()),
            trailer_cache: Mutex::new(HashMap::new()),
        }
    }

    fn endpoint(&self, path: &str, query: &[(&str, &str)]) -> Option<Url> {
        let api_key = self.api_key.as_deref()?;
        let mut url = Url::parse(&format!("{TMDB_BASE_URL}{path}")).ok()?;
        {
            let mut pairs = url.query_pairs_mut();
            pairs.append_pair("api_key", api_key);
            pairs.append_pair("language", "en-US");
            for (key, value) in query {
                pairs.append_pair(key, value);
            }
        }
        Some(url)
    }

    async fn get_json(&self, url: Url) -> Result<Value, String> {
        let res = self
            .client
            .get(url)
            .timeout(Duration::from_secs(20))
            .send()
            .await
            .map_err(|e| e.to_string())?;
        if !res.status().is_success() {
            return Err(format!("TMDb returned {}", res.status()));
        }
        res.json::<Value>().await.map_err(|e| e.to_string())
    }

    fn local_values(&self, media_type: Option<&str>) -> Vec<Value> {
        let mut titles = self.local.titles.iter().collect::<Vec<_>>();
        titles.sort_by(|a, b| {
            b.rating
                .unwrap_or(0.0)
                .total_cmp(&a.rating.unwrap_or(0.0))
                .then_with(|| a.title.cmp(&b.title))
        });
        titles
            .into_iter()
            .filter(|title| {
                media_type.is_none_or(|wanted| local_media_type(title) == wanted)
            })
            .take(24)
            .map(local_to_value)
            .collect()
    }

    fn local_search(
        &self,
        query: &str,
        year: Option<i64>,
        media_type: Option<&str>,
    ) -> Vec<Value> {
        let year = match year {
            Some(value) => match u16::try_from(value) {
                Ok(value) => Some(value),
                Err(_) => return Vec::new(),
            },
            None => None,
        };
        self.local
            .search(query, year, media_type)
            .into_iter()
            .map(local_to_value)
            .collect()
    }

    /// Cached multi search. Local matches win; remote search is only attempted
    /// when a key exists and the local snapshot has no match.
    pub async fn search_multi(&self, query: &str) -> Vec<Value> {
        self.search_multi_for(query, None, None).await
    }

    pub async fn search_multi_for(
        &self,
        query: &str,
        year: Option<i64>,
        media_type: Option<&str>,
    ) -> Vec<Value> {
        let clean_q = query.trim().to_lowercase();
        if clean_q.is_empty() {
            return Vec::new();
        }
        let cache_key = format!(
            "{clean_q}\u{0}{}\u{0}{}",
            year.unwrap_or(0),
            media_type.unwrap_or("")
        );
        {
            let mut cache = self.search_cache.lock().unwrap_or_else(|e| e.into_inner());
            if let Some((at, results)) = cache.get(&cache_key) {
                if at.elapsed() < CACHE_TTL {
                    return results.clone();
                }
                cache.remove(&cache_key);
            }
        }

        let local = self.local_search(query, year, media_type);
        let results = if !local.is_empty() || self.api_key.is_none() {
            local
        } else {
            let Some(url) = self.endpoint(
                "/search/multi",
                &[("query", query), ("page", "1")],
            ) else {
                return local;
            };
            let Ok(data) = self.get_json(url).await else {
                return local;
            };
            data.get("results")
                .and_then(Value::as_array)
                .map(|items| {
                    items
                        .iter()
                        .filter(|item| {
                            let kind = item.get("media_type").and_then(Value::as_str);
                            let item_year = item
                                .get("release_date")
                                .or_else(|| item.get("first_air_date"))
                                .and_then(Value::as_str)
                                .and_then(|date| date.get(..4))
                                .and_then(|value| value.parse::<i64>().ok());
                            matches!(kind, Some("movie") | Some("tv"))
                                && media_type.is_none_or(|wanted| kind == Some(wanted))
                                && year.is_none_or(|wanted| item_year == Some(wanted))
                        })
                        .cloned()
                        .collect()
                })
                .unwrap_or_default()
        };

        let mut cache = self.search_cache.lock().unwrap_or_else(|e| e.into_inner());
        if cache.len() >= 500 {
            cache.clear();
        }
        cache.insert(cache_key, (Instant::now(), results.clone()));
        results
    }

    /// Finds an official YouTube trailer when remote access was explicitly
    /// configured. Offline callers receive a real YouTube search fallback.
    pub async fn trailer(&self, title: &str, year: Option<i64>, media_type: Option<&str>) -> Value {
        let wanted_type = match media_type.map(str::trim) {
            Some("tv") => Some("tv"),
            Some("movie") => Some("movie"),
            _ => None,
        };
        let youtube_search_url = youtube_search_url(&format!(
            "{} {} official trailer",
            title,
            year.map(|y| y.to_string()).unwrap_or_default()
        ));
        let fallback = json!({
            "found": false,
            "embedUrl": null,
            "youtubeSearchUrl": youtube_search_url,
            "trailerTitle": format!("{title} - Official Trailer"),
            "isSearchFallback": true,
        });
        if self.api_key.is_none() {
            return fallback;
        }

        let cache_key = format!(
            "{}_{}_{}",
            title.to_lowercase(),
            year.map(|y| y.to_string()).unwrap_or_default(),
            wanted_type.unwrap_or("")
        );
        {
            let mut cache = self.trailer_cache.lock().unwrap_or_else(|e| e.into_inner());
            if let Some((at, value)) = cache.get(&cache_key) {
                if at.elapsed() < CACHE_TTL {
                    return value.clone();
                }
                cache.remove(&cache_key);
            }
        }

        let results = self.search_multi_for(title, year, wanted_type).await;
        let best = results.first();
        let Some(best) = best else {
            return fallback;
        };
        let media_id = best.get("id").and_then(Value::as_i64).unwrap_or(0);
        if media_id <= 0 {
            return fallback;
        }
        let media_type = if best.get("media_type").and_then(Value::as_str) == Some("tv") {
            "tv"
        } else {
            "movie"
        };
        // A synthetic local ID is not a TMDb ID and must not be sent to TMDb.
        if best.get("isLocal").and_then(Value::as_bool) == Some(true)
            && best.get("tmdbId").and_then(Value::as_i64).is_none()
        {
            return fallback;
        }
        let Some(videos_url) = self.endpoint(&format!("/{media_type}/{media_id}/videos"), &[])
        else {
            return fallback;
        };
        let payload = if let Ok(videos_data) = self.get_json(videos_url).await {
            let videos = videos_data
                .get("results")
                .and_then(Value::as_array)
                .map(|items| {
                    items
                        .iter()
                        .filter(|value| value.get("site").and_then(Value::as_str) == Some("YouTube"))
                        .collect::<Vec<_>>()
                })
                .unwrap_or_default();
            videos
                .iter()
                .find(|value| {
                    value.get("type").and_then(Value::as_str) == Some("Trailer")
                        && value.get("official").and_then(Value::as_bool) == Some(true)
                })
                .or_else(|| {
                    videos.iter().find(|value| {
                        value.get("type").and_then(Value::as_str) == Some("Trailer")
                    })
                })
                .or_else(|| {
                    videos.iter().find(|value| {
                        value.get("type").and_then(Value::as_str) == Some("Teaser")
                    })
                })
                .or_else(|| videos.first())
                .and_then(|value| value.get("key").and_then(Value::as_str))
                .filter(|key| !key.is_empty())
                .map(|key| {
                    json!({
                        "found": true,
                        "isSearchFallback": false,
                        "key": key,
                        "embedUrl": format!("https://www.youtube-nocookie.com/embed/{key}?autoplay=1&rel=0"),
                        "youtubeUrl": format!("https://www.youtube.com/watch?v={key}"),
                        "trailerTitle": videos.iter()
                            .find(|value| value.get("key").and_then(Value::as_str) == Some(key))
                            .and_then(|value| value.get("name").and_then(Value::as_str))
                            .map(str::to_string)
                            .unwrap_or_else(|| format!("{title} - Official Trailer")),
                    })
                })
        } else {
            None
        };
        let result = payload.unwrap_or(fallback);
        let mut cache = self.trailer_cache.lock().unwrap_or_else(|e| e.into_inner());
        if cache.len() >= 500 {
            cache.clear();
        }
        cache.insert(cache_key, (Instant::now(), result.clone()));
        result
    }

    /// List endpoints use the local snapshot when no key is configured. This
    /// is a local catalog listing, not a claim of live TMDb trending data.
    pub async fn list(&self, path: &str, media_type: Option<&str>) -> Result<Vec<Value>, String> {
        Ok(self.list_with_source(path, media_type).await?.0)
    }

    pub async fn list_with_source(
        &self,
        path: &str,
        media_type: Option<&str>,
    ) -> Result<(Vec<Value>, &'static str), String> {
        let local = self.local_values(media_type);
        if self.api_key.is_none() {
            return Ok((local, "local-snapshot"));
        }
        let Some(url) = self.endpoint(path, &[("page", "1")]) else {
            return Ok((local, "local-snapshot"));
        };
        let Ok(data) = self.get_json(url).await else {
            return Ok((local, "local-snapshot"));
        };
        let results = data
            .get("results")
            .and_then(Value::as_array)
            .map(|items| {
                items
                    .iter()
                    .map(|item| {
                        let mut item = item.clone();
                        if let Some(obj) = item.as_object_mut() {
                            let kind = media_type.map(str::to_string).unwrap_or_else(|| {
                                if obj.contains_key("first_air_date") { "tv" } else { "movie" }.to_string()
                            });
                            obj.insert("media_type".to_string(), Value::String(kind));
                        }
                        item
                    })
                    .collect::<Vec<_>>()
            })
            .unwrap_or_default();
        Ok(if results.is_empty() {
            (local, "local-snapshot")
        } else {
            (results, "tmdb-live")
        })
    }
}

fn local_media_type(title: &MetadataTitle) -> &str {
    let lower = title.media_type.to_ascii_lowercase();
    if lower.contains("tv") || lower.contains("series") || lower.contains("episode") {
        "tv"
    } else {
        "movie"
    }
}

fn synthetic_local_id(title: &MetadataTitle) -> i64 {
    // Only a local UI key. It is explicitly marked isLocal and is never used
    // as a remote TMDb identifier. Negative IDs cannot collide with TMDb's
    // positive identifier space.
    let source = if title.imdb_id.is_empty() {
        &title.title
    } else {
        &title.imdb_id
    };
    let mut hash = 0xcbf29ce484222325u64;
    for byte in source.as_bytes() {
        hash ^= u64::from(*byte);
        hash = hash.wrapping_mul(0x100000001b3);
    }
    -((hash % 2_000_000_000) as i64 + 1)
}

fn local_tmdb_id(title: &MetadataTitle) -> Option<i64> {
    title
        .tmdb_id
        .and_then(|value| i64::try_from(value).ok())
        .filter(|value| *value > 0)
}

fn local_to_value(title: &MetadataTitle) -> Value {
    let media_type = local_media_type(title);
    let tmdb_id = local_tmdb_id(title);
    let mut object = Map::new();
    object.insert(
        "id".to_string(),
        json!(tmdb_id.unwrap_or_else(|| synthetic_local_id(title))),
    );
    object.insert("isLocal".to_string(), json!(tmdb_id.is_none()));
    if let Some(tmdb_id) = tmdb_id {
        object.insert("tmdbId".to_string(), json!(tmdb_id));
    }
    if !title.imdb_id.is_empty() {
        object.insert("imdb_id".to_string(), json!(title.imdb_id));
    }
    object.insert(
        if media_type == "tv" { "name" } else { "title" }.to_string(),
        json!(title.title),
    );
    object.insert("media_type".to_string(), json!(media_type));
    object.insert("overview".to_string(), json!(title.overview));
    if let Some(year) = title.year {
        // Keep only the known year; do not invent a month or day.
        object.insert(
            if media_type == "tv" { "first_air_date" } else { "release_date" }.to_string(),
            json!(year.to_string()),
        );
    }
    if let Some(runtime) = title.runtime_minutes {
        object.insert("runtime".to_string(), json!(runtime));
    }
    if let Some(rating) = title.rating {
        object.insert("vote_average".to_string(), json!(rating));
    }
    if let Some(votes) = title.votes {
        object.insert("vote_count".to_string(), json!(votes));
    }
    if let Some(poster) = &title.poster_path {
        object.insert("poster_path".to_string(), json!(poster));
    }
    if let Some(backdrop) = &title.backdrop_path {
        object.insert("backdrop_path".to_string(), json!(backdrop));
    }
    Value::Object(object)
}

fn youtube_search_url(query: &str) -> String {
    let mut url = Url::parse("https://www.youtube.com/results").expect("static URL");
    url.query_pairs_mut().append_pair("search_query", query);
    url.to_string()
}

pub fn poster_url(path: &str) -> String {
    if path.is_empty() {
        String::new()
    } else if path.starts_with("http://") || path.starts_with("https://") {
        path.to_string()
    } else {
        format!("{TMDB_IMAGE_BASE}/w500{path}")
    }
}

pub fn backdrop_url(path: &str) -> String {
    if path.is_empty() {
        String::new()
    } else if path.starts_with("http://") || path.starts_with("https://") {
        path.to_string()
    } else {
        format!("{TMDB_IMAGE_BASE}/w1280{path}")
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn local_values_do_not_invent_dates_or_runtime() {
        let title = MetadataTitle {
            imdb_id: "tt123".to_string(),
            title: "Unknown Year".to_string(),
            media_type: "movie".to_string(),
            ..MetadataTitle::default()
        };
        let value = local_to_value(&title);
        assert!(value.get("release_date").is_none());
        assert!(value.get("runtime").is_none());
        assert_eq!(value.get("isLocal").and_then(Value::as_bool), Some(true));
    }

    #[test]
    fn image_helpers_accept_existing_urls() {
        assert_eq!(poster_url("https://example.test/poster.jpg"), "https://example.test/poster.jpg");
        assert_eq!(poster_url(""), "");
    }
}
