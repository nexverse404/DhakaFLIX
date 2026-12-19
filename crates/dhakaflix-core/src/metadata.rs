//! Local, quota-free metadata snapshots.
//!
//! The optional importer streams IMDb's official gzipped TSV files and keeps
//! only records matching titles in the DhakaFLIX catalog. Source datasets are
//! never committed. IMDb's non-commercial license applies to derived fields;
//! see https://www.imdb.com/interfaces/ before use or redistribution.

use std::collections::{HashMap, HashSet};
use std::fs::{self, File};
use std::io::{self, BufRead, BufReader, Read, Write};
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

use flate2::read::GzDecoder;
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::media::{classify_media, MediaKind};

pub const IMDB_LICENSE: &str =
    "IMDb Non-Commercial Datasets: personal and non-commercial use only; verify https://www.imdb.com/interfaces/";

const MAX_CATALOG_JSON_BYTES: usize = 32 * 1024 * 1024;
const MAX_METADATA_SNAPSHOT_BYTES: usize = 64 * 1024 * 1024;

fn read_json_bytes(path: &Path, maximum: usize) -> io::Result<Vec<u8>> {
    let file = File::open(path)?;
    if file.metadata()?.len() > maximum as u64 {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            format!("{} exceeds the {} byte JSON limit", path.display(), maximum),
        ));
    }
    let mut bytes = Vec::new();
    file.take(maximum as u64 + 1).read_to_end(&mut bytes)?;
    if bytes.len() > maximum {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            format!("{} exceeds the {} byte JSON limit", path.display(), maximum),
        ));
    }
    Ok(bytes)
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
pub struct MetadataSnapshot {
    #[serde(default)]
    pub source: String,
    #[serde(default)]
    pub license: String,
    #[serde(default)]
    pub generated_at_unix: u64,
    #[serde(default)]
    pub titles: Vec<MetadataTitle>,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
pub struct MetadataTitle {
    #[serde(default, rename = "imdbId")]
    pub imdb_id: String,
    #[serde(default, rename = "tmdbId")]
    pub tmdb_id: Option<u64>,
    #[serde(default)]
    pub title: String,
    /// Catalog spellings that matched this record, including original-title
    /// aliases. These make the imported snapshot searchable by local names.
    #[serde(
        default,
        rename = "catalogTitles",
        skip_serializing_if = "Vec::is_empty"
    )]
    pub catalog_titles: Vec<String>,
    #[serde(default)]
    pub year: Option<u16>,
    #[serde(default, rename = "mediaType")]
    pub media_type: String,
    #[serde(default, rename = "runtimeMinutes")]
    pub runtime_minutes: Option<u32>,
    #[serde(default)]
    pub genres: Vec<String>,
    #[serde(default)]
    pub rating: Option<f64>,
    #[serde(default)]
    pub votes: Option<u64>,
    #[serde(default)]
    pub overview: String,
    #[serde(default, rename = "posterPath")]
    pub poster_path: Option<String>,
    #[serde(default, rename = "backdropPath")]
    pub backdrop_path: Option<String>,
}

impl MetadataTitle {
    fn is_valid(&self) -> bool {
        const MAX_SAFE_INTEGER: u64 = 9_007_199_254_740_991;
        !self.title.trim().is_empty()
            && self.year.is_none_or(|year| (1000..=9999).contains(&year))
            && self
                .tmdb_id
                .is_none_or(|id| id > 0 && id <= MAX_SAFE_INTEGER)
            && self.votes.is_none_or(|votes| votes <= MAX_SAFE_INTEGER)
            && self
                .rating
                .is_none_or(|rating| rating.is_finite() && (0.0..=10.0).contains(&rating))
    }
}

impl MetadataSnapshot {
    pub fn load(path: impl AsRef<Path>) -> io::Result<Self> {
        let bytes = read_json_bytes(path.as_ref(), MAX_METADATA_SNAPSHOT_BYTES)?;
        let mut snapshot: Self = serde_json::from_slice(&bytes).map_err(io::Error::other)?;
        snapshot.titles.retain(MetadataTitle::is_valid);
        Ok(snapshot)
    }

