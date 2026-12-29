/**
 * Measured narration lengths — how long each stored speech clip really is.
 *
 * The server keeps only the audio bytes, not a duration, so the classroom
 * measures each clip once on the client (from its bytes) and remembers the
 * result for the rest of the page session. The course timeline asks for these
 * to put the total duration on the clock; until a clip has been measured the
 * caller falls back to the shared reading-time estimate, so the bar never
 * waits on the network to appear.
 */
import { measureAudioDuration } from '@/lib/audio/audio-duration';
import { resolveAudioBlob } from '@/lib/media/resolve-audio-bytes';
import { mapWithConcurrency } from '@/lib/utils/concurrency';

/** audioId → natural (1×) duration in ms. */
const cache = new Map<string, number>();
/** audioId → measurement already in flight, so the same clip is never read twice. */
const inFlight = new Map<string, Promise<number | null>>();

/** Measured duration of a clip, or `undefined` while it has not been measured. */
export function getAudioDurationMs(audioId: string): number | undefined {
  return cache.get(audioId);
}

/** Read the clip's bytes and measure its length. Caches a hit; a miss stays uncached. */
export function loadAudioDurationMs(audioId: string): Promise<number | null> {
  const known = cache.get(audioId);
  if (known !== undefined) return Promise.resolve(known);
  const pending = inFlight.get(audioId);
  if (pending) return pending;

  const task = (async (): Promise<number | null> => {
    try {
      const blob = await resolveAudioBlob(audioId);
      if (!blob || blob.size === 0) return null;
      const buffer = await blob.arrayBuffer();
      // measureAudioDuration sniffs magic bytes first, so the type hint is only
      // used when the content is unrecognizable.
      const seconds = measureAudioDuration(buffer, blob.type?.split('/')[1]);
      if (seconds === null || !Number.isFinite(seconds) || seconds <= 0) return null;
      const ms = Math.round(seconds * 1000);
      cache.set(audioId, ms);
      return ms;
    } catch {
      return null;
    } finally {
      inFlight.delete(audioId);
    }
  })();

  inFlight.set(audioId, task);
  return task;
}

export interface EnsureAudioDurationsOptions {
  /** Clips read in parallel. Default 4. */
  concurrency?: number;
  /** Called after each clip settles (hit or miss) so callers can refresh a view. */
  onProgress?: () => void;
  /** Stop starting new work when this turns false (e.g. the view unmounted). */
  shouldContinue?: () => boolean;
}

/**
 * Measure every clip in `audioIds` that is not known yet. Resolves once all
 * have settled; never rejects. Returns how many new lengths were learned.
 */
export async function ensureAudioDurations(
  audioIds: readonly string[],
  options: EnsureAudioDurationsOptions = {},
): Promise<number> {
  const missing = [...new Set(audioIds)].filter((id) => id && !cache.has(id));
  if (missing.length === 0) return 0;

  let learned = 0;
  await mapWithConcurrency(
    missing,
    options.concurrency ?? 4,
    async (audioId) => {
      const ms = await loadAudioDurationMs(audioId);
      if (ms !== null) learned += 1;
      options.onProgress?.();
    },
    { shouldContinue: options.shouldContinue },
  );
  return learned;
}

/** Drop every measured length (tests only). */
export function clearAudioDurationCache(): void {
  cache.clear();
  inFlight.clear();
}
