'use client';

/**
 * Course timeline — the video-player-style progress bar for the classroom dock:
 * elapsed time on the left, a draggable playhead over the whole course in the
 * middle, and the course's total duration on the right, so a learner can see
 * how long the lesson runs and jump to any point on it.
 *
 * The bar polls the playhead ({@link CourseTimelineProps.getPositionMs}) itself
 * instead of receiving it as a prop, so the rest of the classroom does not
 * re-render several times a second while a lecture plays.
 *
 * Seeking is committed on release (pointer up / click / key press); while a
 * pointer is down the bar previews the spot under it with the page it belongs
 * to. The parent maps the chosen time to a scene + narration line.
 */
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
} from 'react';
import { Clock } from 'lucide-react';
import { useI18n } from '@/lib/hooks/use-i18n';
import { cn } from '@/lib/utils';
import type { CourseTimelineChapter } from '@/lib/playback/course-timeline';

/** How often the bar re-reads the playhead. */
const POSITION_POLL_MS = 120;
/** Arrow-key seek step. */
const KEY_STEP_MS = 5_000;
/** PageUp / PageDown seek step. */
const PAGE_STEP_MS = 30_000;
/** After a seek, hold the bar on the chosen point this long so it never flashes back. */
const COMMIT_HOLD_MS = 900;

export interface CourseTimelineProps {
  /** Natural (1×) length of the whole course, in ms. */
  readonly totalMs: number;
  /** Per-scene spans, drawn as chapter ticks and named in the hover bubble. */
  readonly chapters?: readonly CourseTimelineChapter[];
  /** Interaction off (e.g. a discussion owns playback). */
  readonly disabled?: boolean;
  /** Reads the playhead's position on the course clock (ms). */
  readonly getPositionMs: () => number;
  /** Called when the user chooses a new position (drag end, click, key press). */
  readonly onSeek?: (targetMs: number) => void;
  readonly className?: string;
}

/** `mm:ss`, or `h:mm:ss` for a course past an hour. */
export function formatCourseTime(ms: number): string {
  const totalSeconds = Math.max(0, Math.floor((Number.isFinite(ms) ? ms : 0) / 1000));
  const seconds = totalSeconds % 60;
  const minutes = Math.floor(totalSeconds / 60) % 60;
  const hours = Math.floor(totalSeconds / 3600);
  const two = (n: number) => String(n).padStart(2, '0');
  if (hours > 0) return `${hours}:${two(minutes)}:${two(seconds)}`;
  return `${two(minutes)}:${two(seconds)}`;
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(Math.max(value, min), max);
}

function chapterAt(
  chapters: readonly CourseTimelineChapter[] | undefined,
  ms: number,
): CourseTimelineChapter | null {
  if (!chapters || chapters.length === 0) return null;
  for (const chapter of chapters) {
    if (ms >= chapter.startMs && ms < chapter.endMs) return chapter;
  }
  return ms < chapters[0].startMs ? chapters[0] : chapters[chapters.length - 1];
}

