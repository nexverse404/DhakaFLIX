#![cfg_attr(test, allow(dead_code))]

use std::collections::{HashMap, HashSet};
use std::fs;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock};

use base64::Engine;
use percent_encoding::percent_decode_str;
use reqwest::Url;
use serde_json::{json, Map, Value};

use crate::tmdb::{backdrop_url, poster_url, Tmdb};
use dhakaflix_core::media::{classify_media, detect_quality, MediaKind};

const ALL_HOME_CATEGORIES: [(&str, &str); 15] = [
    ("movies1080p", "Latest 1080p Releases"),
    ("tvSeries", "Popular TV & Web Series"),
    ("koreanTv", "Korean TV & Web Series"),
    ("cartoonTv", "Anime & Cartoon TV Series"),
    ("hindi", "Hindi & Bollywood"),
    ("imdb250", "IMDb Top 250"),
    ("documentary", "Documentaries & Docuseries"),
    ("southDubbed", "South Hindi Dubbed"),
    ("southMovies", "South Indian Movies"),
    ("kolkata", "Kolkata Bangla"),
    ("animation1080p", "Animation (1080p)"),
    ("foreign", "Foreign Language Cinema"),
    ("movies720p", "English Movies (720p)"),
    ("animation", "Animation Classics"),
    ("movies3D", "3D Movies"),
];

const PRIORITY_SEARCH_SECTIONS: [&str; 11] = [
    "tvSeries",
    "koreanTv",
    "cartoonTv",
    "movies1080p",
    "hindi",
    "imdb250",
    "southDubbed",
    "animation1080p",
    "documentary",
    "foreign",
    "kolkata",
];

const PRIORITY_FIND_SECTIONS: [&str; 15] = [
    "tvSeries",
    "koreanTv",
    "cartoonTv",
    "movies1080p",
    "hindi",
    "imdb250",
    "documentary",
    "southDubbed",
    "southMovies",
    "kolkata",
    "animation1080p",
    "foreign",
    "movies720p",
    "animation",
    "movies3D",
];

const PRIORITY_STREAM_CATEGORIES: [&str; 6] = [
    "movies1080p",
    "hindi",
    "movies720p",
    "foreign",
    "southDubbed",
    "animation1080p",
];

struct SearchEntry {
    combined: String,
    title_lower: String,
    poster_ok: bool,
}

struct CategoryData {
    value: Option<Arc<Value>>,
    entries: Vec<SearchEntry>,
}

// Keep only a small amount of parsed catalog data in memory.
const CATALOG_CACHE_BUDGET_BYTES: usize = 48 * 1024 * 1024;
const DETAIL_CACHE_BUDGET_BYTES: usize = 24 * 1024 * 1024;
const DETAIL_CACHE_MAX_ENTRIES: usize = 64;
// Existing catalogs are below 17 MiB per file and 52 MiB across all TV
// shards. These limits leave headroom without allowing a corrupt gzip/file
// to allocate without bound.
const MAX_CATALOG_FILE_BYTES: usize = 32 * 1024 * 1024;
const MAX_CATALOG_TOTAL_BYTES: usize = 128 * 1024 * 1024;

struct CacheEntry {
    data: Arc<CategoryData>,
    size: usize,
    used_at: u64,
}

#[derive(Default)]
struct CatalogCache {
    entries: HashMap<String, CacheEntry>,
    total_size: usize,
    clock: u64,
}

struct DetailEntry {
    data: Arc<Value>,
    size: usize,
    used_at: u64,
}

#[derive(Default)]
struct DetailCache {
    entries: HashMap<String, DetailEntry>,
    total_size: usize,
    clock: u64,
}

pub enum LookupResult {
    Found(Value),
    Synthesize { id: String, url: String },
    NotFound,
}

pub struct Catalog {
    dir: PathBuf,
    cache: Mutex<CatalogCache>,
    details: Mutex<DetailCache>,
    home_slot: OnceLock<Option<Arc<Value>>>,
}

impl Catalog {
    pub fn new(web_dir: &Path) -> Self {
        let candidates = [
            web_dir.join("catalog"),
            web_dir.join("public").join("catalog"),
            web_dir.join("data").join("catalog"),
        ];
        let dir = candidates
            .into_iter()
            .find(|path| path.is_dir())
            .unwrap_or_else(|| web_dir.join("catalog"));
        Self {
            dir,
            cache: Mutex::new(CatalogCache::default()),
            details: Mutex::new(DetailCache::default()),
            home_slot: OnceLock::new(),
        }
    }