    pub fn save(&self, path: impl AsRef<Path>) -> io::Result<()> {
        let path = path.as_ref();
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent)?;
        }
        let temporary = path.with_extension("json.tmp");
        {
            let mut file = File::create(&temporary)?;
            serde_json::to_writer(&mut file, self).map_err(io::Error::other)?;
            file.write_all(b"\n")?;
            file.sync_all()?;
        }
        match fs::rename(&temporary, path) {
            Ok(()) => Ok(()),
            Err(first_error) if path.exists() => {
                // Windows does not replace an existing destination with rename.
                fs::remove_file(path)?;
                fs::rename(&temporary, path).map_err(|_| first_error)
            }
            Err(error) => Err(error),
        }
    }

    /// Search only this snapshot; this function performs no network I/O.
    pub fn search(
        &self,
        query: &str,
        year: Option<u16>,
        media_type: Option<&str>,
    ) -> Vec<&MetadataTitle> {
        let normalized_query = normalize_title(query);
        if normalized_query.is_empty() {
            return Vec::new();
        }
        let wanted_type = media_type.map(normalize_media_type);
        let name_matches = |title: &MetadataTitle, exact_only: bool| {
            std::iter::once(&title.title)
                .chain(title.catalog_titles.iter())
                .map(|name| normalize_title(name))
                .any(|candidate| {
                    !candidate.is_empty()
                        && (candidate == normalized_query
                            || (!exact_only
                                && (candidate.starts_with(&normalized_query)
                                    || normalized_query.starts_with(&candidate))))
                })
        };
        let mut matches = self
            .titles
            .iter()
            .filter(|title| {
                if let Some(wanted) = &wanted_type {
                    if normalize_media_type(&title.media_type) != *wanted {
                        return false;
                    }
                }
                if let Some(wanted_year) = year {
                    if title.year != Some(wanted_year) {
                        return false;
                    }
                }
                name_matches(title, false)
            })
            .collect::<Vec<_>>();
        matches.sort_by(|a, b| {
            let a_exact = name_matches(a, true);
            let b_exact = name_matches(b, true);
            b_exact
                .cmp(&a_exact)
                .then_with(|| b.rating.unwrap_or(0.0).total_cmp(&a.rating.unwrap_or(0.0)))
                .then_with(|| a.title.cmp(&b.title))
                .then_with(|| a.year.cmp(&b.year))
        });
        matches
    }

    /// Return one exact title/alias match for automatic enrichment. Interactive
    /// search may list partial matches, but callers must never pick one here.
    pub fn search_unique(
        &self,
        query: &str,
        year: Option<u16>,
        media_type: Option<&str>,
    ) -> Option<&MetadataTitle> {
        let normalized_query = normalize_title(query);
        if normalized_query.is_empty() {
            return None;
        }
        let wanted_type = media_type.map(normalize_media_type);
        let mut matches = self.titles.iter().filter(|title| {
            if let Some(wanted) = &wanted_type {
                if normalize_media_type(&title.media_type) != *wanted {
                    return false;
                }
            }
            if year.is_some_and(|wanted| title.year != Some(wanted)) {
                return false;
            }
            std::iter::once(&title.title)
                .chain(title.catalog_titles.iter())
                .any(|name| normalize_title(name) == normalized_query)
        });
        let first = matches.next()?;
        if matches.next().is_some() {
            None
        } else {
            Some(first)
        }
    }
}

#[derive(Clone, Debug)]
struct CatalogTarget {
    /// Canonical normalized catalog title, independent of the IMDb alias that
    /// happened to match (primaryTitle or originalTitle).
    catalog_key: String,
    title: String,
    year: Option<u16>,
    media_type: String,
}

/// Normalize titles for matching while retaining Unicode alphanumeric characters.
pub fn normalize_title(value: &str) -> String {
    value
        .chars()
        .flat_map(char::to_lowercase)
        .filter(|character| character.is_alphanumeric())
        .collect()
}

fn normalize_media_type(value: &str) -> String {
    let lower = value.trim().to_ascii_lowercase();
    if lower.contains("tv") || lower.contains("series") || lower.contains("episode") {
        "tv".to_string()
    } else if lower.contains("movie") || lower.contains("film") || lower.contains("video") {
        "movie".to_string()
    } else {
        "unknown".to_string()
    }
}

