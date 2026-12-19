export interface SoftwareDecodingPlayer {
  currentTime: number;
  paused: boolean;
  startat: number;
  play(): Promise<void>;
  pause(): void;
  enableSoftwareDecoding(): Promise<void>;
}

/**
 * Rebuild with Movi's software decoder without losing the viewer's place or
 * play/pause intent. The first play() is issued in the originating click's
 * gesture; Movi queues it if the rebuild is still loading.
 */
export async function enableSoftwareDecodingAtCurrentPosition(
  player: SoftwareDecodingPlayer,
  isCurrent: () => boolean = () => true
): Promise<void> {
  const resumeTime = Number.isFinite(player.currentTime)
    ? Math.max(0, player.currentTime)
    : 0;
  const resumePlayback = !player.paused;
  player.startat = resumeTime;

  const enabling = player.enableSoftwareDecoding();
  if (resumePlayback) {
    // The awaited call below surfaces any failure that still matters. This
    // early call only preserves intent/user activation during the rebuild.
    void player.play().catch(() => {});
  } else {
    player.pause();
  }

  await enabling;
  // Closing or replacing the modal while the asynchronous rebuild is pending
  // must not seek or restart the disposed element afterwards.
  if (!isCurrent()) return;
  // initializePlayer() normally honors startat itself; only seek if the rebuild
  // did not land at the requested position, avoiding a redundant second seek.
  if (resumeTime > 0 && Math.abs(player.currentTime - resumeTime) > 0.5) {
    player.currentTime = resumeTime;
  }
  if (resumePlayback) await player.play();
  else player.pause();
}