export function CourseTimeline({
  totalMs,
  chapters,
  disabled = false,
  getPositionMs,
  onSeek,
  className,
}: CourseTimelineProps) {
  const { t } = useI18n();
  const [positionMs, setPositionMs] = useState(0);
  const [hoverMs, setHoverMs] = useState<number | null>(null);
  const [dragMs, setDragMs] = useState<number | null>(null);
  const [holdMs, setHoldMs] = useState<number | null>(null);
  const trackRef = useRef<HTMLDivElement>(null);
  const draggingRef = useRef(false);
  const holdTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const canSeek = !disabled && totalMs > 0;

  // Follow the playhead.
  useEffect(() => {
    const read = () => {
      const next = clamp(Math.round(getPositionMs()), 0, Math.max(0, totalMs));
      setPositionMs((prev) => (prev === next ? prev : next));
    };
    read();
    const timer = setInterval(read, POSITION_POLL_MS);
    return () => clearInterval(timer);
  }, [getPositionMs, totalMs]);

  useEffect(
    () => () => {
      if (holdTimerRef.current) clearTimeout(holdTimerRef.current);
    },
    [],
  );

  const commit = useCallback(
    (ms: number) => {
      if (!canSeek) return;
      const target = clamp(ms, 0, totalMs);
      setHoldMs(target);
      if (holdTimerRef.current) clearTimeout(holdTimerRef.current);
      holdTimerRef.current = setTimeout(() => {
        holdTimerRef.current = null;
        setHoldMs(null);
      }, COMMIT_HOLD_MS);
      onSeek?.(target);
    },
    [canSeek, onSeek, totalMs],
  );

  const msAtClientX = useCallback(
    (clientX: number): number => {
      const el = trackRef.current;
      if (!el || totalMs <= 0) return 0;
      const rect = el.getBoundingClientRect();
      const ratio = rect.width > 0 ? (clientX - rect.left) / rect.width : 0;
      return Math.round(clamp(ratio, 0, 1) * totalMs);
    },
    [totalMs],
  );

  const handlePointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (!canSeek || event.button !== 0) return;
    event.preventDefault();
    event.currentTarget.focus({ preventScroll: true });
    event.currentTarget.setPointerCapture(event.pointerId);
    const ms = msAtClientX(event.clientX);
    draggingRef.current = true;
    setHoverMs(null);
    setDragMs(ms);
  };

  const handlePointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (!canSeek) return;
    const ms = msAtClientX(event.clientX);
    if (draggingRef.current) {
      setDragMs((prev) => (prev !== null && Math.abs(prev - ms) < 50 ? prev : ms));
    } else {
      setHoverMs((prev) => (prev !== null && Math.abs(prev - ms) < 50 ? prev : ms));
    }
  };

  const handlePointerUp = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (!draggingRef.current) return;
    draggingRef.current = false;
    if (event.currentTarget.hasPointerCapture?.(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
    setDragMs(null);
    commit(msAtClientX(event.clientX));
  };

  const handlePointerCancel = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (!draggingRef.current) return;
    draggingRef.current = false;
    if (event.currentTarget.hasPointerCapture?.(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
    setDragMs(null);
  };

  const handleKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (!canSeek) return;
    let next: number | null = null;
    switch (event.key) {
      case 'ArrowLeft':
      case 'ArrowDown':
        next = positionMs - KEY_STEP_MS;
        break;
      case 'ArrowRight':
      case 'ArrowUp':
        next = positionMs + KEY_STEP_MS;
        break;
      case 'PageDown':
        next = positionMs - PAGE_STEP_MS;
        break;
      case 'PageUp':
        next = positionMs + PAGE_STEP_MS;
        break;
      case 'Home':
        next = 0;
        break;
      case 'End':
        next = totalMs;
        break;
      default:
        return;
    }
    // Also keeps the classroom's global shortcuts (space, arrows, volume) out of the way.
    event.preventDefault();
    commit(next);
  };

  if (totalMs <= 0) return null;

  const previewMs = dragMs ?? holdMs;
  const shownMs = clamp(previewMs ?? positionMs, 0, totalMs);
  const pct = clamp((shownMs / totalMs) * 100, 0, 100);
  const tipMs = dragMs ?? hoverMs;
  const tipChapter = tipMs !== null ? chapterAt(chapters, tipMs) : null;
  const tipPct = tipMs !== null ? clamp((tipMs / totalMs) * 100, 0, 100) : 0;

  return (
    <div
      data-testid="course-timeline"
      className={cn(
        'flex items-center gap-2 h-7 px-3 select-none',
        disabled && 'opacity-50',
        className,
      )}
    >
      <span className="w-10 shrink-0 text-right text-[11px] font-medium tabular-nums text-gray-500 dark:text-gray-400">
        {formatCourseTime(shownMs)}
      </span>

      <div className="relative min-w-0 flex-1">
        <div
          ref={trackRef}
          data-testid="course-timeline-track"
          role="slider"
          tabIndex={canSeek ? 0 : -1}
          aria-label={t('roundtable.timeline.seek')}
          aria-valuemin={0}
          aria-valuemax={Math.round(totalMs)}
          aria-valuenow={Math.round(shownMs)}
          aria-valuetext={formatCourseTime(shownMs)}
          aria-disabled={!canSeek || undefined}
          onPointerDown={handlePointerDown}
          onPointerMove={handlePointerMove}
          onPointerUp={handlePointerUp}
          onPointerCancel={handlePointerCancel}
          onPointerLeave={() => {
            if (!draggingRef.current) setHoverMs(null);
          }}
          onKeyDown={handleKeyDown}
          className={cn(
            'group relative flex h-5 items-center touch-none outline-none',
            canSeek ? 'cursor-pointer' : 'cursor-default',
          )}
        >
          <div className="relative h-1.5 w-full rounded-full bg-gray-200 dark:bg-gray-700">
            <div
              data-testid="course-timeline-fill"
              className="absolute inset-y-0 left-0 rounded-full bg-violet-500 dark:bg-violet-400"
              style={{ width: `${pct}%` }}
            />
          </div>

          {/* Scene boundaries */}
          {(chapters ?? []).slice(1).map((chapter) => {
            if (chapter.startMs <= 0 || chapter.startMs >= totalMs) return null;
            const tickPct = (chapter.startMs / totalMs) * 100;
            return (
              <span
                key={`${chapter.sceneId}-${chapter.startMs}`}
                aria-hidden
                className={cn(
                  'pointer-events-none absolute top-1/2 h-1.5 w-px -translate-y-1/2',
                  tickPct <= pct ? 'bg-white/80' : 'bg-gray-400/60 dark:bg-gray-500/60',
                )}
                style={{ left: `${tickPct}%` }}
              />
            );
          })}

          <span
            data-testid="course-timeline-thumb"
            aria-hidden
            className={cn(
              'pointer-events-none absolute top-1/2 size-3 -translate-x-1/2 -translate-y-1/2 rounded-full bg-violet-500 shadow ring-2 ring-white transition-transform dark:bg-violet-400 dark:ring-gray-800',
              'group-focus-visible:ring-violet-300 dark:group-focus-visible:ring-violet-600',
              dragMs !== null ? 'scale-125' : 'group-hover:scale-110',
            )}
            style={{ left: `${pct}%` }}
          />
        </div>

        {canSeek && tipMs !== null ? (
          <div
            data-testid="course-timeline-tooltip"
            className="pointer-events-none absolute bottom-full z-30 mb-1 -translate-x-1/2 whitespace-nowrap rounded bg-gray-800 px-1.5 py-0.5 text-[10px] font-medium tabular-nums text-white shadow dark:bg-gray-700"
            style={{ left: `${tipPct}%` }}
          >
            {formatCourseTime(tipMs)}
            {tipChapter
              ? ` · ${t('roundtable.timeline.page', { n: tipChapter.sceneIndex + 1 })}`
              : ''}
          </div>
        ) : null}
      </div>

      <span className="flex shrink-0 items-center gap-1 text-[11px] tabular-nums text-gray-500 dark:text-gray-400">
        <Clock className="h-3 w-3" />
        <span>{t('roundtable.timeline.total')}</span>
        <span
          data-testid="course-timeline-total"
          className="font-medium text-gray-600 dark:text-gray-300"
        >
          {formatCourseTime(totalMs)}
        </span>
      </span>
    </div>
  );
}