    fn get_or_load_data(&self, key: &str) -> Arc<CategoryData> {
        {
            let mut cache = self.cache.lock().unwrap_or_else(|e| e.into_inner());
            cache.clock = cache.clock.wrapping_add(1);
            let now = cache.clock;
            if let Some(entry) = cache.entries.get_mut(key) {
                entry.used_at = now;
                return entry.data.clone();
            }
        }

        // Read and parse without the lock so other catalog requests can run.
        let (value, raw_size) = self.load_category_file(key);
        let entries = value
            .as_deref()
            .map(build_search_entries)
            .unwrap_or_default();
        let data = Arc::new(CategoryData { value, entries });

        if raw_size <= CATALOG_CACHE_BUDGET_BYTES {
            let mut cache = self.cache.lock().unwrap_or_else(|e| e.into_inner());
            cache.clock = cache.clock.wrapping_add(1);
            let now = cache.clock;
            if let Some(entry) = cache.entries.get_mut(key) {
                entry.used_at = now;
                return entry.data.clone();
            }
            while cache.total_size + raw_size > CATALOG_CACHE_BUDGET_BYTES {
                let oldest = cache
                    .entries
                    .iter()
                    .min_by_key(|(_, entry)| entry.used_at)
                    .map(|(old_key, _)| old_key.clone());
                let Some(old_key) = oldest else {
                    break;
                };
                if let Some(old) = cache.entries.remove(&old_key) {
                    cache.total_size = cache.total_size.saturating_sub(old.size);
                }
            }
            cache.total_size += raw_size;
            cache.entries.insert(
                key.to_string(),
                CacheEntry {
                    data: data.clone(),
                    size: raw_size,
                    used_at: now,
                },
            );
        }
        data
    }

    fn get_or_load(&self, key: &str) -> Option<Arc<Value>> {
        self.get_or_load_data(key).value.clone()
    }

    fn load_category_file(&self, key: &str) -> (Option<Arc<Value>>, usize) {
        if !is_valid_category_key(key) {
            return (None, 0);
        }
        for name in [format!("{key}.json"), format!("{key}.json.gz")] {
            let path = self.dir.join(name);
            if let Some(raw) = read_catalog_bytes(&path) {
                if let Ok(data) = serde_json::from_slice::<Value>(&raw) {
                    return (Some(Arc::new(data)), raw.len());
                }
            }
        }

        let Ok(entries) = fs::read_dir(&self.dir) else {
            return (None, 0);
        };
        let prefix = format!("{key}-part");
        let mut shards: Vec<(u32, PathBuf)> = Vec::new();
        for entry in entries.flatten() {
            let name = entry.file_name().to_string_lossy().to_string();
            if !name.starts_with(&prefix) {
                continue;
            }
            let suffix_len = if name.ends_with(".json.gz") {
                8
            } else if name.ends_with(".json") {
                5
            } else {
                continue;
            };
            let middle = &name[prefix.len()..name.len() - suffix_len];
            if let Ok(part) = middle.parse::<u32>() {
                if part > 0 {
                    shards.push((part, entry.path()));
                }
            }
        }
        if shards.is_empty() {
            return (None, 0);
        }
        shards.sort_by_key(|(part, _)| *part);

        // A missing or malformed shard must not silently produce a partial
        // catalog. Require the complete, contiguous sequence starting at 1.
        for (index, (part, _)) in shards.iter().enumerate() {
            if *part != index as u32 + 1 {
                return (None, 0);
            }
        }

        let mut base: Option<Map<String, Value>> = None;
        let mut items: Vec<Value> = Vec::new();
        let mut total_bytes = 0usize;
        for (_, path) in &shards {
            let Some(raw) = read_catalog_bytes(path) else {
                return (None, 0);
            };
            total_bytes = total_bytes.saturating_add(raw.len());
            if total_bytes > MAX_CATALOG_TOTAL_BYTES {
                return (None, 0);
            }
            let Ok(mut part) = serde_json::from_slice::<Value>(&raw) else {
                return (None, 0);
            };
            let Some(obj) = part.as_object_mut() else {
                return (None, 0);
            };
            let part_items = match obj.remove("items") {
                Some(Value::Array(arr)) => arr,
                _ => return (None, 0),
            };
            if base.is_none() {
                base = Some(obj.clone());
            }
            items.extend(part_items);
        }

        let mut obj = base.unwrap_or_default();
        let total = items.len();
        obj.insert("items".to_string(), Value::Array(items));
        obj.insert("total".to_string(), json!(total));
        (Some(Arc::new(Value::Object(obj))), total_bytes)
    }

