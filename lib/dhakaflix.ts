import { detectQuality } from "./media-classification";

// Shared DhakaFLIX types and catalog helpers.
// The app only reads the static catalog snapshots in public/catalog.
// Live folder and episode scans run on the client device (lib/dhakaflix-client.ts)
// or on the local server bundled in the desktop app (app/api/local/*).

export interface DhakaFlixStream {
  title: string;
  year?: number | null;
  quality: string;
  fileName: string;
  streamUrl: string;
  folderUrl: string;
  fileSizeBytes: number;
  fileSizeFormatted: string;
  fileSize?: string;
  sourceServer: string;
  category: string;
  modifiedDate: string;
}

export interface DhakaEpisodeVariant {
  id: string;
  quality: string;
  fileName: string;
  streamUrl: string;
  fileSize?: string;
  date?: string;
}

export interface DhakaEpisode {
  id: string;
  /** Null means the filename did not provide trustworthy episode evidence. */
  episodeNumber: number | null;
  seasonNumber: number | null;
  title: string;
  overview?: string;
  still?: string | null;
  voteAverage?: number;
  fileName: string;
  streamUrl: string;
  fileSize?: string;
  date?: string;
  quality?: string;
  /** Alternate encodes of this same logical episode, not duplicate episodes. */
  variants?: DhakaEpisodeVariant[];
}

export interface DhakaSeason {
  seasonNumber: number | null;
  seasonName: string;
  folderUrl: string;
  episodes: DhakaEpisode[];
}

export const DHAKA_SERVERS = {
  server14: "http://172.16.50.14",
  server7: "http://172.16.50.7",
  server12: "http://172.16.50.12",
  server10: "http://172.16.50.10",
  server8: "http://172.16.50.8",
};

export const DHAKA_SECTIONS: Record<
  string,
  { id: string; label: string; server: string; url: string; isContainer?: boolean; subUrls?: string[] }
> = {
  movies1080p: {
    id: "movies1080p",
    label: "English Movies -1080p",
    server: "Server 14",
    url: `${DHAKA_SERVERS.server14}/DHAKA-FLIX-14/English%20Movies%20%281080p%29/`,
    isContainer: true,
  },
  movies720p: {
    id: "movies720p",
    label: "English Movies",
    server: "Server 7",
    url: `${DHAKA_SERVERS.server7}/DHAKA-FLIX-7/English%20Movies/`,
    isContainer: true,
  },
  hindi: {
    id: "hindi",
    label: "Hindi Movies",
    server: "Server 14",
    url: `${DHAKA_SERVERS.server14}/DHAKA-FLIX-14/Hindi%20Movies/`,
    isContainer: true,
  },
  southMovies: {
    id: "southMovies",
    label: "South Indian Movies",
    server: "Server 14",
    url: `${DHAKA_SERVERS.server14}/DHAKA-FLIX-14/SOUTH%20INDIAN%20MOVIES/South%20Movies/`,
    isContainer: true,
  },
  southDubbed: {
    id: "southDubbed",
    label: "South-Movie Hindi Dubbed",
    server: "Server 14",
    url: `${DHAKA_SERVERS.server14}/DHAKA-FLIX-14/SOUTH%20INDIAN%20MOVIES/Hindi%20Dubbed/`,
    isContainer: true,
  },
  kolkata: {
    id: "kolkata",
    label: "Kolkata Bangla Movies",
    server: "Server 7",
    url: `${DHAKA_SERVERS.server7}/DHAKA-FLIX-7/Kolkata%20Bangla%20Movies/`,
    isContainer: true,
  },
  animation: {
    id: "animation",
    label: "Animation Movies",
    server: "Server 14",
    url: `${DHAKA_SERVERS.server14}/DHAKA-FLIX-14/Animation%20Movies/`,
    isContainer: true,
  },
  animation1080p: {
    id: "animation1080p",
    label: "Animation Movies -1080p",
    server: "Server 14",
    url: `${DHAKA_SERVERS.server14}/DHAKA-FLIX-14/Animation%20Movies%20%281080p%29/`,
    isContainer: false,
  },
  foreign: {
    id: "foreign",
    label: "Foreign Language Movies",
    server: "Server 7",
    url: `${DHAKA_SERVERS.server7}/DHAKA-FLIX-7/Foreign%20Language%20Movies/`,
    isContainer: true,
  },
  imdb250: {
    id: "imdb250",
    label: "IMDb Top-250 Movies",
    server: "Server 14",
    url: `${DHAKA_SERVERS.server14}/DHAKA-FLIX-14/IMDb%20Top-250%20Movies/`,
    isContainer: false,
  },
  movies3D: {
    id: "movies3D",
    label: "3D Movies",
    server: "Server 7",
    url: `${DHAKA_SERVERS.server7}/DHAKA-FLIX-7/3D%20Movies/`,
    isContainer: false,
  },
  tvSeries: {
    id: "tvSeries",
    label: "TV & Web Series",
    server: "Server 12",
    url: `${DHAKA_SERVERS.server12}/DHAKA-FLIX-12/TV-WEB-Series/`,
    isContainer: true,
  },
  tvSeriesSZ: {
    id: "tvSeriesSZ",
    label: "TV & Web Series (S-Z)",
    server: "Server 12",
    url: `${DHAKA_SERVERS.server12}/DHAKA-FLIX-12/TV-WEB-Series/TV%20Series%20%E2%99%A6%20%20S%20%20%E2%80%94%20%20Z/`,
  },
  koreanTv: {
    id: "koreanTv",
    label: "Korean TV & Web Series",
    server: "Server 14",
    url: `${DHAKA_SERVERS.server14}/DHAKA-FLIX-14/KOREAN%20TV%20%26%20WEB%20Series/`,
    isContainer: false,
  },
  cartoonTv: {
    id: "cartoonTv",
    label: "Anime & Cartoon TV Series",
    server: "Server 10",
    url: `${DHAKA_SERVERS.server10}/DHAKA-FLIX-10/Anime%20%26%20Cartoon%20TV%20Series/`,
    isContainer: true,
  },
  documentary: {
    id: "documentary",
    label: "Documentaries",
    server: "Server 10",
    url: `${DHAKA_SERVERS.server10}/DHAKA-FLIX-10/Documentary/`,
    isContainer: false,
  },
  wwe: {
    id: "wwe",
    label: "WWE & AEW Wrestling",
    server: "Server 10",
    url: `${DHAKA_SERVERS.server10}/DHAKA-FLIX-10/WWE%20%26%20AEW%20Wrestling/`,
    isContainer: true,
  },
};

