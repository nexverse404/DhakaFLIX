import { resolutionHeight } from "./media-classification";

export interface PlayerRenditionCandidate {
  streamUrl: string;
  quality?: string;
  fileName?: string;
}

export interface PlayerRendition {
  streamUrl: string;
  label: string;
  height: number;
  selected: boolean;
}

function candidateHeight(candidate: PlayerRenditionCandidate): number | null {
  // As in detectQuality(), the actual filename wins over a stale catalog label.
  return resolutionHeight(candidate.fileName || "") ?? resolutionHeight(candidate.quality || "");
}

/**
 * Build a Movi quality ladder only from real, distinct-resolution encodes.
 * The explicitly clicked encode wins its resolution slot; alternate releases
 * with the same resolution must not become surprise Auto-quality switches.
 */
export function buildPlayerRenditions(
  selected: PlayerRenditionCandidate,
  candidates: readonly PlayerRenditionCandidate[]
): PlayerRendition[] {
  if (!selected.streamUrl) return [];
  const selectedHeight = candidateHeight(selected);
  // Without a trustworthy height for the clicked file, changing to a ladder
  // could silently replace the user's selection with a different encode.
  if (selectedHeight === null) return [];

  const byHeight = new Map<number, PlayerRenditionCandidate>([
    [selectedHeight, selected],
  ]);
  const usedUrls = new Set([selected.streamUrl]);
  for (const candidate of candidates) {
    if (!candidate.streamUrl || usedUrls.has(candidate.streamUrl)) continue;
    const height = candidateHeight(candidate);
    if (height === null || byHeight.has(height)) continue;
    byHeight.set(height, candidate);
    usedUrls.add(candidate.streamUrl);
  }

  // A single encode is not a quality ladder. Keep the original single-source
  // path so its behavior and startup cost do not change.
  if (byHeight.size < 2) return [];
  return [...byHeight.entries()]
    .sort(([left], [right]) => right - left)
    .map(([height, candidate]) => ({
      streamUrl: candidate.streamUrl,
      label: height === 2160 ? "4K UHD" : `${height}p`,
      height,
      selected: candidate.streamUrl === selected.streamUrl,
    }));
}