/// Return a broad media type only for title-level IMDb records. Episodes and
/// other title types must not be attached to a series catalog entry.
fn imdb_title_type(value: &str) -> Option<&'static str> {
    match value {
        "movie" | "tvMovie" | "video" => Some("movie"),
        "tvSeries" | "tvMiniSeries" => Some("tv"),
        _ => None,
    }
}

fn value_string(value: &Value, key: &str) -> String {
    value
        .get(key)
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_string()
}

fn value_year(value: &Value) -> Option<u16> {
    match value.get("year") {
        Some(Value::Number(number)) => number.as_u64().and_then(|year| u16::try_from(year).ok()),
        Some(Value::String(year)) => year.parse().ok(),
        _ => None,
    }
}

fn catalog_media_type(value: &Value) -> &'static str {
    let has_seasons = value
        .get("seasons")
        .and_then(Value::as_array)
        .is_some_and(|seasons| !seasons.is_empty());
    let raw_name = value_string(value, "rawName");
    let raw_name = if raw_name.is_empty() {
        value_string(value, "title")
    } else {
        raw_name
    };
    match classify_media(
        &value_string(value, "category"),
        &value_string(value, "serverUrl"),
        &raw_name,
        has_seasons,
    ) {
        MediaKind::Movie => "movie",
        MediaKind::Series => "tv",
        MediaKind::Unknown => "unknown",
    }
}

fn collect_targets(value: &Value, targets: &mut HashMap<String, Vec<CatalogTarget>>) {
    match value {
        Value::Array(items) => {
            for item in items {
                collect_targets(item, targets);
            }
        }
        Value::Object(object) => {
            // Only catalog title objects have serverUrl + title. In particular,
            // nested episode objects (streamUrl) are not independent targets.
            if object.contains_key("serverUrl") && object.contains_key("title") {
                let title = value_string(value, "title");
                let key = normalize_title(&title);
                if !key.is_empty() {
                    let target = CatalogTarget {
                        catalog_key: key.clone(),
                        title,
                        year: value_year(value),
                        media_type: catalog_media_type(value).to_string(),
                    };
                    let entries = targets.entry(key).or_default();
                    if !entries.iter().any(|existing| {
                        existing.year == target.year && existing.media_type == target.media_type
                    }) {
                        entries.push(target);
                    }
                }
            }
            for child in object.values() {
                collect_targets(child, targets);
            }
        }
        _ => {}
    }
}

fn catalog_targets(catalog_dir: &Path) -> io::Result<HashMap<String, Vec<CatalogTarget>>> {
    let mut targets = HashMap::new();
    let mut files = fs::read_dir(catalog_dir)?
        .filter_map(Result::ok)
        .map(|entry| entry.path())
        .filter(|path| path.extension().and_then(|ext| ext.to_str()) == Some("json"))
        .collect::<Vec<_>>();
    files.sort();
    for path in files {
        let bytes = read_json_bytes(&path, MAX_CATALOG_JSON_BYTES)?;
        let value: Value = serde_json::from_slice(&bytes).map_err(io::Error::other)?;
        collect_targets(&value, &mut targets);
    }
    Ok(targets)
}

fn open_tsv(path: &Path) -> io::Result<Box<dyn BufRead>> {
    let file = File::open(path)?;
    if path.extension().and_then(|ext| ext.to_str()) == Some("gz") {
        Ok(Box::new(BufReader::new(GzDecoder::new(file))))
    } else {
        Ok(Box::new(BufReader::new(file)))
    }
}

const MAX_TSV_LINE_BYTES: usize = 1024 * 1024;

fn read_bounded_line(reader: &mut dyn BufRead, line: &mut String) -> io::Result<usize> {
    let mut bytes = Vec::new();
    loop {
        let available = reader.fill_buf()?;
        if available.is_empty() {
            break;
        }
        let length = available
            .iter()
            .position(|byte| *byte == b'\n')
            .map_or(available.len(), |index| index + 1);
        if bytes.len() + length > MAX_TSV_LINE_BYTES {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                format!("TSV line exceeds {MAX_TSV_LINE_BYTES} bytes"),
            ));
        }
        let ended = available[length - 1] == b'\n';
        bytes.extend_from_slice(&available[..length]);
        reader.consume(length);
        if ended {
            break;
        }
    }
    let read = bytes.len();
    *line = String::from_utf8(bytes)
        .map_err(|error| io::Error::new(io::ErrorKind::InvalidData, error))?;
    Ok(read)
}

