use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::Mutex;
use std::time::{Duration, Instant};

use dhakaflix_core::metadata::{load_optional, normalize_title, MetadataSnapshot, MetadataTitle};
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

const MAX_SAFE_INTEGER: u64 = 9_007_199_254_740_991;

fn parse_media_year(value: &str) -> Option<i64> {
    let bytes = value.as_bytes();
    if bytes.len() != 4 && bytes.len() != 10 {
        return None;
    }
    if !bytes[..4].iter().all(u8::is_ascii_digit)
        || (bytes.len() == 10
            && (bytes[4] != b'-'
                || bytes[7] != b'-'
                || !bytes[5..7].iter().all(u8::is_ascii_digit)
                || !bytes[8..10].iter().all(u8::is_ascii_digit)))
    {
        return None;
    }
    let year = value[..4].parse::<i64>().ok()?;
    if !(1000..=9999).contains(&year) {
        return None;
    }
    if bytes.len() == 4 {
        return Some(year);
    }
    let month = value[5..7].parse::<u32>().ok()?;
    let day = value[8..10].parse::<u32>().ok()?;
    let leap = year % 4 == 0 && (year % 100 != 0 || year % 400 == 0);
    let days = match month {
        1 | 3 | 5 | 7 | 8 | 10 | 12 => 31,
        4 | 6 | 9 | 11 => 30,
        2 if leap => 29,
        2 => 28,
        _ => return None,
    };
    (day >= 1 && day <= days).then_some(year)
}

fn media_year(value: &Value) -> Option<i64> {
    let key = match value.get("media_type").and_then(Value::as_str) {
        Some("movie") => "release_date",
        Some("tv") => "first_air_date",
        _ => return None,
    };
    value.get(key)?.as_str().and_then(parse_media_year)
}

fn trailer_media_id(value: &Value) -> Option<i64> {
    let explicit = value.get("tmdbId").and_then(Value::as_i64);
    let id = match explicit {
        Some(id) => Some(id),
        None if value.get("isLocal").and_then(Value::as_bool) == Some(true) => None,
        None => value.get("id").and_then(Value::as_i64),
    }?;
    (id > 0 && id as u64 <= MAX_SAFE_INTEGER).then_some(id)
}

fn valid_youtube_key(value: &Value) -> Option<&str> {
    value.get("key").and_then(Value::as_str).filter(|key| {
        !key.is_empty()
            && key
                .bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_'))
    })
}

fn remote_media_value(item: &Value, forced_type: Option<&str>) -> Option<Value> {
    let object = item.as_object()?;
    let declared_type = match object.get("media_type") {
        None => None,
        Some(Value::String(kind)) if kind == "movie" || kind == "tv" => Some(kind.as_str()),
        _ => return None,
    };
    if forced_type.is_some_and(|wanted| declared_type.is_some_and(|kind| kind != wanted)) {
        return None;
    }
    let media_type = match forced_type {
        Some("movie") => "movie",
        Some("tv") => "tv",
        Some(_) => return None,
        None => declared_type?,
    };
    let id = object.get("id")?.as_u64()?;
    if id == 0 || id > MAX_SAFE_INTEGER {
        return None;
    }

    for key in [
        "title",
        "name",
        "overview",
        "poster_path",
        "backdrop_path",
        "release_date",
        "first_air_date",
        "imdb_id",
    ] {
        if object
            .get(key)
            .is_some_and(|value| !value.is_null() && !value.is_string())
        {
            return None;
        }
    }
    for key in ["release_date", "first_air_date"] {
        if object
            .get(key)
            .and_then(Value::as_str)
            .is_some_and(|date| !date.is_empty() && parse_media_year(date).is_none())
        {
            return None;
        }
    }
    for key in [
        "vote_average",
        "vote_count",
        "runtime",
        "number_of_seasons",
        "number_of_episodes",
    ] {
        if object.get(key).is_some_and(|value| {
            !value.is_null()
                && value
                    .as_f64()
                    .is_none_or(|number| !number.is_finite() || number < 0.0)
        }) {
            return None;
        }
    }
    if object
        .get("vote_average")
        .and_then(Value::as_f64)
        .is_some_and(|rating| rating > 10.0)
    {
        return None;
    }
    for key in [
        "vote_count",
        "runtime",
        "number_of_seasons",
        "number_of_episodes",
    ] {
        if object
            .get(key)
            .and_then(Value::as_f64)
            .is_some_and(|number| number.fract() != 0.0 || number > MAX_SAFE_INTEGER as f64)
        {
            return None;
        }
    }
    if object.get("genre_ids").is_some_and(|value| {
        !value.is_null()
            && value.as_array().is_none_or(|genres| {
                genres.iter().any(|genre| {
                    genre.as_f64().is_none_or(|number| {
                        number < 0.0 || number.fract() != 0.0 || number > MAX_SAFE_INTEGER as f64
                    })
                })
            })
    }) {
        return None;
    }

    let title = object.get("title").and_then(Value::as_str);
    let name = object.get("name").and_then(Value::as_str);
    if if media_type == "movie" {
        title.is_none_or(|value| value.trim().is_empty())
    } else {
        name.is_none_or(|value| value.trim().is_empty())
    } {
        return None;
    }

    let mut validated = Map::new();
    for key in [
        "title",
        "name",
        "overview",
        "poster_path",
        "backdrop_path",
        "release_date",
        "first_air_date",
        "vote_average",
        "vote_count",
        "genre_ids",
        "runtime",
        "number_of_seasons",
        "number_of_episodes",
        "imdb_id",
    ] {
        if let Some(value) = object.get(key).filter(|value| !value.is_null()) {
            validated.insert(key.to_string(), value.clone());
        }
    }
    validated.insert("id".to_string(), Value::from(id));
    validated.insert("media_type".to_string(), Value::from(media_type));
    if !validated.contains_key("overview") {
        validated.insert("overview".to_string(), Value::from(""));
    }
    Some(Value::Object(validated))
}

