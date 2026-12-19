//! Deterministic media classification shared by desktop catalog code.
//!
//! These rules intentionally return `Unknown` when evidence is insufficient.
//! In particular, a movie called "Wedding Season" is not a TV series and
//! `DS4K`/`RM4K` are not 4K resolution tokens.

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum MediaKind {
    Movie,
    Series,
    Unknown,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Quality {
    pub label: String,
    pub resolution: Option<&'static str>,
}

fn contains_word(value: &str, word: &str) -> bool {
    tokenize(value).iter().any(|token| token == word)
}

fn tokenize(value: &str) -> Vec<String> {
    let mut tokens = Vec::new();
    let mut current = String::new();
    for character in value.chars() {
        if character.is_alphanumeric() {
            current.extend(character.to_lowercase());
        } else if !current.is_empty() {
            tokens.push(std::mem::take(&mut current));
        }
    }
    if !current.is_empty() {
        tokens.push(current);
    }
    tokens
}

fn has_series_category(category: &str) -> bool {
    [
        "tv", "series", "anime", "cartoon", "korean", "show", "drama",
    ]
    .iter()
    .any(|word| contains_word(category, word))
}

fn has_movie_context(category: &str, path: &str) -> bool {
    if ["movie", "movies", "film", "films"]
        .iter()
        .any(|word| contains_word(category, word))
    {
        return true;
    }
    // Match /segment-containing-movie-or-film/ in TypeScript. The final
    // segment is a file name and is not folder evidence.
    let segments = path.split('/').collect::<Vec<_>>();
    segments
        .get(..segments.len().saturating_sub(1))
        .unwrap_or_default()
        .iter()
        .any(|segment| {
            let lower = segment.to_ascii_lowercase();
            lower.contains("movie") || lower.contains("film")
        })
}

fn has_series_path(path: &str) -> bool {
    path.split('/').any(|segment| {
        [
            "TV-WEB-Series",
            "TV%20Series",
            "TV Series",
            "Anime",
            "Cartoon",
            "KOREAN%20TV",
            "KOREAN TV",
        ]
        .iter()
        .any(|wanted| segment.eq_ignore_ascii_case(wanted))
    })
}

fn is_word_byte(byte: u8) -> bool {
    byte.is_ascii_alphanumeric() || byte == b'_'
}

fn boundary_before(bytes: &[u8], index: usize) -> bool {
    index == 0 || !is_word_byte(bytes[index - 1])
}

fn boundary_after(bytes: &[u8], index: usize) -> bool {
    index == bytes.len() || !is_word_byte(bytes[index])
}

fn ascii_at(bytes: &[u8], index: usize, wanted: &str) -> bool {
    bytes
        .get(index..index.saturating_add(wanted.len()))
        .is_some_and(|candidate| candidate.eq_ignore_ascii_case(wanted.as_bytes()))
}

fn skip_separators(bytes: &[u8], mut index: usize) -> usize {
    while bytes
        .get(index)
        .is_some_and(|byte| byte.is_ascii_whitespace() || matches!(*byte, b'.' | b'_' | b'-'))
    {
        index += 1;
    }
    index
}

fn consume_digits(bytes: &[u8], index: &mut usize, maximum: usize) -> usize {
    let start = *index;
    while *index < bytes.len() && *index - start < maximum && bytes[*index].is_ascii_digit() {
        *index += 1;
    }
    *index - start
}

fn has_explicit_series_tag(value: &str) -> bool {
    let bytes = value.as_bytes();
    (0..bytes.len()).any(|start| {
        if !boundary_before(bytes, start) || !ascii_at(bytes, start, "tv") {
            return false;
        }
        let mut index = skip_separators(bytes, start + 2);
        if ascii_at(bytes, index, "mini") {
            index = skip_separators(bytes, index + 4);
        }
        ascii_at(bytes, index, "series") && boundary_after(bytes, index + 6)
    })
}

fn has_strong_episode_at(bytes: &[u8], start: usize) -> bool {
    if !boundary_before(bytes, start) || !ascii_at(bytes, start, "s") {
        return false;
    }
    let mut index = start + 1;
    if consume_digits(bytes, &mut index, 3) == 0 {
        return false;
    }
    index = skip_separators(bytes, index);
    if !ascii_at(bytes, index, "e") {
        return false;
    }
    index += 1;
    consume_digits(bytes, &mut index, 4) > 0 && boundary_after(bytes, index)
}

fn has_strong_episode_pattern(value: &str) -> bool {
    let bytes = value.as_bytes();
    (0..bytes.len()).any(|start| has_strong_episode_at(bytes, start))
}

fn has_episode_pattern(value: &str) -> bool {
    let bytes = value.as_bytes();
    (0..bytes.len()).any(|start| {
        if has_strong_episode_at(bytes, start) {
            return true;
        }
        if !boundary_before(bytes, start) {
            return false;
        }

        // One or two season digits, x, and one to three episode digits.
        if bytes[start].is_ascii_digit() {
            let mut index = start;
            if consume_digits(bytes, &mut index, 2) > 0 && ascii_at(bytes, index, "x") {
                index += 1;
                if consume_digits(bytes, &mut index, 3) > 0 && boundary_after(bytes, index) {
                    return true;
                }
            }
        }

        // EP01, EP 01, Episode.01, and Episode 01.
        let prefix_len = if ascii_at(bytes, start, "episode") {
            7
        } else if ascii_at(bytes, start, "ep") {
            2
        } else {
            return false;
        };
        let mut index = skip_separators(bytes, start + prefix_len);
        consume_digits(bytes, &mut index, 4) > 0 && boundary_after(bytes, index)
    })
}

fn bounded_digits(value: &str, minimum: usize, maximum: usize) -> bool {
    (minimum..=maximum).contains(&value.len()) && value.bytes().all(|byte| byte.is_ascii_digit())
}

pub fn classify_media(
    category: &str,
    server_url: &str,
    raw_name: &str,
    has_snapshot_seasons: bool,
) -> MediaKind {
    let movie_context = has_movie_context(category, server_url);
    if has_snapshot_seasons
        || has_series_path(server_url)
        || (has_series_category(category) && !movie_context)
    {
        return MediaKind::Series;
    }
    if has_explicit_series_tag(raw_name) || has_strong_episode_pattern(raw_name) {
        return MediaKind::Series;
    }
    if movie_context {
        return MediaKind::Movie;
    }
    if has_episode_pattern(raw_name) {
        return MediaKind::Series;
    }
    // A video extension is not evidence of a movie versus another video kind.
    MediaKind::Unknown
}

pub fn resolution_from_text(value: &str) -> Option<&'static str> {
    let tokens = tokenize(value);
    for (token, label) in [
        ("2160p", "4K UHD"),
        ("4k", "4K UHD"),
        ("1080p", "1080p"),
        ("720p", "720p"),
        ("576p", "576p"),
        ("540p", "540p"),
        ("480p", "480p"),
        ("360p", "360p"),
    ] {
        if tokens.iter().any(|candidate| candidate == token) {
            return Some(label);
        }
    }
    None
}