    pub fn get_category(&self, key: &str) -> Option<Arc<Value>> {
        if !is_valid_category_key(key) {
            return None;
        }
        // A missing category must remain missing. Substituting another
        // category silently mislabels titles and can expose unrelated media.
        self.get_or_load(key)
    }

    pub fn get_home(&self) -> Option<Arc<Value>> {
        self.home_slot.get_or_init(|| self.load_home()).clone()
    }

    fn load_home(&self) -> Option<Arc<Value>> {
        if let Some(raw) = read_catalog_bytes(&self.dir.join("home.json")) {
            if let Ok(data) = serde_json::from_slice::<Value>(&raw) {
                let section_count = data
                    .get("sections")
                    .and_then(Value::as_array)
                    .map(Vec::len)
                    .unwrap_or(0);
                if section_count >= 10 {
                    return Some(Arc::new(data));
                }
            }
        }

        let mut sections: Vec<Value> = Vec::new();
        for (id, title) in ALL_HOME_CATEGORIES {
            let Some(cat) = self.get_category(id) else {
                continue;
            };
            let Some(items) = cat.get("items").and_then(Value::as_array) else {
                continue;
            };
            if items.is_empty() {
                continue;
            }
            let total = items.len();
            let top: Vec<Value> = items.iter().take(24).cloned().collect();
            sections.push(json!({
                "id": id,
                "title": title,
                "total": total,
                "items": top,
            }));
        }

        if sections.is_empty() {
            return None;
        }

        let first_items: Vec<Value> = sections
            .first()
            .and_then(|section| section.get("items"))
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();
        let with_backdrop: Vec<Value> = first_items
            .iter()
            .filter(|item| !as_str(item, "backdrop").is_empty())
            .cloned()
            .collect();
        let spotlight_source = if with_backdrop.len() >= 3 {
            with_backdrop
        } else {
            first_items
        };
        let spotlight: Vec<Value> = spotlight_source.into_iter().take(5).collect();

        Some(Arc::new(json!({
            "updatedAt": "",
            "spotlight": spotlight,
            "sections": sections,
        })))
    }

    pub fn search(&self, query: &str, max_results: usize) -> Vec<Value> {
        let clean_q = query.trim().to_lowercase();
        if clean_q.is_empty() {
            return Vec::new();
        }
        let tokens: Vec<&str> = clean_q
            .split_whitespace()
            .filter(|t| !t.is_empty())
            .collect();
        let hard_limit = max_results * 2;
        let mut seen: HashSet<String> = HashSet::new();
        let mut results: Vec<(Value, String, bool)> = Vec::new();

        if let Some(home) = self.get_home() {
            if let Some(sections) = home.get("sections").and_then(Value::as_array) {
                'home: for section in sections {
                    let Some(items) = section.get("items").and_then(Value::as_array) else {
                        continue;
                    };
                    for item in items {
                        if results.len() >= hard_limit {
                            break 'home;
                        }
                        let title_lower = as_str(item, "title").to_lowercase();
                        let raw_lower = as_str(item, "rawName").to_lowercase();
                        let year = match item.get("year") {
                            Some(Value::String(s)) => s.clone(),
                            Some(Value::Number(n)) => n.to_string(),
                            _ => String::new(),
                        };
                        let combined = format!("{title_lower} {raw_lower} {year}");
                        if !text_matches(&combined, &clean_q, &tokens) {
                            continue;
                        }
                        if !seen.insert(item_key(item)) {
                            continue;
                        }
                        results.push((item.clone(), title_lower, has_real_poster(item)));
                    }
                }
            }
        }

        for cat_key in PRIORITY_SEARCH_SECTIONS {
            if results.len() >= hard_limit {
                break;
            }
            let data = self.get_or_load_data(cat_key);
            let Some(catalog) = data.value.as_deref() else {
                continue;
            };
            let Some(items) = catalog.get("items").and_then(Value::as_array) else {
                continue;
            };
            for (item, entry) in items.iter().zip(data.entries.iter()) {
                if results.len() >= hard_limit {
                    break;
                }
                if !text_matches(&entry.combined, &clean_q, &tokens) {
                    continue;
                }
                if !seen.insert(item_key(item)) {
                    continue;
                }
                results.push((item.clone(), entry.title_lower.clone(), entry.poster_ok));
            }
        }

