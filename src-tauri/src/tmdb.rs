#![cfg_attr(test, allow(dead_code))]

use std::collections::HashMap;
use std::sync::Mutex;
use std::time::{Duration, Instant};

use reqwest::Url;
use serde_json::{json, Value};

const TMDB_BASE_URL: &str = "https://api.themoviedb.org/3";
const TMDB_IMAGE_BASE: &str = "https://image.tmdb.org/t/p";
const DEFAULT_API_KEY: &str = "ef87cc03f2c3ac00e1a1f5d3c1df20bf";
const CACHE_TTL: Duration = Duration::from_secs(30 * 60);

pub struct Tmdb {
    client: reqwest::Client,
    api_key: String,
    search_cache: Mutex<HashMap<String, (Instant, Vec<Value>)>>,
    trailer_cache: Mutex<HashMap<String, (Instant, Value)>>,
}

impl Tmdb {
    pub fn new(client: reqwest::Client) -> Self {
        let api_key = std::env::var("TMDB_API_KEY")
            .or_else(|_| std::env::var("NEXT_PUBLIC_TMDB_API_KEY"))
            .unwrap_or_else(|_| DEFAULT_API_KEY.to_string());
        Self {
            client,
            api_key,
            search_cache: Mutex::new(HashMap::new()),
            trailer_cache: Mutex::new(HashMap::new()),
        }
    }

    fn endpoint(&self, path: &str, query: &[(&str, &str)]) -> Option<Url> {
        let mut url = Url::parse(&format!("{TMDB_BASE_URL}{path}")).ok()?;
        {
            let mut pairs = url.query_pairs_mut();
            pairs.append_pair("api_key", &self.api_key);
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

    /// Cached TMDb multi search. Returns movie and tv items only.
    pub async fn search_multi(&self, query: &str) -> Vec<Value> {
        let clean_q = query.trim().to_lowercase();
        if clean_q.is_empty() {
            return Vec::new();
        }

        {
            let mut cache = self.search_cache.lock().unwrap_or_else(|e| e.into_inner());
            if let Some((at, results)) = cache.get(&clean_q) {
                if at.elapsed() < CACHE_TTL {
                    return results.clone();
                }
                cache.remove(&clean_q);
            }
        }

        let Some(url) = self.endpoint("/search/multi", &[("query", query), ("page", "1")]) else {
            return Vec::new();
        };
        let Ok(data) = self.get_json(url).await else {
            return Vec::new();
        };
        let results: Vec<Value> = data
            .get("results")
            .and_then(Value::as_array)
            .map(|items| {
                items
                    .iter()
                    .filter(|item| {
                        matches!(
                            item.get("media_type").and_then(Value::as_str),
                            Some("movie") | Some("tv")
                        )
                    })
                    .cloned()
                    .collect()
            })
            .unwrap_or_default();

        let mut cache = self.search_cache.lock().unwrap_or_else(|e| e.into_inner());
        if cache.len() >= 500 {
            cache.clear();
        }
        cache.insert(clean_q, (Instant::now(), results.clone()));
        results
    }

    /// Finds the official YouTube trailer for a title.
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
        });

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

        let Some(search_url) = self.endpoint("/search/multi", &[("query", title), ("page", "1")])
        else {
            return fallback;
        };
        let Ok(search_data) = self.get_json(search_url).await else {
            return fallback;
        };
        let media: Vec<&Value> = search_data
            .get("results")
            .and_then(Value::as_array)
            .map(|items| {
                items
                    .iter()
                    .filter(|item| {
                        let kind = item.get("media_type").and_then(Value::as_str);
                        matches!(kind, Some("movie") | Some("tv"))
                            && wanted_type.is_none_or(|wanted| kind == Some(wanted))
                    })
                    .collect()
            })
            .unwrap_or_default();
        if media.is_empty() {
            return fallback;
        }

