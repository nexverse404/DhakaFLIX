import type { DhakaEpisode, DhakaSeason } from "./dhakaflix";

export interface EpisodeSelection {
  seasonNumber: number | null;
  episode: DhakaEpisode | null;
}

function firstSelection(seasons: readonly DhakaSeason[]): EpisodeSelection {
  const season = seasons.find((candidate) => candidate.episodes.length > 0) || seasons[0];
  return {
    seasonNumber: season?.seasonNumber ?? null,
    episode: season?.episodes[0] || null,
  };
}

/** Keep the viewer's logical S/E selection across a live folder refresh. */
export function reconcileRefreshedSelection(
  seasons: readonly DhakaSeason[],
  current: EpisodeSelection
): EpisodeSelection {
  if (seasons.length === 0) {
    return { seasonNumber: current.seasonNumber, episode: null };
  }

  const activeSeason = seasons.find(
    (season) => season.seasonNumber === current.seasonNumber
  );
  if (!current.episode) {
    const season = activeSeason || seasons.find((candidate) => candidate.episodes.length > 0) || seasons[0];
    return { seasonNumber: season.seasonNumber, episode: season.episodes[0] || null };
  }

  const ownSeason = seasons.find(
    (season) => season.seasonNumber === current.episode?.seasonNumber
  );
  const currentEpisode = current.episode;
  const match = ownSeason?.episodes.find((episode) =>
    episode.id === currentEpisode.id ||
    episode.streamUrl === currentEpisode.streamUrl || (
      currentEpisode.episodeNumber !== null &&
      currentEpisode.episodeNumber !== undefined &&
      episode.episodeNumber === currentEpisode.episodeNumber
    )
  );
  if (match && ownSeason) {
    return { seasonNumber: ownSeason.seasonNumber, episode: match };
  }
  if (ownSeason && ownSeason.episodes.length > 0) {
    return { seasonNumber: ownSeason.seasonNumber, episode: ownSeason.episodes[0] };
  }

  const fallback = activeSeason || seasons.find((season) => season.episodes.length > 0) || seasons[0];
  return { seasonNumber: fallback.seasonNumber, episode: fallback.episodes[0] || null };
}

/** Selection for the initial snapshot, before any live refresh completes. */
export function initialEpisodeSelection(seasons: readonly DhakaSeason[]): EpisodeSelection {
  return seasons.length > 0 ? firstSelection(seasons) : { seasonNumber: null, episode: null };
}