fn read_tsv<F>(path: &Path, required_headers: &[&str], mut row: F) -> io::Result<()>
where
    F: FnMut(&[String], &[String]) -> io::Result<()>,
{
    let mut reader = open_tsv(path)?;
    let mut line = String::new();
    if read_bounded_line(&mut reader, &mut line)? == 0 {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            format!("{}: TSV file is empty", path.display()),
        ));
    }
    let headers = line
        .trim_end_matches(['\r', '\n'])
        .split('\t')
        .map(str::to_string)
        .collect::<Vec<_>>();
    let unique_headers = headers.iter().collect::<HashSet<_>>();
    if unique_headers.len() != headers.len() || headers.iter().any(|header| header.is_empty()) {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            format!(
                "{}: TSV headers must be non-empty and unique",
                path.display()
            ),
        ));
    }
    for required in required_headers {
        if !headers.iter().any(|header| header.as_str() == *required) {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                format!("{}: missing required TSV column {required}", path.display()),
            ));
        }
    }
    let mut line_number = 1;
    loop {
        line.clear();
        if read_bounded_line(&mut reader, &mut line)? == 0 {
            break;
        }
        line_number += 1;
        let fields = line
            .trim_end_matches(['\r', '\n'])
            .split('\t')
            .map(str::to_string)
            .collect::<Vec<_>>();
        if fields.len() != headers.len() {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                format!(
                    "{}: line {line_number} has {} fields; expected {}",
                    path.display(),
                    fields.len(),
                    headers.len()
                ),
            ));
        }
        row(&headers, &fields)?;
    }
    Ok(())
}

fn field<'a>(headers: &[String], row: &'a [String], name: &str) -> &'a str {
    headers
        .iter()
        .position(|header| header == name)
        .and_then(|index| row.get(index))
        .map(String::as_str)
        .unwrap_or("")
}

fn null_field(value: &str) -> Option<&str> {
    if value.is_empty() || value == "\\N" {
        None
    } else {
        Some(value)
    }
}