fn append_tag(label: &mut String, tag: &str, present: bool) {
    if present
        && !label
            .to_ascii_lowercase()
            .contains(&tag.to_ascii_lowercase())
    {
        label.push(' ');
        label.push_str(tag);
    }
}

pub fn detect_quality(file_name: &str, folder_url: &str, base_quality: &str) -> Quality {
    let resolution = resolution_from_text(file_name)
        .or_else(|| resolution_from_text(folder_url))
        .or_else(|| resolution_from_text(base_quality));
    let combined = format!("{file_name} {base_quality} {folder_url}");
    let mut label = resolution.unwrap_or("Unknown").to_string();
    if contains_word(&combined, "3d") {
        if label == "Unknown" {
            label = "3D Half-SBS".to_string();
        } else {
            label.push_str(" 3D");
        }
    }
    let lower = combined.to_ascii_lowercase();
    append_tag(
        &mut label,
        "Dual Audio",
        lower.contains("dual audio") || lower.contains("dual_audio"),
    );
    append_tag(
        &mut label,
        "Multi Audio",
        lower.contains("multi audio") || lower.contains("multi_audio"),
    );
    append_tag(&mut label, "IMAX", contains_word(&combined, "imax"));
    Quality { label, resolution }
}

pub fn parse_season_number(folder_name: &str) -> Option<u32> {
    let tokens = tokenize(folder_name);
    for (index, token) in tokens.iter().enumerate() {
        if token == "season" {
            if let Some(number) = tokens.get(index + 1) {
                if bounded_digits(number, 1, 3) {
                    return number.parse::<u32>().ok();
                }
            }
        }
        if let Some(rest) = token.strip_prefix('s') {
            if let Some(e) = rest.find('e') {
                let season = &rest[..e];
                let episode = &rest[e + 1..];
                if bounded_digits(season, 1, 2) && bounded_digits(episode, 1, 4) {
                    return season.parse::<u32>().ok();
                }
            }
            if bounded_digits(rest, 1, 2) {
                return rest.parse::<u32>().ok();
            }
        }
        if let Some((season, episode)) = token.split_once('x') {
            if bounded_digits(season, 1, 2) && bounded_digits(episode, 1, 3) {
                return season.parse::<u32>().ok();
            }
        }
    }
    None
}

