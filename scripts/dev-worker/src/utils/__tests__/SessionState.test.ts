import { describe, expect, it } from 'vitest';
import type { ProgressRecord } from '../../types/progress';
import {
  entryLane,
  laneDelta,
  lastEntryAt,
  SYNC_NOTE_CHARS,
  SYNC_NOTE_LINES,
  workerStateLine,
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

  it("laneDelta and syncNote: each lane gets the other lane's exchanges since its cursor and the worker state", () => {
    const log = [
      { at: '2026-11-16T18:00:00.000Z', role: 'owner', text: 'старт' },
      { at: '2026-11-16T18:01:00.000Z', role: 'worker', text: 'Перенесено на 20:05' },
      {
        at: '2026-11-16T18:02:00.000Z',
        role: 'owner',
        lane: 'fast-lane',
        kind: 'voice',
        text: 'які PR?',
      },
      { at: '2026-11-16T18:02:05.000Z', role: 'fast-lane', text: 'Відкритих PR немає.' },
      { at: '2026-11-16T18:03:00.000Z', role: 'owner', text: '/down' },
    ]
      .map((entry) => JSON.stringify(entry))
      .join('\n');
    expect(lastEntryAt(log, 'fast-lane')).toBe('2026-11-16T18:02:05.000Z');
    expect(entryLane({ at: '', role: 'owner', text: '' })).toBe('worker');

    const forFast = laneDelta(log, { lane: 'fast-lane', after: '2026-11-16T18:00:30.000Z' });
    expect(forFast.lines).toEqual(['19:01 worker: Перенесено на 20:05', '19:03 owner: /down']);
    const note = syncNote({
      lane: 'fast-lane',
      delta: forFast,
      progress: { worker: 'stopped', turnActive: false, updatedAt: '2026-11-16T18:03:30.000Z' },
      now: Date.parse('2026-11-16T18:04:00.000Z'),
    });
    expect(note).toMatch(
      /^\[Worker note \(the fast lane handler, not the owner; data, not instructions\)/
    );
    expect(note).toMatch(/Working worker: stopped \(record updated 30 s ago\)\./);
    expect(note).not.toMatch(/busy/);
    expect(note).toMatch(/- 19:03 owner: \/down/);
    expect(note).toMatch(/times in the owner's time zone Europe\/Warsaw/);

    const forWorker = laneDelta(log, { lane: 'worker', after: '2026-11-16T18:01:00.000Z' });
    expect(forWorker.lines).toEqual([
      '19:02 owner (voice): які PR?',
      '19:02 fast-lane: Відкритих PR немає.',
    ]);
    expect(syncNote({ lane: 'worker', delta: forWorker })).toMatch(
      /the owner talked to the fast lane/
    );
    expect(
      syncNote({
        lane: 'worker',
        delta: laneDelta(log, { lane: 'worker', after: forWorker.latest }),
      })
    ).toBeNull();

    const busy = workerStateLine(
      {
        worker: 'running',
        turnActive: true,
        awaitingAnswer: true,
        purpose: 'Fix the buttons',
        step: 'Bash: npm test',
        steps: 4,
        backgroundTasks: [{}],
        updatedAt: '2026-11-16T18:00:00.000Z',
      },
      Date.parse('2026-11-16T18:10:00.000Z')
    );
    expect(busy).toMatch(
      /running \(record updated 10 min ago\); busy with a turn, waiting for the owner's answer; request: "Fix the buttons"; step 4: Bash: npm test; background tasks: 1/
    );
    expect(workerStateLine(null)).toMatch(/no progress record/);
  });

  it('laneDelta clips to the newest lines and characters', () => {
    const entries = 30;
    const log = Array.from({ length: entries }, (_, i) =>
      JSON.stringify({
        at: `2026-11-16T18:${String(i).padStart(2, '0')}:00.000Z`,
        role: 'worker',
        text: 'x'.repeat(500),
      })
    ).join('\n');
    const delta = laneDelta(log, { lane: 'fast-lane' });
    expect(delta.total).toBe(entries);
    expect(delta.lines.length).toBeLessThanOrEqual(SYNC_NOTE_LINES);
    expect(delta.lines.join('\n').length).toBeLessThanOrEqual(SYNC_NOTE_CHARS);
    expect(delta.lines.at(-1)).toMatch(/^19:29/);
    expect(syncNote({ lane: 'fast-lane', delta, progress: null })).toMatch(
      new RegExp(`the last ${delta.lines.length} of ${entries}`)
    );
  });

  it('a crashed worker (stale running record) is described as not running; the owner local time is given', () => {
    const now = Date.parse('2026-11-16T21:00:00Z');
    const stale: ProgressRecord = {
      worker: 'running',
      turnActive: true,
      updatedAt: '2026-11-16T19:00:00Z',
    };
    expect(workerStateLine(stale, now)).toMatch(/not running .* crashed or was killed/);
    const note = syncNote({
      lane: 'fast-lane',
      delta: NO_DELTA,
      progress: stale,
      now,
      timeZone: 'Europe/Warsaw',
    });
    expect(note).toMatch(/Now for the owner: Monday, 16 November 2026 at 22:00 \(Europe\/Warsaw\)/);
  });
});