/**
 * Turns a DhakaFLIX folder name into a display title, year, and quality.
 */
export function parseFolderTitle(folderName: string) {
  let yearMatch =
    folderName.match(/[\(\[](.*?)((?:19|20)\d{2}).*?[\)\]]/) ||
    folderName.match(/\b((?:19|20)\d{2})\b/);
  let yearIndex = yearMatch ? yearMatch.index : -1;

  if (!yearMatch) {
    const fallbackMatch = folderName.match(
      /(?:[\s._\-])((?:19|20)\d{2})(?:[\s._\-]+(?:1080p|720p|2160p|4k|bluray|web|amzn|nf|atvp|dvd|bdrip|remux)|$)/i
    );
    if (fallbackMatch && fallbackMatch.index !== undefined) {
      yearMatch = fallbackMatch;
      yearIndex = fallbackMatch.index;
    }
  }

  const year = yearMatch ? parseInt(yearMatch[yearMatch.length - 1], 10) : undefined;

  let title = folderName;
  if (yearIndex !== undefined && yearIndex > 0) {
    title = folderName.substring(0, yearIndex);
  } else {
    title = folderName.replace(
      /(?:[\s._\-])(?:1080p|720p|2160p|4k|bluray|webrip|web-dl|amzn|nf).*/i,
      ""
    );
  }

  title = title
    .replace(
      /[\(\[]?\s*TV[\s\-_]*(?:Documentary|Cartoon|Anime|Mini[\s\-_]*Series|Series)[^\)\]]*[\)\]]?/gi,
      ""
    )
    .trim();
  title = title
    .replace(
      /[\(\[\{]\s*(?:PS4|PS3|PS5|PSP|XBOX\s*360|XBOX|Switch|Wii|3DS)[^\)\]\}]*[\)\]\}]/gi,
      ""
    )
    .trim();
  title = title
    .replace(
      /\[(?:FitGirl|DODI|KaOs|ElAmigos|CODEX|CPY|RUNE|TENOKE|SKIDROW|FLT|RELOADED|MULTi\d*|Dual Audio|DUPLEX|CyB1K|iMARS|COMPLEX)[^\]]*\]/gi,
      ""
    )
    .trim();
  title = title.replace(/(?:[\s._\-])(?:DUPLEX|CyB1K|iMARS|COMPLEX|D33j4y)\b.*/i, "").trim();
  title = title.replace(/[\(\[]\s*$/, "").trim();
  title = title.replace(/^\d{1,3}\s*[\.\-_)]\s+/, "").trim();
  title = title.replace(/[\._]/g, " ");
  title = title.replace(/\s*-(Part|Episode|The|Volume|Chapter)\b/i, ": $1");
  title = title.replace(/\s+-\s+/g, ": ");
  title = title.replace(/^\s*-\s*|\s*-\s*$/g, "");
  title = title.replace(/[\(\[\-:,\s]+$/, "").trim();
  title = title.replace(/\s+/g, " ").trim();

  let quality = detectQuality(folderName);
  if (quality === "Unknown" && /FitGirl/i.test(folderName)) quality = "FitGirl Repack";
  else if (quality === "Unknown" && /DODI/i.test(folderName)) quality = "DODI Repack";

  return { title: title || folderName, year, quality };
}