        results.sort_by(|a, b| {
            let a_exact = a.1 == clean_q;
            let b_exact = b.1 == clean_q;
            if a_exact != b_exact {
                return b_exact.cmp(&a_exact);
            }
            let a_starts = a.1.starts_with(&clean_q);
            let b_starts = b.1.starts_with(&clean_q);
            if a_starts != b_starts {
                return b_starts.cmp(&a_starts);
            }
            b.2.cmp(&a.2)
        });
        results.truncate(max_results);
        results.into_iter().map(|(item, _, _)| item).collect()
    }

    pub async fn find_by_id(&self, raw_id: &str, tmdb: &Tmdb) -> Option<Value> {
        match self.find_local(raw_id) {
            LookupResult::Found(item) => Some(item),
            LookupResult::Synthesize { id, url } => synthesize_movie(&id, &url, tmdb).await,
            LookupResult::NotFound => None,
        }
    }

    /// Finds a catalog item without network calls. Safe to run on a blocking thread.
    pub fn find_local(&self, raw_id: &str) -> LookupResult {
        if raw_id.is_empty() {
            return LookupResult::NotFound;
        }
        let decoded_id = percent_decode_str(raw_id)
            .decode_utf8()
            .map(|s| s.trim().to_string())
            .unwrap_or_else(|_| raw_id.trim().to_string());
        let trimmed_raw = raw_id.trim();

        if let Some(home) = self.get_home() {
            if let Some(sections) = home.get("sections").and_then(Value::as_array) {
                for section in sections {
                    if let Some(items) = section.get("items").and_then(Value::as_array) {
                        for item in items {
                            let item_id = as_str(item, "id");
                            if item_id == decoded_id || item_id == trimmed_raw {
                                return LookupResult::Found(self.attach_details("", item.clone()));
                            }
                        }
                    }
                }
            }
        }

        let decoded_url = decode_base64_url(&decoded_id)
            .filter(|url| url.starts_with("http://") || url.starts_with("https://"))
            .unwrap_or_default();
        let norm_decoded_url = normalize_url(&decoded_url);

        for cat_key in PRIORITY_FIND_SECTIONS {
            let Some(catalog) = self.get_category(cat_key) else {
                continue;
            };
            let Some(items) = catalog.get("items").and_then(Value::as_array) else {
                continue;
            };
            for item in items {
                let item_id = as_str(item, "id");
                if item_id == decoded_id || item_id == trimmed_raw {
                    return LookupResult::Found(self.attach_details(cat_key, item.clone()));
                }
                if !norm_decoded_url.is_empty() {
                    let item_url = normalize_url(as_str(item, "serverUrl"));
                    if !item_url.is_empty() && item_url == norm_decoded_url {
                        return LookupResult::Found(self.attach_details(cat_key, item.clone()));
                    }
                }
            }
        }

        if !decoded_url.is_empty() {
            if let Some(item) = self.find_stream_item(&decoded_url) {
                return LookupResult::Found(item);
            }
            return LookupResult::Synthesize {
                id: decoded_id,
                url: decoded_url,
            };
        }
        LookupResult::NotFound
    }

    fn find_stream_item(&self, url: &str) -> Option<Value> {
        let norm_url = normalize_url(url);
        let lower = url.to_lowercase();
        let is_series = lower.contains("/tv-web-series/")
            || lower.contains("/tv%20series/")
            || lower.contains("/tv series/")
            || lower.contains("/anime")
            || lower.contains("/cartoon")
            || lower.contains("/season");

        if is_series {
            if let Some(item) = self.find_tv_series_item(Some(url), None) {
                return Some(item);
            }
        }

        if let Some(home) = self.get_home() {
            if let Some(sections) = home.get("sections").and_then(Value::as_array) {
                for section in sections {
                    if let Some(items) = section.get("items").and_then(Value::as_array) {
                        for item in items {
                            let item_url = normalize_url(as_str(item, "serverUrl"));
                            if !norm_url.is_empty() && !item_url.is_empty() && item_url == norm_url
                            {
                                return Some(item.clone());
                            }
                        }
                    }
                }
            }
        }

        for cat_key in PRIORITY_STREAM_CATEGORIES {
            let Some(catalog) = self.get_category(cat_key) else {
                continue;
            };
            let Some(items) = catalog.get("items").and_then(Value::as_array) else {
                continue;
            };
            for item in items {
                let item_url = normalize_url(as_str(item, "serverUrl"));
                if !norm_url.is_empty() && !item_url.is_empty() && item_url == norm_url {
                    return Some(self.attach_details(cat_key, item.clone()));
                }
            }
        }
        None
    }

    fn get_details_bucket(&self, key: &str, bucket: u8) -> Option<Arc<Value>> {
        let cache_key = format!("{key}/{bucket}");
        {
            let mut cache = self.details.lock().unwrap_or_else(|e| e.into_inner());
            cache.clock = cache.clock.wrapping_add(1);
            let now = cache.clock;
            if let Some(entry) = cache.entries.get_mut(&cache_key) {
                entry.used_at = now;
                return Some(entry.data.clone());
            }
        }

        let path = self.dir.join(format!("details-{key}-{bucket}.json.gz"));
        let raw = read_catalog_bytes(&path)?;
        let data = Arc::new(serde_json::from_slice::<Value>(&raw).ok()?);
        let size = raw.len();
        if size <= DETAIL_CACHE_BUDGET_BYTES {
            let mut cache = self.details.lock().unwrap_or_else(|e| e.into_inner());
            cache.clock = cache.clock.wrapping_add(1);
            let now = cache.clock;
            if let Some(entry) = cache.entries.get_mut(&cache_key) {
                entry.used_at = now;
                return Some(entry.data.clone());
            }
            while cache.total_size + size > DETAIL_CACHE_BUDGET_BYTES
                || cache.entries.len() >= DETAIL_CACHE_MAX_ENTRIES
            {
                let oldest = cache
                    .entries
                    .iter()
                    .min_by_key(|(_, entry)| entry.used_at)
                    .map(|(old_key, _)| old_key.clone());
                let Some(old_key) = oldest else {
                    break;
                };
                if let Some(old) = cache.entries.remove(&old_key) {
                    cache.total_size = cache.total_size.saturating_sub(old.size);
                }
            }
            cache.total_size += size;
            cache.entries.insert(
                cache_key,
                DetailEntry {
                    data: data.clone(),
                    size,
                    used_at: now,
                },
            );
        }
        Some(data)
    }

    /// Loads the episode list for a TV title from its small detail bucket.
    fn attach_details(&self, cat_key: &str, mut item: Value) -> Value {
        if item.get("seasons").is_some() || item.get("totalSeasons").is_none() {
            return item;
        }
        let id = as_str(&item, "id").to_string();
        if id.is_empty() {
            return item;
        }
        let bucket = detail_bucket(&id);
        let mut keys = Vec::new();
        if !cat_key.is_empty() {
            keys.push(cat_key);
        }
        for fallback in ["tvSeries", "koreanTv", "cartoonTv"] {
            if fallback != cat_key {
                keys.push(fallback);
            }
        }
        for key in keys {
            let Some(list) = self.get_details_bucket(key, bucket) else {
                continue;
            };
            let Some(entries) = list.as_array() else {
                continue;
            };
            if let Some(entry) = entries.iter().find(|entry| as_str(entry, "id") == id) {
                if let (Some(obj), Some(seasons)) = (item.as_object_mut(), entry.get("seasons")) {
                    obj.insert("seasons".to_string(), seasons.clone());
                }
                break;
            }
        }
        item
    }

    fn find_tv_series_item(&self, url: Option<&str>, title: Option<&str>) -> Option<Value> {
        let mut catalogs: Vec<(&str, Arc<Value>)> = Vec::new();
        for cat_key in ["tvSeries", "koreanTv", "cartoonTv"] {
            if let Some(cat) = self.get_category(cat_key) {
                catalogs.push((cat_key, cat));
            }
        }
        let norm_url = normalize_url(url.unwrap_or(""));
        let norm_title = clean_series_title(title.unwrap_or(""));

        if !norm_url.is_empty() {
            for (cat_key, catalog) in &catalogs {
                if let Some(items) = catalog.get("items").and_then(Value::as_array) {
                    for item in items {
                        let item_url = normalize_url(as_str(item, "serverUrl"));
                        if !item_url.is_empty() && item_url == norm_url {
                            return Some(self.attach_details(cat_key, item.clone()));
                        }
                    }
                }
            }
            for (cat_key, catalog) in &catalogs {
                if let Some(items) = catalog.get("items").and_then(Value::as_array) {
                    for item in items {
                        let item_url = normalize_url(as_str(item, "serverUrl"));
                        if !item_url.is_empty()
                            && (norm_url.contains(&item_url) || item_url.contains(&norm_url))
                        {
                            return Some(self.attach_details(cat_key, item.clone()));
                        }
                    }
                }
            }
        }

        if !norm_title.is_empty() {
            for (cat_key, catalog) in &catalogs {
                if let Some(items) = catalog.get("items").and_then(Value::as_array) {
                    for item in items {
                        if clean_series_title(as_str(item, "title")) == norm_title {
                            return Some(self.attach_details(cat_key, item.clone()));
                        }
                    }
                }
            }
            if norm_title.len() >= 3 {
                for (cat_key, catalog) in &catalogs {
                    if let Some(items) = catalog.get("items").and_then(Value::as_array) {
                        for item in items {
                            let item_title = clean_series_title(as_str(item, "title"));
                            if !item_title.is_empty()
                                && (item_title.contains(&norm_title)
                                    || norm_title.contains(&item_title))
                            {
                                return Some(self.attach_details(cat_key, item.clone()));
                            }
                        }
                    }
                }
            }
        }
        None
    }
}