        let best = media
            .iter()
            .find(|item| {
                let date = item
                    .get("release_date")
                    .or_else(|| item.get("first_air_date"))
                    .and_then(Value::as_str);
                match (year, date) {
                    (Some(y), Some(d)) => d.starts_with(&y.to_string()),
                    _ => false,
                }
            })
            .copied()
            .unwrap_or(media[0]);
        let media_id = best.get("id").and_then(Value::as_i64).unwrap_or(0);
        let media_type = if best.get("media_type").and_then(Value::as_str) == Some("tv") {
            "tv"
        } else {
            "movie"
        };

        let videos_url = self.endpoint(&format!("/{media_type}/{media_id}/videos"), &[]);
        let payload = if let Some(url) = videos_url {
            if let Ok(videos_data) = self.get_json(url).await {
                let videos: Vec<&Value> = videos_data
                    .get("results")
                    .and_then(Value::as_array)
                    .map(|items| {
                        items
                            .iter()
                            .filter(|v| v.get("site").and_then(Value::as_str) == Some("YouTube"))
                            .collect()
                    })
                    .unwrap_or_default();
                videos
                    .iter()
                    .find(|v| v.get("type").and_then(Value::as_str) == Some("Trailer") && v.get("official").and_then(Value::as_bool) == Some(true))
                    .or_else(|| videos.iter().find(|v| v.get("type").and_then(Value::as_str) == Some("Trailer")))
                    .or_else(|| videos.iter().find(|v| v.get("type").and_then(Value::as_str) == Some("Teaser")))
                    .or_else(|| videos.first())
                    .and_then(|v| v.get("key").and_then(Value::as_str))
                    .filter(|key| !key.is_empty())
                    .map(|key| {
                        json!({
                            "found": true,
                            "isSearchFallback": false,
                            "key": key,
                            "embedUrl": format!("https://www.youtube-nocookie.com/embed/{key}?autoplay=1&rel=0"),
                            "youtubeUrl": format!("https://www.youtube.com/watch?v={key}"),
                            "trailerTitle": videos
                                .iter()
                                .find(|v| v.get("key").and_then(Value::as_str) == Some(key))
                                .and_then(|v| v.get("name").and_then(Value::as_str))
                                .map(str::to_string)
                                .unwrap_or_else(|| format!("{title} - Official Trailer")),
                        })
                    })
            } else {
                None
            }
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

    /// TMDb list endpoints used by the catalog media routes.
    pub async fn list(&self, path: &str, media_type: Option<&str>) -> Result<Vec<Value>, String> {
        let url = self
            .endpoint(path, &[("page", "1")])
            .ok_or("Bad TMDb URL")?;
        let data = self.get_json(url).await?;
        let results: Vec<Value> = data
            .get("results")
            .and_then(Value::as_array)
            .map(|items| {
                items
                    .iter()
                    .map(|item| {
                        let mut item = item.clone();
                        if let (Some(obj), Some(kind)) = (item.as_object_mut(), media_type) {
                            obj.insert("media_type".to_string(), Value::String(kind.to_string()));
                        } else if let Some(obj) = item.as_object_mut() {
                            if !obj.contains_key("media_type") {
                                let kind = if obj.contains_key("first_air_date") {
                                    "tv"
                                } else {
                                    "movie"
                                };
                                obj.insert(
                                    "media_type".to_string(),
                                    Value::String(kind.to_string()),
                                );
                            }
                        }
                        item
                    })
                    .collect()
            })
            .unwrap_or_default();
        Ok(results)
    }
}

fn youtube_search_url(query: &str) -> String {
    let mut url = Url::parse("https://www.youtube.com/results").expect("static URL");
    url.query_pairs_mut().append_pair("search_query", query);
    url.to_string()
}

pub fn poster_url(path: &str) -> String {
    format!("{TMDB_IMAGE_BASE}/w500{path}")
}

pub fn backdrop_url(path: &str) -> String {
    format!("{TMDB_IMAGE_BASE}/w1280{path}")
}
