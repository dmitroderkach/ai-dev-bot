import { describe, expect, it } from 'vitest';
import { renderStatus, taskLabel, TASK_LABEL_CHARS, workerView } from '../StatusView';

const NOW = Date.parse('2026-11-16T22:00:00Z');
const LONG_TASK = 'x'.repeat(60);
const ago = (ms: number) => new Date(NOW - ms).toISOString();
const TEN_SECONDS_MS = 10_000;

describe('StatusView', () => {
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
    expect(renderStatus({ worker: busy }, { modes: {} })).toMatch(
      /працює над «Розбери логи Лямбди»/
    );
  });

  it('shows a stopping worker as falling asleep', () => {
    const worker = workerView(
      { state: 'busy', model: 'opus' },
      { progress: { worker: 'stopping', updatedAt: ago(TEN_SECONDS_MS) }, stored: {}, now: NOW }
    );
    expect(worker.state).toBe('stopping');
    expect(renderStatus({ worker }, { modes: {} }).split('\n')[0]).toMatch(/^😴/);
  });
});
