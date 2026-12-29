import { describe, expect, it } from 'vitest';
import {
  EMPTY_SCENE_DWELL,
  IMPLICIT_WB_OPEN,
  WB_DRAW_MS,
  WB_OPEN_MS,
  estimateSpeechDurationMs,
} from '@/lib/choreography';
import {
  buildCourseTimeline,
  collectSpeechAudioIds,
  coursePositionMs,
  findBlockingSegmentAt,
  resolveSeekTarget,
  segmentForAction,
} from '@/lib/playback/course-timeline';
import type { Action } from '@/lib/types/action';
import type { Scene } from '@/lib/types/stage';

const act = (a: Partial<Action> & { type: string }): Action => a as unknown as Action;
const speech = (id: string, text: string, audioId?: string): Action =>
  act({ id, type: 'speech', text, ...(audioId ? { audioId } : {}) });
const wbDraw = (id: string): Action =>
  act({ id, type: 'wb_draw_text', elementId: 'e1', content: 'x', x: 0, y: 0 });
const sc = (id: string, actions: Action[]): Scene =>
  ({
    id,
    stageId: 's',
    type: 'slide',
    title: `Title ${id}`,
    order: 1,
    content: { type: 'slide', canvas: {} },
    actions,
  }) as unknown as Scene;

// Fixed narration lengths so the math is exact: 4s / 6s / 8s.
const DURATIONS: Record<string, number> = { 'aud-a': 4000, 'aud-b': 6000, 'aud-c': 8000 };
const lookup = (audioId: string): number | undefined => DURATIONS[audioId];

describe('buildCourseTimeline', () => {
  it('returns an empty clock for a course with no scenes', () => {
    expect(buildCourseTimeline([])).toEqual({ segments: [], totalMs: 0, chapters: [] });
  });

  it('lays scenes end to end, using measured audio lengths and the estimate for the rest', () => {
    const scenes = [
      sc('S0', [speech('a', '中'.repeat(40), 'aud-a'), speech('b', 'anything')]),
      sc('S1', [speech('c', '中'.repeat(40), 'aud-c')]),
    ];
    const tl = buildCourseTimeline(scenes, lookup);

    // 'a' uses its measured 4s (not the 6s estimate); 'b' falls back to the estimate.
    const estimateB = estimateSpeechDurationMs('anything');
    expect(tl.totalMs).toBe(4000 + estimateB + 8000);
    expect(tl.chapters).toEqual([
      { sceneIndex: 0, sceneId: 'S0', title: 'Title S0', startMs: 0, endMs: 4000 + estimateB },
      {
        sceneIndex: 1,
        sceneId: 'S1',
        title: 'Title S1',
        startMs: 4000 + estimateB,
        endMs: 4000 + estimateB + 8000,
      },
    ]);
  });

  it('leaves fire-and-forget effects out of the total', () => {
    const scenes = [
      sc('S0', [
        speech('a', 'x', 'aud-a'),
        act({ id: 'sp', type: 'spotlight', elementId: 'e1' }),
        speech('b', 'y', 'aud-b'),
      ]),
    ];
    const tl = buildCourseTimeline(scenes, lookup);
    expect(tl.totalMs).toBe(10_000);
  });

  it('gives a scene without actions its dwell beat, and an unknown video zero dwell', () => {
    const scenes = [
      sc('S0', []),
      sc('S1', [speech('a', 'x', 'aud-a'), act({ id: 'v', type: 'play_video', elementId: 'e1' })]),
    ];
    const tl = buildCourseTimeline(scenes, lookup);
    const dwell = estimateSpeechDurationMs('');
    expect(tl.totalMs).toBe(dwell + 4000);
    expect(tl.chapters[0]).toMatchObject({ startMs: 0, endMs: dwell });
    expect(tl.chapters[1]).toMatchObject({ startMs: dwell, endMs: dwell + 4000 });
  });
});

describe('collectSpeechAudioIds', () => {
  it('lists each narration reference once, in play order', () => {
    const scenes = [
      sc('S0', [speech('a', 'x', 'aud-b'), act({ id: 'w', type: 'wb_open' }), speech('b', 'y')]),
      sc('S1', [speech('c', 'z', 'aud-b'), speech('d', 'w', 'aud-a')]),
    ];
    expect(collectSpeechAudioIds(scenes)).toEqual(['aud-b', 'aud-a']);
  });
});

describe('findBlockingSegmentAt', () => {
  const scenes = [
    sc('S0', [
      speech('a', 'x', 'aud-a'),
      act({ id: 'sp', type: 'spotlight', elementId: 'e1' }),
      speech('b', 'y', 'aud-b'),
    ]),
    sc('S1', [speech('c', 'z', 'aud-c')]),
  ];
  const tl = buildCourseTimeline(scenes, lookup);

  it('finds the action holding the cursor at a time', () => {
    expect(findBlockingSegmentAt(tl, 0)?.action.id).toBe('a');
    expect(findBlockingSegmentAt(tl, 3999)?.action.id).toBe('a');
    // A spotlight shares the clock with the next speech but never holds the cursor.
    expect(findBlockingSegmentAt(tl, 4000)?.action.id).toBe('b');
    expect(findBlockingSegmentAt(tl, 10_000)?.action.id).toBe('c');
  });

  it('clamps before the start and after the end', () => {
    expect(findBlockingSegmentAt(tl, -500)?.action.id).toBe('a');
    expect(findBlockingSegmentAt(tl, tl.totalMs + 5000)?.action.id).toBe('c');
  });

  it('returns null when there is nothing to play', () => {
    expect(findBlockingSegmentAt(buildCourseTimeline([]), 0)).toBeNull();
  });
});