fn read_catalog_bytes(path: &Path) -> Option<Vec<u8>> {
    let file = fs::File::open(path).ok()?;
    if file.metadata().ok()?.len() > MAX_CATALOG_FILE_BYTES as u64 {
        return None;
    }
    let mut raw = Vec::new();
    // take() enforces the limit even if the file grows after metadata().
    file.take(MAX_CATALOG_FILE_BYTES as u64 + 1)
        .read_to_end(&mut raw)
        .ok()?;
    if raw.len() > MAX_CATALOG_FILE_BYTES {
        return None;
    }
    if path.extension().and_then(|ext| ext.to_str()) == Some("gz") {
        let mut out = Vec::new();
        flate2::read::GzDecoder::new(&raw[..])
            .take(MAX_CATALOG_FILE_BYTES as u64 + 1)
            .read_to_end(&mut out)
            .ok()?;
        if out.len() > MAX_CATALOG_FILE_BYTES {
            return None;
        }
        Some(out)
    } else {
        Some(raw)
    }
}

pub fn is_valid_category_key(key: &str) -> bool {
    !key.is_empty()
        && key.len() <= 64
        && key
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'_' || byte == b'-')
}

pub fn section_defaults(key: &str) -> (&'static str, &'static str) {
    match key {
        "movies1080p" => ("English Movies -1080p", "Server 14"),
        "movies720p" => ("English Movies", "Server 7"),
        "hindi" => ("Hindi Movies", "Server 14"),
        "southMovies" => ("South Indian Movies", "Server 14"),
        "southDubbed" => ("South-Movie Hindi Dubbed", "Server 14"),
        "kolkata" => ("Kolkata Bangla Movies", "Server 7"),
        "animation" => ("Animation Movies", "Server 14"),
        "animation1080p" => ("Animation Movies -1080p", "Server 14"),
        "foreign" => ("Foreign Language Movies", "Server 7"),
        "imdb250" => ("IMDb Top-250 Movies", "Server 14"),
        "movies3D" => ("3D Movies", "Server 7"),
        "tvSeries" => ("TV & Web Series", "Server 12"),
        "tvSeriesSZ" => ("TV & Web Series (S-Z)", "Server 12"),
        "koreanTv" => ("Korean TV & Web Series", "Server 14"),
        "cartoonTv" => ("Anime & Cartoon TV Series", "Server 10"),
        "documentary" => ("Documentaries", "Server 10"),
        "wwe" => ("WWE & AEW Wrestling", "Server 10"),
        _ => ("English Movies -1080p", "Server 14"),
    }
}

