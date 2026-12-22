import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createTranslator, useRealTimers } from '../../../test-utils';
import type { ProgressRecord } from '../../../types/progress';
import {
  currentWindows,
  mergeStatus,
  rateWindows,
  renderStatus,
  taskLabel,
  TASK_LABEL_CHARS,
  workerView,
  type LaneFigures,
} from '../StatusView';

const i18n = createTranslator();

const NOW = Date.parse('2026-11-16T17:00:00Z');
const NOW_SECONDS = NOW / 1000;
const LONG_TASK = 'x'.repeat(60);
const ago = (ms: number) => new Date(NOW - ms).toISOString();
const TEN_SECONDS_MS = 10_000;

describe('StatusView', () => {
  beforeEach(() => {
    vi.useFakeTimers({ now: NOW });
  });

  afterEach(useRealTimers);

  it('a window over its limit: 100% with the mark, never more', () => {
    const windows = {
      five_hour: { utilization: 1.02, resetsAt: NOW_SECONDS + 60 },
      seven_day: { utilization: 0.4, resetsAt: null },
    };
    const text = renderStatus(i18n, { fastLane: { ctx: 103 }, shared: { windows } });
    expect(text.split('\n')[0]).toContain('ctx 100%❗ · 5h 100%❗ · wk 40%');
    expect(text).not.toMatch(/10[1-9]%/);
  });

  it('a window whose reset has passed: neither its percent nor its reset is shown', () => {
    const windows = {
      five_hour: { utilization: 1.02, resetsAt: NOW_SECONDS },
      seven_day: { utilization: 0.4, resetsAt: NOW_SECONDS + 1 },
    };
    expect(currentWindows(windows)).toEqual({ seven_day: windows.seven_day });
    const text = renderStatus(i18n, { shared: { windows } });
    expect(text).toContain('5h ? · wk 40%');
    expect(text).toContain('5 h ↻?');
  });

  describe('the model that really runs', () => {
    const IMAGE = 'v1.2.0';
    const OPUS = { set: 'opus', id: 'claude-opus-5-6', version: IMAGE };
    const SONNET = { set: 'sonnet', id: 'claude-sonnet-5-6', version: IMAGE };
    const render = (worker: LaneFigures, nextWorkerVersion = IMAGE) =>
      renderStatus(i18n, {
        worker: { version: IMAGE, runningModel: OPUS, ...worker },
        fastLane: { model: 'sonnet', runningModel: SONNET },
        shared: { nextWorkerVersion },
      });

    it('an alias: its version in the first line, the full id in the lines of both parts', () => {
      const text = render({ state: 'running', model: 'opus' });
      expect(text.split('\n')[0]).toContain('opus 5.6 · ⚡sonnet 5.6');
      expect(text).toContain('opus (claude-opus-5-6) · effort');
      expect(text).toContain('sonnet (claude-sonnet-5-6) · effort');
    });

    it('a full id set: short in the first line, once in the line below', () => {
      const model = 'claude-opus-5-5';
      const text = render({
        state: 'running',
        model,
        runningModel: { set: model, id: model, version: IMAGE },
      });
      expect(text.split('\n')[0]).toContain('opus 5.5 · ⚡');
      expect(text).toContain('· claude-opus-5-5 · effort');
    });

    it('set to another model meanwhile: the old id is not shown for it', () => {
      const text = render({ state: 'stopped', model: 'fable' });
      expect(text.split('\n')[0]).toContain('fable · ⚡');
      expect(text).toContain('· fable · effort');
    });

    it('asleep: the last id while the next start runs the same image, the alias alone after an update', () => {
      expect(render({ state: 'stopped', model: 'opus' })).toContain('opus (claude-opus-5-6)');
      expect(render({ state: 'stopped', model: 'opus' }, 'v1.3.0')).toContain('· opus · effort');
    });

    it('mergeStatus: a redraw without a session keeps the last known one', () => {
      const first = mergeStatus(null, {
        lane: 'fastLane',
        figures: { model: 'sonnet', runningModel: SONNET },
      });
      const next = mergeStatus(first, { lane: 'fastLane', figures: { model: 'sonnet' } });
      expect(next.fastLane?.runningModel).toEqual(SONNET);
    });
  });

  it('taskLabel: the task of a busy worker without the notes, clipped', () => {
    expect(
      taskLabel(
        '[Handed over by the fast lane (x).]\n\nTask: Fix the pinned status card bug for good\n\n[Context: y]'
      )
    ).toBe('Fix the pinned status card bug for good');
    expect(taskLabel('Перевір CI\nі ще щось')).toBe('Перевір CI');
    expect(taskLabel(LONG_TASK)).toHaveLength(TASK_LABEL_CHARS);
    expect(taskLabel('[Worker note: only a note]')).toBeNull();
    expect(taskLabel(null)).toBeNull();
  });

  it("shows the busy worker's task in the pinned status", () => {
    const busy = workerView(
      { state: 'busy', model: 'opus' },
      {
        progress: {
          worker: 'running',
          turnActive: true,
          updatedAt: '2026-11-16T20:00:00Z',
          purpose: 'Розбери логи Лямбди',
        },
        stored: {},
        now: Date.parse('2026-11-16T20:01:00Z'),
      }
    );
    expect(busy.task).toBe('Розбери логи Лямбди');
    expect(renderStatus(i18n, { worker: busy }, { modes: {} })).toMatch(
      /working on “Розбери логи Лямбди”/
    );
  });

  it('shows a stopping worker as falling asleep', () => {
    const worker = workerView(
      { state: 'busy', model: 'opus' },
      { progress: { worker: 'stopping', updatedAt: ago(TEN_SECONDS_MS) }, stored: {}, now: NOW }
    );
    expect(worker.state).toBe('stopping');
    expect(renderStatus(i18n, { worker }, { modes: {} }).split('\n')[0]).toMatch(/^🇬🇧😴/);
  });

  it('pinned status of both lanes: each lane writes its section, the message shows both and the shared lines once', () => {
    const now = new Date('2026-11-16T18:00:00Z');
    let record = mergeStatus(null, {
      lane: 'worker',
      figures: { state: 'busy', mode: 'bypass', model: 'opus', effort: null, ctx: 41.6 },
      shared: {
        windows: { five_hour: { utilization: 0.12, resetsAt: 1794859200 } },
        voice: { mode: 'auto', model: 'chirp3', name: 'Aoede' },
        timeZone: 'Europe/Warsaw',
        scheduled: 2,
        speech: '$1.20/10',
      },
      now,
    });
    record = mergeStatus(
      { ...record, statusMessageId: 42 },
      {
        lane: 'fastLane',
        figures: { model: 'sonnet', effort: 'low', ctx: 8, lastAnswerAt: '2026-11-16T18:05:00Z' },
        shared: {
          windows: { seven_day: { utilization: 0.3, resetsAt: null } },
          speech: undefined,
          scheduled: 1,
        },
        now,
      }
    );
    expect(record.statusMessageId).toBe(42);
    expect(record.worker?.model).toBe('opus');
    expect(record.shared?.speech).toBe('$1.20/10');
    expect(Object.keys(record.shared?.windows ?? {})).toEqual(['five_hour', 'seven_day']);
    const text = renderStatus(i18n, record, {
      timeZone: 'Europe/Warsaw',
      modes: { bypass: { emoji: '🚀' } },
      voiceModels: { chirp3: { label: 'Chirp 3 HD' } },
    });
    expect(text.split('\n')[0]).toBe(
      '🇬🇧🔵🚀 opus · ctx 42% · ⚡sonnet ctx 8% · 5h 12% · wk 30% · 🔊$1.20/10'
    );
    expect(text).toMatch(
      /🛠 Worker: 🔵 working on a task · mode bypass · opus · effort default · ctx 42%/
    );
    expect(text).toMatch(/⚡ Fast lane: sonnet · effort low · ctx 8% · answer 19:05/);
    expect(text).toMatch(/🔊 auto · Chirp 3 HD · Aoede/);
    expect(text).toMatch(/🕐 Europe\/Warsaw · ⏰ 1/);
    expect(text.match(/5 h /g)).toHaveLength(1);
    // The same status in Ukrainian: the words of before
    const ukrainian = renderStatus(createTranslator('uk'), record, {
      timeZone: 'Europe/Warsaw',
      modes: { bypass: { emoji: '🚀' } },
      voiceModels: { chirp3: { label: 'Chirp 3 HD' } },
    });
    expect(ukrainian.split('\n')[0]).toBe(
      '🇺🇦🔵🚀 opus · ctx 42% · ⚡sonnet ctx 8% · 5г 12% · тж 30% · 🔊$1.20/10'
    );
    expect(ukrainian).toMatch(
      /🛠 Воркер: 🔵 працює над задачею · режим bypass · opus · effort default · ctx 42%/
    );
    expect(ukrainian).toMatch(/⚡ Лямбда: sonnet · effort low · ctx 8% · відповідь 19:05/);
    expect(ukrainian.match(/5 год/g)).toHaveLength(1);

    const stopped = mergeStatus(record, {
      lane: 'worker',
      figures: { state: 'stopped', since: '2026-11-16T18:30:00Z', mode: 'bypass', model: 'opus' },
      now,
    });
    expect(renderStatus(i18n, stopped)).toMatch(/💤 asleep since 19:30/);
    expect(renderStatus(i18n, stopped)).toMatch(/⚡ Fast lane: sonnet/);
    expect(renderStatus(createTranslator('uk'), stopped)).toMatch(/💤 спить з 19:30/);
    expect(
      rateWindows({ unifiedWindows: { five_hour: { utilization: 0.5, resetsAt: 1 } } })
    ).toEqual({
      five_hour: { utilization: 0.5, resetsAt: 1 },
    });
    expect(rateWindows({ rateLimitType: 'seven_day', utilization: 0.2 })).toEqual({
      seven_day: { utilization: 0.2, resetsAt: null },
    });
  });

  it('the first line shows the fast lane context only when known', () => {
    const first = (fastLane: LaneFigures) =>
      renderStatus(i18n, { fastLane }, { modes: {} }).split('\n')[0];
    expect(first({ model: 'sonnet', ctx: 3.6 })).toMatch(/⚡sonnet ctx 4% · /);
    expect(first({ model: 'sonnet' })).toMatch(/⚡sonnet · /);
    expect(first({ model: 'sonnet' })).not.toMatch(/ctx/);
  });

  it('workerView: the state from the progress record, stored settings while the worker sleeps', () => {
    const now = Date.parse('2026-11-16T19:30:00Z');
    const stored = { mode: 'bypass', model: 'opus', effort: 'high' };
    const live: LaneFigures = {
      state: 'busy',
      mode: 'auto',
      model: 'sonnet',
      effort: 'low',
      ctx: 21,
    };
    // No worker section yet and a progress record of an older worker image (no worker field)
    const legacy = workerView(undefined, {
      progress: { updatedAt: '2026-11-16T17:00:00Z', turnActive: true },
      stored,
      now,
    });
    expect(legacy.state).toBe('stopped');
    expect([legacy.mode, legacy.model, legacy.effort]).toEqual(['bypass', 'opus', 'high']);
    expect(renderStatus(i18n, { worker: legacy }, { modes: {} })).toMatch(
      /Worker: 💤 asleep since .* mode bypass · opus · effort high/
    );
    const stopped = workerView(live, {
      progress: { worker: 'stopped', updatedAt: '2026-11-16T19:20:00Z' },
      stored,
      now,
    });
    expect([stopped.state, stopped.since, stopped.model]).toEqual([
      'stopped',
      '2026-11-16T19:20:00Z',
      'opus',
    ]);
    const busy = workerView(live, {
      progress: { worker: 'running', turnActive: true, updatedAt: '2026-11-16T19:29:00Z' },
      stored,
      now,
    });
    expect([busy.state, busy.model, busy.ctx]).toEqual(['busy', 'sonnet', 21]);
    const idle = workerView(live, {
      progress: { worker: 'running', turnActive: false, updatedAt: '2026-11-16T19:29:00Z' },
      stored,
      now,
    });
    expect(idle.state).toBe('running');
    // A fresh record without the field (unknown): the last section's state stays
    expect(
      workerView(live, { progress: { updatedAt: '2026-11-16T19:29:00Z' }, stored, now }).state
    ).toBe('busy');
  });

  it('workerView: starting from the record (fresh only) and right after a hand-over to a sleeping worker', () => {
    const now = Date.parse('2026-11-16T20:30:00Z');
    const stored = { mode: 'bypass', model: 'opus', effort: 'high' };
    const starting = workerView(undefined, {
      progress: { worker: 'starting', updatedAt: '2026-11-16T20:29:40Z' },
      stored,
      now,
    });
    expect([starting.state, starting.since, starting.model]).toEqual([
      'starting',
      '2026-11-16T20:29:40Z',
      'opus',
    ]);
    const text = renderStatus(i18n, { worker: starting }, { modes: {} });
    expect(text.split('\n')[0]).toMatch(/^🇬🇧⏳/);
    expect(text).toMatch(/Worker: ⏳ starting since /);
    // A start that never finished: asleep after 15 minutes (three missed heartbeats)
    expect(
      workerView(undefined, {
        progress: { worker: 'starting', updatedAt: '2026-11-16T20:14:00Z' },
        stored,
        now,
      }).state
    ).toBe('stopped');
    // The fast lane handed a task over after the worker's last stop: starting for 3 minutes
    const stoppedRecord: ProgressRecord = { worker: 'stopped', updatedAt: '2026-11-16T19:00:00Z' };
    const handed = workerView(undefined, {
      progress: stoppedRecord,
      stored,
      now,
      handoverAt: '2026-11-16T20:29:00Z',
    });
    expect([handed.state, handed.since]).toEqual(['starting', '2026-11-16T20:29:00Z']);
    expect(
      workerView(undefined, {
        progress: stoppedRecord,
        stored,
        now,
        handoverAt: '2026-11-16T20:20:00Z',
      }).state
    ).toBe('stopped');
    // A hand-over older than the worker's own record changes nothing
    expect(
      workerView(undefined, {
        progress: { worker: 'stopped', updatedAt: '2026-11-16T20:29:30Z' },
        stored,
        now,
        handoverAt: '2026-11-16T20:29:00Z',
      }).state
    ).toBe('stopped');
    // Running wins over a recent hand-over
    expect(
      workerView(
        { state: 'busy', model: 'opus' },
        {
          progress: { worker: 'running', turnActive: true, updatedAt: '2026-11-16T20:29:50Z' },
          stored,
          now,
          handoverAt: '2026-11-16T20:29:00Z',
        }
      ).state
    ).toBe('busy');
  });

  it('a crashed worker (stale running record) is shown asleep', () => {
    const now = Date.parse('2026-11-16T21:00:00Z');
    const stale: ProgressRecord = {
      worker: 'running',
      turnActive: true,
      updatedAt: '2026-11-16T19:00:00Z',
    };
    expect(
      workerView({ state: 'busy', model: 'opus' }, { progress: stale, stored: {}, now }).state
    ).toBe('stopped');
  });

  it('asleep on a server kept to its billed hour (Hetzner): until when, while still ahead', () => {
    const now = Date.parse('2026-11-16T19:40:00Z');
    const progress: ProgressRecord = {
      updatedAt: '2026-11-16T19:30:00Z',
      worker: 'stopped',
      serverUntil: '2026-11-16T20:24:00Z',
    };
    const held = workerView(undefined, { progress, stored: {}, now });
    expect(held.serverUntil).toBe('2026-11-16T20:24:00Z');
    const record = mergeStatus({}, { lane: 'worker', figures: held, now: new Date(now) });
    expect(renderStatus(createTranslator('en'), record)).toMatch(
      /💤 asleep since 20:30, its server stays until 21:24/
    );
    // Once that time has passed: asleep, as anywhere
    const later = workerView(undefined, {
      progress,
      stored: {},
      now: Date.parse('2026-11-16T20:30:00Z'),
    });
    expect(later.serverUntil).toBeUndefined();
  });
});