fn parse_isolated_episode(stem: &str) -> Option<u32> {
    let (base, extension) = stem.rsplit_once('.')?;
    let extension = extension.to_ascii_lowercase();
    if !["mkv", "mp4", "avi", "m4v", "webm", "mov", "ts", "wmv"].contains(&extension.as_str()) {
        return None;
    }
    let candidate = base.rsplit([' ', '.', '_', '-']).next()?;
    let candidate = candidate.to_ascii_lowercase();
    let (digits, version) = match candidate.find('v') {
        Some(index) => (&candidate[..index], &candidate[index + 1..]),
        None => (candidate.as_str(), ""),
    };
    if !bounded_digits(digits, 1, 3)
        || (!version.is_empty() && !version.bytes().all(|byte| byte.is_ascii_digit()))
    {
        return None;
    }
    digits.parse::<u32>().ok()
}

pub fn parse_episode_number(file_name: &str) -> Option<u32> {
    let stem = file_name.split('?').next().unwrap_or(file_name);
    let tokens = tokenize(stem);
    for token in &tokens {
        if token.starts_with('s') {
            if let Some(e) = token.find('e') {
                let season = &token[1..e];
                let episode = &token[e + 1..];
                if bounded_digits(season, 1, 3) && bounded_digits(episode, 1, 4) {
                    return episode.parse::<u32>().ok();
                }
            }
        }
        if let Some((season, episode)) = token.split_once('x') {
            if bounded_digits(season, 1, 2) && bounded_digits(episode, 1, 3) {
                return episode.parse::<u32>().ok();
            }
        }
        if let Some(digits) = token
            .strip_prefix("episode")
            .or_else(|| token.strip_prefix("ep"))
        {
            if bounded_digits(digits, 1, 4) {
                return digits.parse::<u32>().ok();
            }
        }
        if let Some(digits) = token.strip_prefix('e') {
            if bounded_digits(digits, 1, 3) {
                return digits.parse::<u32>().ok();
            }
        }
    }
    parse_isolated_episode(stem)
}