fn as_str<'a>(value: &'a Value, key: &str) -> &'a str {
    value.get(key).and_then(Value::as_str).unwrap_or("")
}

fn has_real_poster(item: &Value) -> bool {
    let poster = as_str(item, "poster");
    !poster.is_empty() && !poster.ends_with("a_AL_.jpg")
}

fn detail_bucket(id: &str) -> u8 {
    id.bytes().fold(0u8, |sum, byte| sum.wrapping_add(byte)) % 16
}

fn normalize_url(url: &str) -> String {
    url.trim().trim_end_matches('/').to_lowercase()
}

fn item_key(item: &Value) -> String {
    let id = as_str(item, "id");
    if !id.is_empty() {
        return id.to_string();
    }
    as_str(item, "serverUrl").to_string()
}

fn build_search_entries(catalog: &Value) -> Vec<SearchEntry> {
    catalog
        .get("items")
        .and_then(Value::as_array)
        .map(|items| {
            items
                .iter()
                .map(|item| {
                    let title_lower = as_str(item, "title").to_lowercase();
                    let raw_lower = as_str(item, "rawName").to_lowercase();
                    let year = match item.get("year") {
                        Some(Value::String(s)) => s.clone(),
                        Some(Value::Number(n)) => n.to_string(),
                        _ => String::new(),
                    };
                    SearchEntry {
                        combined: format!("{title_lower} {raw_lower} {year}"),
                        title_lower,
                        poster_ok: has_real_poster(item),
                    }
                })
                .collect()
        })
        .unwrap_or_default()
}