/// Import only catalog-matching records from title.basics and title.ratings.
/// Both files are streamed one line at a time; their full contents are never
/// loaded into memory or written to Git.
pub fn import_imdb(
    catalog_dir: impl AsRef<Path>,
    imdb_dir: impl AsRef<Path>,
    output: impl AsRef<Path>,
) -> io::Result<MetadataSnapshot> {
    let targets = catalog_targets(catalog_dir.as_ref())?;
    let imdb_dir = imdb_dir.as_ref();
    let basics_path = imdb_dir.join("title.basics.tsv.gz");
    let ratings_path = imdb_dir.join("title.ratings.tsv.gz");
    // First collect every candidate for each catalog target. Only targets with
    // exactly one distinct IMDb ID are imported; this avoids order-dependent
    // deletion when remakes or duplicate records share a title and year.
    let mut candidates: HashMap<String, HashSet<String>> = HashMap::new();
    let mut matched_targets: HashMap<String, CatalogTarget> = HashMap::new();
    let mut records: HashMap<String, MetadataTitle> = HashMap::new();

    read_tsv(
        &basics_path,
        &[
            "tconst",
            "titleType",
            "primaryTitle",
            "originalTitle",
            "isAdult",
            "startYear",
            "runtimeMinutes",
            "genres",
        ],
        |headers, row| {
            let id = field(headers, row, "tconst");
            let title = field(headers, row, "primaryTitle");
            let original_title = field(headers, row, "originalTitle");
            let Some(media_type) = imdb_title_type(field(headers, row, "titleType")) else {
                return Ok(());
            };
            if id.is_empty() || null_field(field(headers, row, "isAdult")) == Some("1") {
                return Ok(());
            }
            let year = null_field(field(headers, row, "startYear"))
                .and_then(|value| value.parse::<u16>().ok());
            let normalized = normalize_title(title);
            let original_normalized = normalize_title(original_title);
            let mut matched_any = false;
            for key in [&normalized, &original_normalized] {
                if key.is_empty() {
                    continue;
                }
                if let Some(entries) = targets.get(key) {
                    for target in entries.iter().filter(|target| {
                        target.media_type == media_type
                            && match target.year {
                                Some(expected) => year == Some(expected),
                                None => true,
                            }
                    }) {
                        let target_key = format!(
                            "{}\u{0}{}\u{0}{}",
                            target.catalog_key,
                            target.year.unwrap_or(0),
                            media_type
                        );
                        candidates
                            .entry(target_key.clone())
                            .or_default()
                            .insert(id.to_string());
                        matched_targets
                            .entry(target_key)
                            .or_insert_with(|| target.clone());
                        matched_any = true;
                    }
                }
            }
            if !matched_any {
                return Ok(());
            }
            let genres = null_field(field(headers, row, "genres"))
                .map(|value| value.split(',').map(str::to_string).collect())
                .unwrap_or_default();
            records
                .entry(id.to_string())
                .or_insert_with(|| MetadataTitle {
                    imdb_id: id.to_string(),
                    title: if title.is_empty() {
                        original_title
                    } else {
                        title
                    }
                    .to_string(),
                    year,
                    media_type: media_type.to_string(),
                    runtime_minutes: null_field(field(headers, row, "runtimeMinutes"))
                        .and_then(|value| value.parse().ok()),
                    genres,
                    ..MetadataTitle::default()
                });
            Ok(())
        },
    )?;

    let mut titles: HashMap<String, MetadataTitle> = HashMap::new();
    for (target_key, ids) in &candidates {
        if ids.len() != 1 {
            continue;
        }
        let Some(id) = ids.iter().next() else {
            continue;
        };
        let Some(target) = matched_targets.get(target_key) else {
            continue;
        };
        let Some(record) = records.get(id).cloned() else {
            continue;
        };
        let entry = titles.entry(id.clone()).or_insert(record);
        if !entry
            .catalog_titles
            .iter()
            .any(|name| name == &target.title)
        {
            entry.catalog_titles.push(target.title.clone());
        }
    }

    if ratings_path.exists() {
        read_tsv(
            &ratings_path,
            &["tconst", "averageRating", "numVotes"],
            |headers, row| {
                let id = field(headers, row, "tconst");
                if let Some(title) = titles.get_mut(id) {
                    title.rating = null_field(field(headers, row, "averageRating"))
                        .and_then(|value| value.parse().ok());
                    title.votes = null_field(field(headers, row, "numVotes"))
                        .and_then(|value| value.parse().ok());
                }
                Ok(())
            },
        )?;
    }

    let mut snapshot = MetadataSnapshot {
        source: "IMDb Non-Commercial Datasets".to_string(),
        license: IMDB_LICENSE.to_string(),
        generated_at_unix: SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_secs(),
        titles: titles.into_values().collect(),
    };
    snapshot.titles.sort_by(|a, b| {
        a.title
            .cmp(&b.title)
            .then_with(|| a.year.cmp(&b.year))
            .then_with(|| a.media_type.cmp(&b.media_type))
            .then_with(|| a.imdb_id.cmp(&b.imdb_id))
    });
    snapshot.save(output)?;
    Ok(snapshot)
}

/// Read a local snapshot from an optional path. Missing snapshots are an
/// expected offline state, not an application error.
pub fn load_optional(path: Option<PathBuf>) -> MetadataSnapshot {
    path.and_then(|path| MetadataSnapshot::load(path).ok())
        .unwrap_or_default()
}

#[cfg(test)]
mod tests {
    use super::*;
    use flate2::write::GzEncoder;
    use flate2::Compression;