pub fn is_extras_name(name: &str) -> bool {
    let compact = name
        .chars()
        .filter(|character| character.is_alphanumeric())
        .flat_map(char::to_lowercase)
        .collect::<String>();
    compact.contains("behindthescenes")
        || [
            "extra", "extras", "bonus", "trailer", "trailers", "teaser", "teasers", "sample",
            "samples", "clip", "clips",
        ]
        .iter()
        .any(|word| contains_word(name, word))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn movie_titles_are_not_series_evidence() {
        assert_eq!(
            classify_media("Hindi Movies", "", "Wedding Season (2022) 720p", false),
            MediaKind::Movie
        );
        assert_eq!(
            classify_media("Animation Movies", "", "Open Season 3 (2010)", false),
            MediaKind::Movie
        );
        assert_eq!(
            classify_media("Hindi Movies", "", "Romeo S3 (2025) 720p", false),
            MediaKind::Movie
        );
        assert_eq!(
            classify_media(
                "Foreign Language Movies",
                "",
                "Black & White Episode 1 (2012)",
                false
            ),
            MediaKind::Movie
        );
        assert_eq!(
            classify_media("Foreign Language Movies", "", "5x2 (2004)", false),
            MediaKind::Movie
        );
        assert_eq!(
            classify_media("English Movies", "", "10x10 (2018) 720p", false),
            MediaKind::Movie
        );
        assert_eq!(
            classify_media("Drama Movies", "", "Ordinary Drama", false),
            MediaKind::Movie
        );
    }

    #[test]
    fn structural_series_evidence_is_accepted() {
        assert_eq!(
            classify_media("", "", "Show.S01E01.720p.mkv", false),
            MediaKind::Series
        );
        assert_eq!(
            classify_media("", "", "Show.S01 E01.720p.mkv", false),
            MediaKind::Series
        );
        assert_eq!(
            classify_media("", "", "Show.Episode 2.mkv", false),
            MediaKind::Series
        );
        assert_eq!(
            classify_media("", "", "TVSeries.mkv", false),
            MediaKind::Series
        );
        assert_eq!(
            classify_media(
                "",
                "http://172.16.50.14/Movies/Movie.2024.mkv",
                "Movie.2024.mkv",
                false
            ),
            MediaKind::Movie
        );
        assert_eq!(
            classify_media("", "", "Show.S01E.720p", false),
            MediaKind::Unknown
        );
        assert_eq!(
            classify_media("", "", "Movie.2024.1080p.mkv", false),
            MediaKind::Unknown
        );
        assert_eq!(
            classify_media("TV & Web Series", "", "Show", false),
            MediaKind::Series
        );
        assert_eq!(classify_media("", "", "Show", true), MediaKind::Series);
    }

    #[test]
    fn quality_uses_boundaries_and_unknown() {
        assert_eq!(
            detect_quality("Movie.1080p.DS4K.mkv", "", "").label,
            "1080p"
        );
        assert_eq!(detect_quality("Movie.RM4K.mkv", "", "").label, "Unknown");
        assert_eq!(detect_quality("Movie.720p.mkv", "", "1080p").label, "720p");
        assert_eq!(
            detect_quality("Movie.mkv", "/Movies/1080p/", "720p").label,
            "1080p"
        );
        assert_eq!(detect_quality("Movie.2160p.mkv", "", "").label, "4K UHD");
        assert_eq!(detect_quality("Movie.540p.mkv", "", "").label, "540p");
        assert_eq!(detect_quality("Movie.mkv", "", "").label, "Unknown");
    }

    #[test]
    fn episode_and_season_parsers_do_not_use_folder_index() {
        assert_eq!(parse_season_number("Season 02"), Some(2));
        assert_eq!(parse_season_number("Extras"), None);
        assert_eq!(parse_season_number("Show.S01E07.1080p.mkv"), Some(1));
        assert_eq!(parse_season_number("Show.1x03.mkv"), Some(1));
        assert_eq!(parse_episode_number("Show.S01E07.1080p.mkv"), Some(7));
        assert_eq!(parse_episode_number("Show.1x03.mkv"), Some(3));
        assert_eq!(parse_episode_number("Show.E07.mkv"), Some(7));
        assert_eq!(parse_episode_number("Show.07.mkv"), Some(7));
        assert_eq!(parse_episode_number("Show.1234.mkv"), None);
        assert_eq!(parse_episode_number("Show.S01E.720p"), None);
        assert_eq!(parse_episode_number("Trailer.mp4"), None);
    }
}
