export interface MoviAudioContextOwner {
  player?: {
    audioRenderer?: { audioContext?: AudioContext | null } | null;
  } | null;
}

/** Read the runtime field that Movi's declarations keep private. */
export function ownedAudioContext(player: unknown): AudioContext | null {
  return (player as MoviAudioContextOwner | null)?.player?.audioRenderer?.audioContext ?? null;
}

/**
 * Plan ownership before a player is disposed. Source replacement/retry keeps the
 * shared context for the next keyed session; final close/unmount closes the last
 * retained context even when the player ref has already been cleared.
 */
export function planAudioContextDisposal(
  player: unknown,
  retainedContext: AudioContext | null,
  closeFinal: boolean,
) {
  const currentContext = ownedAudioContext(player);
  const retained = currentContext ?? retainedContext;
  return {
    retainedContext: closeFinal ? null : retained,
    contextToClose: closeFinal ? retained : null,
  };
}

export async function closeMoviAudioContext(context: AudioContext | null) {
  if (!context || context.state === "closed") return;
  try {
    await context.close();
  } catch {
    // A context already closed by the browser needs no further cleanup.
  }
}