    fn temp_dir(name: &str) -> PathBuf {
        let path =
            std::env::temp_dir().join(format!("dhakaflix-core-{name}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&path);
        fs::create_dir_all(&path).unwrap();
        path
    }

    fn write_gzip(path: &Path, contents: &str) {
        let file = File::create(path).unwrap();
        let mut encoder = GzEncoder::new(file, Compression::default());
        encoder.write_all(contents.as_bytes()).unwrap();
        encoder.finish().unwrap();
    }

    #[test]
    fn normalizes_titles_without_losing_unicode() {
        assert_eq!(normalize_title("Amélie (2001)"), "amélie2001");
        assert_eq!(normalize_title("İSTANBUL"), normalize_title("istanbul"));
        assert_eq!(normalize_title("S01E01"), "s01e01");
    }

    #[test]
    fn streams_filters_and_separates_media_types() {
        let root = temp_dir("import");
        let catalog = root.join("catalog");
        let imdb = root.join("imdb");
        fs::create_dir_all(&catalog).unwrap();
        fs::create_dir_all(&imdb).unwrap();
        fs::write(
            catalog.join("movies.json"),
            r#"{"items":[{"title":"Wedding Season","year":2022,"category":"Hindi Movies","serverUrl":"http://172.16.50.14/movie/"},{"title":"Show","year":2020,"category":"TV Series","serverUrl":"http://172.16.50.14/tv/"},{"title":"Show","year":2020,"category":"Movies","serverUrl":"http://172.16.50.14/movie-show/"}]}"#,
        )
        .unwrap();
        write_gzip(
            &imdb.join("title.basics.tsv.gz"),
            "tconst\ttitleType\tprimaryTitle\toriginalTitle\tisAdult\tstartYear\tendYear\truntimeMinutes\tgenres\n\
             tt001\tmovie\tWedding Season\tWedding Season\t0\t2022\t\\N\t100\tDrama\n\
             tt002\tmovie\tWedding Season\tWedding Season\t0\t1999\t\\N\t90\tDrama\n\
             tt003\ttvSeries\tShow\tShow\t0\t2020\t\\N\t45\tDrama\n\
             tt004\ttvEpisode\tShow\tShow\t0\t2020\t\\N\t45\tDrama\n\
             tt005\tmovie\tShow\tShow\t0\t2020\t\\N\t90\tDrama\n",
        );
        write_gzip(
            &imdb.join("title.ratings.tsv.gz"),
            "tconst\taverageRating\tnumVotes\ntt001\t7.5\t100\ntt003\t8.1\t200\ntt005\t6.0\t50\n",
        );
        let output = root.join("local.json");
        let snapshot = import_imdb(&catalog, &imdb, &output).unwrap();
        assert_eq!(snapshot.titles.len(), 3);
        assert_eq!(
            snapshot.search("Wedding Season", Some(2022), Some("movie"))[0].rating,
            Some(7.5)
        );
        assert!(snapshot
            .search("Wedding Season", Some(1999), Some("movie"))
            .is_empty());
        assert_eq!(
            snapshot.search("Show", Some(2020), Some("tv"))[0].imdb_id,
            "tt003"
        );
        assert_eq!(
            snapshot.search("Show", Some(2020), Some("movie"))[0].imdb_id,
            "tt005"
        );
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn aliases_are_searchable_and_ambiguous_or_yearless_matches_are_excluded() {
        let root = temp_dir("aliases");
        let catalog = root.join("catalog");
        let imdb = root.join("imdb");
        fs::create_dir_all(&catalog).unwrap();
        fs::create_dir_all(&imdb).unwrap();
        fs::write(
            catalog.join("movies.json"),
            r#"{"items":[
                {"title":"Primary Name","year":2020,"category":"Movies","serverUrl":"http://172.16.50.14/movie/primary/"},
                {"title":"Catalog Alias","year":2020,"category":"Movies","serverUrl":"http://172.16.50.14/movie/alias/"},
                {"title":"Ambiguous","year":2020,"category":"Movies","serverUrl":"http://172.16.50.14/movie/ambiguous/"},
                {"title":"Year Known","year":2020,"category":"Movies","serverUrl":"http://172.16.50.14/movie/year/"}
            ]}"#,
        )
        .unwrap();
        write_gzip(
            &imdb.join("title.basics.tsv.gz"),
            "tconst\ttitleType\tprimaryTitle\toriginalTitle\tisAdult\tstartYear\tendYear\truntimeMinutes\tgenres\n\
             tt001\tmovie\tPrimary Name\tCatalog Alias\t0\t2020\t\\N\t100\tDrama\n\
             tt002\tmovie\tAmbiguous\tAmbiguous\t0\t2020\t\\N\t90\tDrama\n\
             tt003\tmovie\tAmbiguous\tAmbiguous\t0\t2020\t\\N\t91\tDrama\n\
             tt004\tmovie\tYear Known\tYear Known\t0\t\\N\t\\N\t92\tDrama\n",
        );
        write_gzip(
            &imdb.join("title.ratings.tsv.gz"),
            "tconst\taverageRating\tnumVotes\ntt001\t8.4\t500\ntt002\t1.0\t2\n",
        );
        let snapshot = import_imdb(&catalog, &imdb, root.join("local.json")).unwrap();
        assert_eq!(snapshot.titles.len(), 1);
        assert_eq!(snapshot.titles[0].catalog_titles.len(), 2);
        assert_eq!(
            snapshot
                .search("Primary Name", Some(2020), Some("movie"))
                .len(),
            1
        );
        assert_eq!(
            snapshot
                .search("Catalog Alias", Some(2020), Some("movie"))
                .len(),
            1
        );
        assert_eq!(
            snapshot.search("Catalog Alias", Some(2020), Some("movie"))[0].rating,
            Some(8.4)
        );
        assert!(snapshot
            .search("Ambiguous", Some(2020), Some("movie"))
            .is_empty());
        assert!(snapshot
            .search("Year Known", Some(2020), Some("movie"))
            .is_empty());
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn snapshot_loading_excludes_invalid_identities_and_years() {
        let root = temp_dir("validation");
        let path = root.join("local.json");
        fs::write(
            &path,
            serde_json::to_vec(&serde_json::json!({
                "titles": [
                    { "title": "Valid", "year": 2024, "mediaType": "movie" },
                    { "title": "", "mediaType": "movie" },
                    { "title": "Bad year", "year": 24, "mediaType": "movie" },
                    { "title": "Bad ID", "tmdbId": 0, "mediaType": "movie" },
                    { "title": "Bad rating", "rating": 11.0, "mediaType": "movie" }
                ]
            }))
            .unwrap(),
        )
        .unwrap();
        let snapshot = MetadataSnapshot::load(&path).unwrap();
        assert_eq!(snapshot.titles.len(), 1);
        assert_eq!(snapshot.titles[0].title, "Valid");
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn unique_search_rejects_partial_and_ambiguous_matches() {
        let snapshot = MetadataSnapshot {
            titles: vec![
                MetadataTitle {
                    imdb_id: "tt001".to_string(),
                    title: "Ambiguous".to_string(),
                    year: Some(2020),
                    media_type: "movie".to_string(),
                    ..MetadataTitle::default()
                },
                MetadataTitle {
                    imdb_id: "tt002".to_string(),
                    title: "Ambiguous".to_string(),
                    year: Some(2020),
                    media_type: "movie".to_string(),
                    ..MetadataTitle::default()
                },
                MetadataTitle {
                    imdb_id: "tt003".to_string(),
                    title: "Unique Movie".to_string(),
                    year: Some(2021),
                    media_type: "movie".to_string(),
                    ..MetadataTitle::default()
                },
            ],
            ..MetadataSnapshot::default()
        };
        assert!(snapshot
            .search_unique("Ambiguous", Some(2020), Some("movie"))
            .is_none());
        assert!(snapshot
            .search_unique("Unique", Some(2021), Some("movie"))
            .is_none());
        assert_eq!(
            snapshot
                .search_unique("Unique Movie", Some(2021), Some("movie"))
                .map(|title| title.imdb_id.as_str()),
            Some("tt003")
        );
    }

    #[test]
    fn empty_and_duplicate_header_tsv_files_are_invalid() {
        let root = temp_dir("headers");
        let empty = root.join("empty.tsv");
        fs::write(&empty, "").unwrap();
        assert!(read_tsv(&empty, &["tconst"], |_, _| Ok(())).is_err());

        let duplicate = root.join("duplicate.tsv");
        fs::write(&duplicate, "tconst\ttconst\ntt001\ttt002\n").unwrap();
        assert!(read_tsv(&duplicate, &["tconst"], |_, _| Ok(())).is_err());
        let _ = fs::remove_dir_all(root);
    }
}