fn text_matches(combined: &str, clean_q: &str, tokens: &[&str]) -> bool {
    if combined.contains(clean_q) {
        return true;
    }
    tokens.iter().all(|token| combined.contains(token))
}

fn decode_base64_url(value: &str) -> Option<String> {
    let trimmed = value.trim();
    let bytes = base64::engine::general_purpose::URL_SAFE_NO_PAD
        .decode(trimmed)
        .or_else(|_| base64::engine::general_purpose::URL_SAFE.decode(trimmed))
        .or_else(|_| base64::engine::general_purpose::STANDARD_NO_PAD.decode(trimmed))
        .or_else(|_| base64::engine::general_purpose::STANDARD.decode(trimmed))
        .ok()?;
    String::from_utf8(bytes).ok()
}

fn clean_series_title(value: &str) -> String {
    let mut cleaned = value.to_lowercase();
    for token in [
        "tv mini series",
        "tv series",
        "1080p",
        "720p",
        "2160p",
        "4k",
    ] {
        cleaned = cleaned.replace(token, " ");
    }
    let cleaned: String = cleaned
        .chars()
        .filter(|c| !matches!(c, '(' | ')' | '[' | ']'))
        .collect();
    cleaned.split_whitespace().collect::<Vec<_>>().join(" ")
}

fn parse_folder_info(folder_name: &str) -> (String, Option<i32>, String) {
    let chars: Vec<char> = folder_name.chars().collect();
    let mut year_match: Option<(usize, usize, i32)> = None;
    let mut i = 0;
    while i + 4 <= chars.len() {
        let candidate: String = chars[i..i + 4].iter().collect();
        let starts_ok = i == 0 || !chars[i - 1].is_ascii_digit();
        let ends_ok = i + 4 == chars.len() || !chars[i + 4].is_ascii_digit();
        if starts_ok
            && ends_ok
            && candidate.chars().all(|c| c.is_ascii_digit())
            && (candidate.starts_with("19") || candidate.starts_with("20"))
        {
            if let Ok(year) = candidate.parse::<i32>() {
                year_match = Some((i, i + 4, year));
                break;
            }
        }
        i += 1;
    }

    let mut title_part = if let Some((start, _, _)) = year_match {
        chars[..start].iter().collect::<String>()
    } else {
        let lower = folder_name.to_ascii_lowercase();
        let quality_pos = ["1080p", "720p", "2160p", "4k", "bluray", "webrip", "web-dl"]
            .iter()
            .filter_map(|token| lower.rfind(token))
            .min();
        match quality_pos {
            Some(pos) if pos > 0 => folder_name[..pos].to_string(),
            _ => folder_name.to_string(),
        }
    };
    title_part = title_part
        .replace(['.', '_'], " ")
        .replace(['(', '[', '{'], " ")
        .replace([')', ']', '}'], " ");
    let separators = [' ', '-', ':', ','];
    title_part = title_part
        .trim_matches(|c: char| separators.contains(&c) || c.is_whitespace())
        .to_string();
    let title = title_part.split_whitespace().collect::<Vec<_>>().join(" ");
    let title = if title.is_empty() {
        folder_name.to_string()
    } else {
        title
    };

    // Resolution and release year are evidence, not defaults. In particular,
    // DS4K/RM4K are release-group tags and must not become 4K resolution.
    let quality = detect_quality(folder_name, "", "").label;

    (
        title,
        year_match.map(|(_, _, y)| y),
        quality,
    )
}

fn host_to_server(url: &str) -> &'static str {
    if url.contains("172.16.50.14") {
        "Server 14"
    } else if url.contains("172.16.50.7") {
        "Server 7"
    } else if url.contains("172.16.50.12") {
        "Server 12"
    } else if url.contains("172.16.50.10") {
        "Server 10"
    } else if url.contains("172.16.50.8") {
        "Server 8"
    } else {
        "Server 14"
    }
}

