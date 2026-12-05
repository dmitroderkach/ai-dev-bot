import { describe, expect, it } from 'vitest';
import type { ProgressRecord } from '../../types/progress';
import {
  STARTING_STALE_MS,
  STOPPING_STALE_MS,
  syncNote,
  workerAsleepFromRead,
  workerAsleepNow,
  workerLiveness,
  workerReachable,
} from '../SessionState';

const NOW = Date.parse('2026-11-16T22:00:00Z');
const MINUTE_MS = 60_000;
const SECOND_MS = 1000;
const SLOW_RESTORE_MS = 10 * MINUTE_MS;
const EXPECTED_STALE_MS = 15 * MINUTE_MS;
const ago = (ms: number) => new Date(NOW - ms).toISOString();
const NO_DELTA = { lines: [], total: 0, latest: null, timeZone: 'Europe/Warsaw' };

describe('SessionState', () => {
  it('a stopped worker, or a running / starting record nobody refreshed, is asleep', () => {
    expect(workerAsleepNow({ worker: 'stopped', updatedAt: ago(MINUTE_MS) }, NOW)).toBe(true);
    expect(workerAsleepNow({ worker: 'running', updatedAt: ago(MINUTE_MS) }, NOW)).toBe(false);
    expect(workerAsleepNow({ worker: 'running', updatedAt: ago(60 * MINUTE_MS) }, NOW)).toBe(true);
    expect(workerAsleepNow({ worker: 'starting', updatedAt: ago(MINUTE_MS) }, NOW)).toBe(false);
    expect(workerAsleepNow({ worker: 'starting', updatedAt: ago(30 * MINUTE_MS) }, NOW)).toBe(true);
    expect(workerAsleepNow(null, NOW)).toBe(true);
  });

  it('a stopping worker is not asleep: its final save is still to come', () => {
    const stopping: ProgressRecord = { worker: 'stopping', updatedAt: ago(30 * SECOND_MS) };
    expect(workerLiveness(stopping, NOW)).toBe('stopping');
    expect(workerAsleepNow(stopping, NOW)).toBe(false);
    expect(workerReachable(stopping, NOW)).toBe(false);
    const dead: ProgressRecord = {
      worker: 'stopping',
      updatedAt: ago(STOPPING_STALE_MS + SECOND_MS),
    };
    expect(workerLiveness(dead, NOW)).toBe('stale');
    expect(workerAsleepNow(dead, NOW)).toBe(true);
  });

  it('a starting worker is not asleep for its whole stale bound', () => {
    expect(STARTING_STALE_MS).toBe(EXPECTED_STALE_MS);
    expect(workerLiveness({ worker: 'starting', updatedAt: ago(SLOW_RESTORE_MS) }, NOW)).toBe(
      'starting'
    );
    expect(
      workerAsleepNow({ worker: 'starting', updatedAt: ago(STARTING_STALE_MS + SECOND_MS) }, NOW)
    ).toBe(true);
  });

  it('workerAsleepFromRead: a missing record is asleep, a failed read is not', async () => {
    expect(await workerAsleepFromRead(async () => null, NOW)).toBe(true);
    expect(
      await workerAsleepFromRead(
        async () => ({ worker: 'running', updatedAt: ago(SECOND_MS) }),
        NOW
      )
    ).toBe(false);
    expect(
      await workerAsleepFromRead(async () => {
        throw Object.assign(new Error('Access Denied'), { name: 'AccessDenied' });
      }, NOW)
    ).toBe(false);
  });

  it('syncNote: the fast lane gets the memory index and plan titles once (lazy context)', () => {
    const note = syncNote({
      lane: 'fast-lane',
      delta: NO_DELTA,
      progress: null,
      context: { memoryIndex: '- [A](a.md) - one', planTitles: ['p1.md', 'p2.md'] },
    });
    expect(note).toMatch(
      /Memory index \(MEMORY\.md, read a file with memory_read\):\n- \[A\]\(a\.md\) - one/
    );
    expect(note).toMatch(/Saved plans \(read one with plan_read\): p1\.md; p2\.md/);
    expect(syncNote({ lane: 'fast-lane', delta: NO_DELTA, progress: null })).not.toMatch(
      /Memory index/
    );
  });
});