describe('segmentForAction', () => {
  it('prefers the real action over its synthetic whiteboard open', () => {
    const tl = buildCourseTimeline(
      [sc('S0', [speech('a', 'x', 'aud-a'), wbDraw('w1'), speech('b', 'y', 'aud-b')])],
      lookup,
    );
    const seg = segmentForAction(tl, 0, 1);
    expect(seg?.action.id).toBe('w1');
    expect(seg?.action).not.toBe(IMPLICIT_WB_OPEN);
    // The open beat shares the action index and starts where the draw does not.
    const open = tl.segments.find((s) => s.action === IMPLICIT_WB_OPEN);
    expect(open).toMatchObject({ sceneIndex: 0, actionIndex: 1, startMs: 4000 });
    expect(seg).toMatchObject({ startMs: 4000 + WB_OPEN_MS, durationMs: WB_DRAW_MS });
  });

  it('finds the dwell beat of a scene without actions', () => {
    const tl = buildCourseTimeline([sc('S0', []), sc('S1', [speech('a', 'x', 'aud-a')])], lookup);
    const seg = segmentForAction(tl, 0, 0);
    expect(seg?.action).toBe(EMPTY_SCENE_DWELL);
  });

  it('falls back to a fire-and-forget effect when the action has no blocking segment', () => {
    const tl = buildCourseTimeline(
      [
        sc('S0', [
          act({ id: 'sp', type: 'spotlight', elementId: 'e1' }),
          speech('a', 'x', 'aud-a'),
        ]),
      ],
      lookup,
    );
    expect(segmentForAction(tl, 0, 0)?.action.id).toBe('sp');
  });

  it('is null past the end of a scene', () => {
    const tl = buildCourseTimeline([sc('S0', [speech('a', 'x', 'aud-a')])], lookup);
    expect(segmentForAction(tl, 0, 1)).toBeNull();
    expect(segmentForAction(tl, 5, 0)).toBeNull();
  });
});

describe('coursePositionMs', () => {
  const scenes = [
    sc('S0', [speech('a', 'x', 'aud-a'), speech('b', 'y', 'aud-b')]),
    sc('S1', [speech('c', 'z', 'aud-c')]),
  ];
  const tl = buildCourseTimeline(scenes, lookup);

  it('adds the time elapsed inside the current narration', () => {
    expect(coursePositionMs(tl, { sceneIndex: 0, actionIndex: 1, elapsedInActionMs: 1500 })).toBe(
      5500,
    );
    expect(coursePositionMs(tl, { sceneIndex: 1, actionIndex: 0, elapsedInActionMs: 8000 })).toBe(
      tl.totalMs,
    );
  });

  it('sits on the action start when no time has elapsed yet', () => {
    expect(coursePositionMs(tl, { sceneIndex: 1, actionIndex: 0 })).toBe(10_000);
    expect(coursePositionMs(tl, { sceneIndex: 0, actionIndex: 0, elapsedInActionMs: null })).toBe(
      0,
    );
  });

  it('clamps the elapsed time to the action', () => {
    expect(coursePositionMs(tl, { sceneIndex: 0, actionIndex: 0, elapsedInActionMs: 99_999 })).toBe(
      4000,
    );
    expect(coursePositionMs(tl, { sceneIndex: 0, actionIndex: 0, elapsedInActionMs: -10 })).toBe(0);
  });

  it('waits at the end of the page once its lecture is exhausted, or at the very end off-course', () => {
    expect(coursePositionMs(tl, { sceneIndex: 0, actionIndex: 2 })).toBe(10_000);
    expect(coursePositionMs(tl, { sceneIndex: -1, actionIndex: 0 })).toBe(tl.totalMs);
    expect(coursePositionMs(buildCourseTimeline([]), { sceneIndex: -1, actionIndex: 0 })).toBe(0);
  });
});

describe('resolveSeekTarget', () => {
  const scenes = [
    sc('S0', [speech('a', 'x', 'aud-a'), speech('b', 'y', 'aud-b')]),
    sc('S1', []),
    sc('S2', [speech('c', 'z', 'aud-c')]),
  ];
  const tl = buildCourseTimeline(scenes, lookup);
  const dwell = estimateSpeechDurationMs('');

  it('lands on the scene and action playing at the chosen time', () => {
    expect(resolveSeekTarget(tl, scenes, 0)).toEqual({
      sceneIndex: 0,
      sceneId: 'S0',
      actionIndex: 0,
    });
    expect(resolveSeekTarget(tl, scenes, 7900)).toEqual({
      sceneIndex: 0,
      sceneId: 'S0',
      actionIndex: 1,
    });
    expect(resolveSeekTarget(tl, scenes, 10_000 + dwell)).toEqual({
      sceneIndex: 2,
      sceneId: 'S2',
      actionIndex: 0,
    });
  });

  it('reports no action for a scene that only shows', () => {
    expect(resolveSeekTarget(tl, scenes, 10_500)).toEqual({
      sceneIndex: 1,
      sceneId: 'S1',
      actionIndex: null,
    });
  });

  it('clamps to the ends of the course', () => {
    expect(resolveSeekTarget(tl, scenes, -1000)?.actionIndex).toBe(0);
    expect(resolveSeekTarget(tl, scenes, tl.totalMs + 1000)?.sceneId).toBe('S2');
  });

  it('returns null without a timeline', () => {
    expect(resolveSeekTarget(buildCourseTimeline([]), [], 0)).toBeNull();
  });
});