pub async fn synthesize_movie(id: &str, decoded_url: &str, tmdb: &Tmdb) -> Option<Value> {
    let url = Url::parse(decoded_url).ok()?;
    let last_segment = url.path_segments()?.rfind(|s| !s.is_empty())?;
    let raw_name = percent_decode_str(last_segment)
        .decode_utf8_lossy()
        .to_string();
    let (parsed_title, parsed_year, parsed_quality) = parse_folder_info(&raw_name);

    let media_kind = classify_media("", decoded_url, &raw_name, false);
    let is_series = media_kind == MediaKind::Series;

    // Local snapshot lookup is performed by Tmdb::search_multi. With no
    // configured key it returns local results only and never calls TMDb.
    let tmdb_results = tmdb
        .search_multi_for(
            &parsed_title,
            parsed_year.map(i64::from),
            if is_series { Some("tv") } else { Some("movie") },
        )
        .await;
    let best = tmdb_results.first();

    let title = best
        .and_then(|item| {
            let t = as_str(item, "title");
            if !t.is_empty() {
                Some(t)
            } else {
                let n = as_str(item, "name");
                if !n.is_empty() {
                    Some(n)
                } else {
                    None
                }
            }
        })
        .unwrap_or(&parsed_title)
        .to_string();
    let year = best
        .and_then(|item| {
            let date = item
                .get("release_date")
                .or_else(|| item.get("first_air_date"))
                .and_then(Value::as_str)?;
            date.get(..4)?.parse::<i32>().ok()
        })
        .or(parsed_year);
    let poster_path = best.map(|item| as_str(item, "poster_path")).unwrap_or("");
    let poster = if !poster_path.is_empty() {
        poster_url(poster_path)
    } else {
        String::new()
    };
    let backdrop_path = best.map(|item| as_str(item, "backdrop_path")).unwrap_or("");
    let overview = best
        .map(|item| as_str(item, "overview"))
        .unwrap_or("")
        .to_string();
    let rating = best.and_then(|item| item.get("vote_average").and_then(Value::as_f64));

    let mut obj = Map::new();
    obj.insert("id".to_string(), json!(id));
    obj.insert("title".to_string(), json!(title));
    obj.insert("rawName".to_string(), json!(raw_name));
    obj.insert(
        "year".to_string(),
        year.map(|value| json!(value)).unwrap_or(Value::Null),
    );
    obj.insert("quality".to_string(), json!(parsed_quality));
    obj.insert("serverUrl".to_string(), json!(decoded_url));
    obj.insert(
        "sourceServer".to_string(),
        json!(host_to_server(decoded_url)),
    );
    obj.insert(
        "category".to_string(),
        json!(match media_kind {
            MediaKind::Series => "TV & Web Series",
            MediaKind::Movie => "Movies",
            MediaKind::Unknown => "Unknown",
        }),
    );
    obj.insert("poster".to_string(), json!(poster));
    if !backdrop_path.is_empty() {
        obj.insert("backdrop".to_string(), json!(backdrop_url(backdrop_path)));
    }
    obj.insert("overview".to_string(), json!(overview));
    if let Some(rating) = rating {
        obj.insert("rating".to_string(), json!(rating));
    }
    obj.insert(
        "modifiedDate".to_string(),
        json!(year.map(|value| value.to_string()).unwrap_or_else(|| "Unknown".to_string())),
    );
    Some(Value::Object(obj))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_folder_title_year_and_quality() {
        let (title, year, quality) = parse_folder_info("Inception (2010) 1080p Dual Audio");
        assert_eq!(title, "Inception");
        assert_eq!(year, Some(2010));
        assert_eq!(quality, "1080p Dual Audio");

        let (_, unknown_year, unknown_quality) = parse_folder_info("Movie.DS4K.mkv");
        assert_eq!(unknown_year, None);
        assert_eq!(unknown_quality, "Unknown");
        let (_, _, ds4k_quality) = parse_folder_info("Movie.720p.DS4K.mkv");
        assert_eq!(ds4k_quality, "720p");
    }

    #[test]
    fn decodes_base64url_ids() {
        assert_eq!(
            decode_base64_url("aHR0cDovLzE3Mi4xNi41MC4xNC94"),
            Some("http://172.16.50.14/x".to_string())
        );
    }

    #[test]
    fn validates_category_keys() {
        assert!(is_valid_category_key("movies1080p"));
        assert!(is_valid_category_key("tvSeries-part1"));
        assert!(!is_valid_category_key(""));
        assert!(!is_valid_category_key("../etc/passwd"));
        assert!(!is_valid_category_key("movies/../../x"));
        assert!(!is_valid_category_key("movies.json"));
    }

    #[test]
    fn detail_bucket_uses_utf8_byte_sum() {
        assert_eq!(detail_bucket("abc"), 6);
        assert_eq!(detail_bucket("é"), (0xc3u16 + 0xa9u16) as u8 % 16);
    }
}
