/**
 * Course timeline — the whole course laid out on one clock, so the classroom
 * can show a video-like progress bar: total duration, where the playhead is,
 * and where a drag on the bar should take the lecture.
 *
 * The layout is the shared choreography expansion ({@link resolveActionTimeline},
 * the same one the video exporter uses), at natural 1× speed: a narration clip
 * lasts its stored audio length (or the deterministic estimate before that
 * length is known), whiteboard beats and discussion dwells count as they play.
 *
 * Pure: no React, no DOM — unit-tested in plain Node.
 */
import { resolveActionTimeline, type TimelineSegment } from '@/lib/choreography';
import type { SpeechAction } from '@/lib/types/action';
import type { Scene } from '@/lib/types/stage';
import { IMPLICIT_WB_OPEN } from '@/lib/choreography/timeline';

/** A scene's span on the course clock, for chapter ticks and hover labels. */
export interface CourseTimelineChapter {
  readonly sceneIndex: number;
  readonly sceneId: string;
  readonly title: string;
  readonly startMs: number;
  readonly endMs: number;
}

export interface CourseTimeline {
  /** Every action laid out in play order. Fire-and-forget effects included. */
  readonly segments: readonly TimelineSegment[];
  /** Natural (1×) total duration of the course, in ms. */
  readonly totalMs: number;
  /** One span per scene. */
  readonly chapters: readonly CourseTimelineChapter[];
}

/** Narration length (ms) of an audio asset, or nullish while it is unknown. */
export type AudioDurationLookup = (audioId: string) => number | null | undefined;

/**
 * Lay the course out on its clock. `getAudioDurationMs` supplies stored
 * narration lengths; without it (or for a clip it does not know) speech falls
 * back to the deterministic reading-time estimate, so the bar is useful from
 * the first paint and tightens as real lengths arrive.
 */
export function buildCourseTimeline(
  scenes: readonly Scene[],
  getAudioDurationMs?: AudioDurationLookup,
): CourseTimeline {
  if (scenes.length === 0) return { segments: [], totalMs: 0, chapters: [] };

  const segments = resolveActionTimeline([...scenes], {
    playbackSpeed: 1,
    // A video's true length is not known here; zero dwell avoids adding the
    // 5-minute safety cap per video to the total.
    onUnresolvedVideoDuration: 'zero',
    getAudioDurationMs: (action) => {
      const audioId = (action as SpeechAction).audioId;
      return audioId && getAudioDurationMs ? (getAudioDurationMs(audioId) ?? null) : null;
    },
  });

  const totalMs = segments.reduce(
    (max, seg) => Math.max(max, seg.startMs + seg.advancesCursorMs),
    0,
  );

  const chapters: CourseTimelineChapter[] = scenes.map((scene, sceneIndex) => {
    const own = segments.find((seg) => seg.sceneIndex === sceneIndex);
    const next = segments.find((seg) => seg.sceneIndex === sceneIndex + 1);
    const startMs = own?.startMs ?? 0;
    const endMs = Math.max(startMs, next?.startMs ?? totalMs);
    return { sceneIndex, sceneId: scene.id, title: scene.title ?? '', startMs, endMs };
  });

  return { segments, totalMs, chapters };
}

/** Every distinct narration audio reference a course plays, in play order. */
export function collectSpeechAudioIds(scenes: readonly Scene[]): string[] {
  const ids = new Set<string>();
  for (const scene of scenes) {
    for (const action of scene.actions ?? []) {
      if (action.type !== 'speech') continue;
      const audioId = (action as SpeechAction).audioId;
      if (audioId) ids.add(audioId);
    }
  }
  return [...ids];
}

/**
 * The blocking segment that covers `targetMs` — the action the lecture is on
 * at that moment. Fire-and-forget effects (spotlight/laser) never hold the
 * cursor, and zero-length beats occupy no time; both are skipped. A time at or
 * past the end lands on the last blocking segment, before the start on the
 * first.
 */
export function findBlockingSegmentAt(
  timeline: CourseTimeline,
  targetMs: number,
): TimelineSegment | null {
  const t = Math.max(0, targetMs);
  let first: TimelineSegment | null = null;
  let last: TimelineSegment | null = null;
  for (const seg of timeline.segments) {
    if (!seg.blocking || seg.advancesCursorMs <= 0) continue;
    first ??= seg;
    if (t < seg.startMs + seg.advancesCursorMs) return seg;
    last = seg;
  }
  return last ?? first;
}

/**
 * The segment the playhead belongs to while the engine is on the action at
 * `(sceneIndex, actionIndex)`. A synthetic implicit whiteboard open shares its
 * index with the action that triggered it; the real action's own segment wins.
 */
export function segmentForAction(
  timeline: CourseTimeline,
  sceneIndex: number,
  actionIndex: number,
): TimelineSegment | null {
  let synthetic: TimelineSegment | null = null;
  for (const seg of timeline.segments) {
    if (seg.sceneIndex !== sceneIndex || seg.actionIndex !== actionIndex) continue;
    if (seg.action === IMPLICIT_WB_OPEN) {
      synthetic ??= seg;
      continue;
    }
    if (seg.blocking) return seg;
    synthetic ??= seg;
  }
  return synthetic;
}

export interface CoursePosition {
  readonly sceneIndex: number;
  readonly actionIndex: number;
  /** Narration time (ms) already elapsed inside the current action, if known. */
  readonly elapsedInActionMs?: number | null;
}

/**
 * Where the playhead sits on the course clock, in ms.
 *
 * - `sceneIndex < 0` means the current page is not one of the course's scenes
 *   yet (the "being generated" page) — the playhead waits at the end.
 * - An action index with no segment left in that scene means the page's lecture
 *   has finished — the playhead sits at the end of that page.
 */
export function coursePositionMs(timeline: CourseTimeline, position: CoursePosition): number {
  if (timeline.totalMs <= 0) return 0;
  if (position.sceneIndex < 0) return timeline.totalMs;
  const seg = segmentForAction(timeline, position.sceneIndex, position.actionIndex);
  if (!seg) {
    const chapter = timeline.chapters[position.sceneIndex];
    return chapter ? chapter.endMs : timeline.totalMs;
  }
  const elapsed = Math.min(Math.max(position.elapsedInActionMs ?? 0, 0), seg.durationMs);
  return Math.min(timeline.totalMs, seg.startMs + elapsed);
}

/** Where a seek should land: the scene, and the action to restart from. */
export interface CourseSeekTarget {
  readonly sceneIndex: number;
  readonly sceneId: string;
  /** `null` when the scene has no actions to run (it only shows). */
  readonly actionIndex: number | null;
}

/** Translate a point on the course clock into a scene + action to restart at. */
export function resolveSeekTarget(
  timeline: CourseTimeline,
  scenes: readonly Scene[],
  targetMs: number,
): CourseSeekTarget | null {
  const seg = findBlockingSegmentAt(timeline, targetMs);
  if (!seg) return null;
  const scene = scenes[seg.sceneIndex];
  if (!scene) return null;
  const actionCount = scene.actions?.length ?? 0;
  if (actionCount === 0) {
    return { sceneIndex: seg.sceneIndex, sceneId: scene.id, actionIndex: null };
  }
  const actionIndex = Math.min(Math.max(seg.actionIndex, 0), actionCount - 1);
  return { sceneIndex: seg.sceneIndex, sceneId: scene.id, actionIndex };
}