impl Tmdb {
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
            .filter(|title| media_type.is_none_or(|wanted| local_media_type(title) == wanted))
            .take(24)
            .map(local_to_value)
            .collect()
    }

    fn local_search(&self, query: &str, year: Option<i64>, media_type: Option<&str>) -> Vec<Value> {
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

    /// Automatic enrichment uses one exact local match and never a remote or
    /// partial first result. Interactive search remains available separately.
    pub fn unique_local_match(
        &self,
        query: &str,
        year: Option<i64>,
        media_type: Option<&str>,
    ) -> Option<Value> {
        let year = match year {
            Some(value) => Some(u16::try_from(value).ok()?),
            None => None,
        };
        self.local
            .search_unique(query, year, media_type)
            .map(local_to_value)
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
            let Some(url) = self.endpoint("/search/multi", &[("query", query), ("page", "1")])
            else {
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
                        .filter_map(|item| remote_media_value(item, media_type))
                        .filter(|item| year.is_none_or(|wanted| media_year(item) == Some(wanted)))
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
        let youtube_search_url = youtube_search_url(&format!(
            "{} {} official trailer",
            title,
            year.map(|y| y.to_string()).unwrap_or_default()
        ));
        let fallback = json!({
            "found": false,
            "embedUrl": null,
            "youtubeSearchUrl": youtube_search_url.clone(),
            "trailerTitle": format!("{title} - Official Trailer"),
            "isSearchFallback": true,
        });
        let wanted_type = match media_type.map(str::trim) {
            None => None,
            Some("tv") => Some("tv"),
            Some("movie") => Some("movie"),
            Some(_) => return fallback,
        };
        if year.is_some_and(|value| !(1000..=9999).contains(&value)) || self.api_key.is_none() {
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
        let clean_title = normalize_title(title);
        let exact_matches = results
            .iter()
            .filter(|item| {
                let name_matches = [item.get("title"), item.get("name")]
                    .into_iter()
                    .flatten()
                    .filter_map(Value::as_str)
                    .any(|name| normalize_title(name) == clean_title);
                let item_type = item.get("media_type").and_then(Value::as_str);
                let type_matches = match item_type {
                    Some("movie" | "tv") => {
                        wanted_type.is_none_or(|wanted| item_type == Some(wanted))
                    }
                    _ => false,
                };
                name_matches
                    && type_matches
                    && year.is_none_or(|wanted| media_year(item) == Some(wanted))
            })
            .collect::<Vec<_>>();
        if exact_matches.len() != 1 {
            return fallback;
        }
        let best = exact_matches[0];
        // A synthetic local ID is not a TMDb ID and must not be sent to TMDb.
        let Some(media_id) = trailer_media_id(best) else {
            return fallback;
        };
        let media_type = match best.get("media_type").and_then(Value::as_str) {
            Some("tv") => "tv",
            Some("movie") => "movie",
            _ => return fallback,
        };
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
                        .filter(|value| {
                            value.get("site").and_then(Value::as_str) == Some("YouTube")
                        })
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
                .and_then(|value| valid_youtube_key(value))
                .map(|key| {
                    json!({
                        "found": true,
                        "isSearchFallback": false,
                        "key": key,
                        "embedUrl": format!("https://www.youtube-nocookie.com/embed/{key}?autoplay=1&rel=0"),
                        "youtubeSearchUrl": youtube_search_url,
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
                    .filter_map(|item| remote_media_value(item, media_type))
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
    let lower = title.media_type.trim().to_ascii_lowercase();
    if lower.contains("tv") || lower.contains("series") || lower.contains("episode") {
        "tv"
    } else if lower.contains("movie") || lower.contains("film") || lower.contains("video") {
        "movie"
    } else {
        "unknown"
    }
}

fn synthetic_local_id(title: &MetadataTitle) -> i64 {
    // Match lib/tmdb.ts exactly so web and desktop history share an identity.
    // This is only a local UI key, never a remote TMDb identifier.
    let source = if !title.imdb_id.is_empty() {
        title.imdb_id.as_str()
    } else if !title.title.is_empty() {
        title.title.as_str()
    } else {
        "unknown"
    };
    let mut hash = 0i64;
    for unit in source.encode_utf16() {
        hash = (hash * 31 + i64::from(unit)) % 2_000_000_000;
    }
    -(hash + 1)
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
    if let Some(year) = title.year.filter(|year| (1000..=9999).contains(year)) {
        // Keep only the known year and a known media kind; do not invent a
        // movie release date for an unknown record.
        let date_key = match media_type {
            "tv" => Some("first_air_date"),
            "movie" => Some("release_date"),
            _ => None,
        };
        if let Some(date_key) = date_key {
            object.insert(date_key.to_string(), json!(year.to_string()));
        }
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
        assert_eq!(synthetic_local_id(&title), -110_632_883);

        let unknown = MetadataTitle {
            title: "Unknown Kind".to_string(),
            media_type: String::new(),
            year: Some(2024),
            ..MetadataTitle::default()
        };
        let value = local_to_value(&unknown);
        assert_eq!(
            value.get("media_type").and_then(Value::as_str),
            Some("unknown")
        );
        assert!(value.get("release_date").is_none());
        assert!(value.get("first_air_date").is_none());
    }

    #[test]
    fn remote_values_are_validated_and_dates_are_strict() {
        assert_eq!(parse_media_year("2024-02-29"), Some(2024));
        assert_eq!(parse_media_year("2023-02-29"), None);
        assert_eq!(parse_media_year("2024junk"), None);
        let valid = json!({
            "id": 1,
            "media_type": "movie",
            "title": "Valid Movie",
            "release_date": "2024-02-29",
            "vote_average": 7.2,
            "unexpected": "discard me"
        });
        let value = remote_media_value(&valid, Some("movie")).unwrap();
        assert_eq!(media_year(&value), Some(2024));
        assert!(value.get("unexpected").is_none());
        assert!(remote_media_value(
            &json!({
                "id": "2", "media_type": "movie", "title": "Bad ID"
            }),
            Some("movie")
        )
        .is_none());
        assert!(remote_media_value(
            &json!({
                "id": 3, "media_type": "movie", "title": 42
            }),
            Some("movie")
        )
        .is_none());
        assert!(remote_media_value(
            &json!({
                "id": 4, "media_type": "tv", "name": "Wrong type"
            }),
            Some("movie")
        )
        .is_none());
        assert!(remote_media_value(
            &json!({
                "id": 5, "media_type": "movie", "title": "Bad date",
                "release_date": "2024junk"
            }),
            Some("movie")
        )
        .is_none());
    }

    #[test]
    fn trailer_ids_and_keys_are_fail_closed() {
        assert_eq!(
            trailer_media_id(&json!({"id": -110_632_883, "isLocal": true})),
            None
        );
        assert_eq!(
            trailer_media_id(&json!({"id": 123, "isLocal": true})),
            None,
            "even a malformed positive local UI ID is not remote evidence"
        );
        assert_eq!(
            trailer_media_id(&json!({"id": -5, "isLocal": true, "tmdbId": 555})),
            Some(555)
        );
        assert_eq!(trailer_media_id(&json!({"id": 42})), Some(42));
        assert_eq!(trailer_media_id(&json!({"id": 42, "tmdbId": 43})), Some(43));
        assert_eq!(
            trailer_media_id(&json!({"id": 9_007_199_254_740_992u64})),
            None
        );

        assert_eq!(
            valid_youtube_key(&json!({"key": "abc_123-XYZ"})),
            Some("abc_123-XYZ")
        );
        assert_eq!(valid_youtube_key(&json!({"key": "abc?detour"})), None);
        assert_eq!(valid_youtube_key(&json!({"key": ""})), None);
        assert_eq!(valid_youtube_key(&json!({"key": 42})), None);
    }

    #[test]
    fn image_helpers_accept_existing_urls() {
        assert_eq!(
            poster_url("https://example.test/poster.jpg"),
            "https://example.test/poster.jpg"
        );
        assert_eq!(poster_url(""), "");
    }
}
