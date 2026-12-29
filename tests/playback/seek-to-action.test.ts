import { afterEach, describe, expect, it, vi } from 'vitest';

import { DISCUSSION_TRIGGER_DELAY_MS } from '@/lib/choreography/timing';
import { PlaybackEngine } from '@/lib/playback/engine';
import type { Action } from '@/lib/types/action';
import type { Scene } from '@/lib/types/stage';
import type { ActionEngine } from '@/lib/action/engine';
import type { AudioPlayer } from '@/lib/utils/audio-player';

function speech(id: string, text = id): Action {
  return { id, type: 'speech', text } as Action;
}

function scene(actions: Action[]): Scene {
  return {
    id: 'scene-1',
    stageId: 'stage-1',
    type: 'slide',
    title: 'Scene 1',
    order: 1,
    content: { type: 'slide', canvas: {} },
    actions,
  } as unknown as Scene;
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

function createActionEngine() {
  const executions: Array<{ action: Action; silent?: boolean }> = [];
  return {
    executions,
    engine: {
      execute: vi.fn(async (action: Action, options?: { silent?: boolean }) => {
        executions.push({ action, silent: options?.silent });
      }),
      clearEffects: vi.fn(),
      resetPlaybackVisualState: vi.fn(),
    } as unknown as ActionEngine,
  };
}

function createAudioPlayer() {
  let ended: (() => void) | null = null;
  return {
    player: {
      play: vi.fn(async () => true),
      onEnded: vi.fn((callback: () => void) => {
        ended = callback;
      }),
      stop: vi.fn(),
      pause: vi.fn(),
      resume: vi.fn(),
      isPlaying: vi.fn(() => false),
      hasActiveAudio: vi.fn(() => false),
    } as unknown as AudioPlayer,
    fireEnded: () => ended?.(),
  };
}

async function flushPromises() {
  await Promise.resolve();
  await Promise.resolve();
}

describe('PlaybackEngine.seekToAction', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('silently replays the whiteboard prefix and restarts from the target action', async () => {
    const actions = [
      speech('a'),
      { id: 'board', type: 'wb_open' } as Action,
      { id: 'draw', type: 'wb_draw_text', elementId: 'e1', content: 'x' } as Action,
      speech('b'),
      speech('c'),
    ];
    const { engine: actionEngine, executions } = createActionEngine();
    const { player } = createAudioPlayer();
    const onSpeechStart = vi.fn();
    const onProgress = vi.fn();
    const engine = new PlaybackEngine([scene(actions)], actionEngine, player, {
      onSpeechStart,
      onProgress,
    });

    expect(await engine.seekToAction(4, { autoplay: true })).toBe(true);
    await flushPromises();

    expect(executions).toEqual([
      { action: actions[1], silent: true },
      { action: actions[2], silent: true },
    ]);
    expect(onSpeechStart.mock.calls).toEqual([['c']]);
    expect(onProgress.mock.calls.every(([snapshot]) => snapshot.actionIndex === 4)).toBe(true);
    expect(engine.getMode()).toBe('playing');
    engine.stop();
  });

  it('accepts targets past actions that narration-line jumps refuse', async () => {
    const actions = [
      speech('a'),
      { id: 'discuss-1', type: 'discussion', topic: 'Talk' } as Action,
      { id: 'widget-1', type: 'widget_setState', state: {} } as Action,
      speech('b'),
    ];
    const { engine: actionEngine, executions } = createActionEngine();
    const { player } = createAudioPlayer();
    const onSpeechStart = vi.fn();
    const engine = new PlaybackEngine([scene(actions)], actionEngine, player, { onSpeechStart });

    expect(await engine.jumpToAction(3, { autoplay: true })).toBe(false);
    expect(await engine.seekToAction(3, { autoplay: true })).toBe(true);
    await flushPromises();

    // The skipped discussion / widget prefix is not run, only the target speech.
    expect(executions).toEqual([]);
    expect(onSpeechStart.mock.calls).toEqual([['b']]);
    // processNext advances the cursor past the speech it just started.
    expect(engine.getSnapshot().actionIndex).toBe(4);
    engine.stop();
  });

  it('keeps playing when seeking during playback', async () => {
    const actions = [speech('a'), speech('b'), speech('c')];
    const { engine: actionEngine } = createActionEngine();
    const { player } = createAudioPlayer();
    const onSpeechStart = vi.fn();
    const engine = new PlaybackEngine([scene(actions)], actionEngine, player, { onSpeechStart });

    engine.start();
    await flushPromises();
    expect(onSpeechStart.mock.calls).toEqual([['a']]);

    expect(await engine.seekToAction(2)).toBe(true);
    await flushPromises();

    expect(engine.getMode()).toBe('playing');
    expect(engine.getSnapshot().actionIndex).toBe(3);
    expect(onSpeechStart.mock.calls).toEqual([['a'], ['c']]);
    engine.stop();
  });

  it('stays paused on the target when seeking while paused, and resumes from there', async () => {
    const actions = [speech('a'), speech('b'), speech('c')];
    const { engine: actionEngine } = createActionEngine();
    const { player } = createAudioPlayer();
    const onSpeechStart = vi.fn();
    const engine = new PlaybackEngine([scene(actions)], actionEngine, player, { onSpeechStart });

    engine.start();
    await flushPromises();
    engine.pause();
    expect(engine.getMode()).toBe('paused');
    onSpeechStart.mockClear();

    expect(await engine.seekToAction(2)).toBe(true);
    expect(engine.getMode()).toBe('paused');
    expect(engine.getSnapshot().actionIndex).toBe(2);
    expect(onSpeechStart).not.toHaveBeenCalled();

    engine.resume();
    await flushPromises();
    expect(onSpeechStart.mock.calls).toEqual([['c']]);
    engine.stop();
  });

  it('stays idle on the target when seeking before playback, and plays from there on start', async () => {
    const actions = [speech('a'), speech('b'), speech('c')];
    const { engine: actionEngine } = createActionEngine();
    const { player } = createAudioPlayer();
    const onSpeechStart = vi.fn();
    const engine = new PlaybackEngine([scene(actions)], actionEngine, player, { onSpeechStart });

    expect(await engine.seekToAction(2, { autoplay: false })).toBe(true);
    expect(engine.getMode()).toBe('idle');
    expect(engine.getSnapshot().actionIndex).toBe(2);
    expect(onSpeechStart).not.toHaveBeenCalled();

    engine.continuePlayback();
    await flushPromises();
    expect(onSpeechStart.mock.calls).toEqual([['c']]);
    engine.stop();
  });

  it('rejects out-of-range targets and scenes with nothing to play', async () => {
    const { engine: actionEngine, executions } = createActionEngine();
    const { player } = createAudioPlayer();
    const engine = new PlaybackEngine([scene([speech('a'), speech('b')])], actionEngine, player);

    expect(await engine.seekToAction(-1)).toBe(false);
    expect(await engine.seekToAction(2)).toBe(false);
    expect(await engine.seekToAction(0.5)).toBe(false);
    expect(await engine.seekToAction(Number.NaN)).toBe(false);
    expect(executions).toEqual([]);

    const empty = new PlaybackEngine([scene([])], actionEngine, player);
    expect(await empty.seekToAction(0)).toBe(false);
  });

  it('refuses to seek while a live discussion is active', async () => {
    vi.useFakeTimers();
    const actions = [
      speech('a'),
      { id: 'discuss-1', type: 'discussion', topic: 'Talk' } as Action,
      speech('b'),
    ];
    const { engine: actionEngine } = createActionEngine();
    const { player, fireEnded } = createAudioPlayer();
    const onProactiveShow = vi.fn();
    const engine = new PlaybackEngine([scene(actions)], actionEngine, player, { onProactiveShow });

    engine.start();
    await flushPromises();
    fireEnded();
    await flushPromises();
    vi.advanceTimersByTime(DISCUSSION_TRIGGER_DELAY_MS);
    expect(onProactiveShow).toHaveBeenCalledTimes(1);

    engine.confirmDiscussion();
    expect(engine.getMode()).toBe('live');

    expect(await engine.seekToAction(0, { autoplay: true })).toBe(false);
    expect(await engine.seekToAction(2, { autoplay: true })).toBe(false);
    expect(engine.getMode()).toBe('live');
    engine.stop();
  });

  it('discards a seek superseded during whiteboard reconstruction', async () => {
    const actions = [
      speech('a'),
      { id: 'board', type: 'wb_open' } as Action,
      speech('b'),
      speech('c'),
    ];
    const { engine: actionEngine } = createActionEngine();
    const reconstruction = deferred<void>();
    vi.mocked(actionEngine.execute).mockImplementationOnce(() => reconstruction.promise);
    const { player } = createAudioPlayer();
    const onSpeechStart = vi.fn();
    const engine = new PlaybackEngine([scene(actions)], actionEngine, player, { onSpeechStart });

    const stale = engine.seekToAction(3, { autoplay: true });
    expect(await engine.seekToAction(1, { autoplay: true })).toBe(true);
    reconstruction.resolve();
    expect(await stale).toBe(false);

    await flushPromises();
    expect(onSpeechStart.mock.calls).toEqual([['b']]);
    engine.stop();
  });
});
