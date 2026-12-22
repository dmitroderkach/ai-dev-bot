import { describe, expect, it } from 'vitest';
import type { LogEvent } from '../../../types/state';
import { logPlace, logText, readLogTail, type FetchSlice } from '../LogTail';

const HOUR_MS = 3_600_000;
const END = Date.parse('2026-11-16T20:30:00Z');
const WINDOW = { start: END - 2 * HOUR_MS, end: END };
/** One event a second over the window, the last at its end. */
const EVENTS: LogEvent[] = Array.from({ length: 7201 }, (_, i) => ({
  timestamp: WINDOW.start + i * 1000,
  message: `event ${i}`,
}));
const BOUNDS = { events: 100_000, chars: 10_000_000, until: END };
const time = (ms: number) => new Date(ms).toISOString().slice(11, 19);

/** CloudWatch over `events`: a slice's oldest ones up to the room, and whether there were more. */
function cloudWatch(events: LogEvent[]): { fetch: FetchSlice; slices: number[] } {
  const slices: number[] = [];
  return {
    slices,
    fetch: async ({ start, end }, room) => {
      slices.push(end - start);
      const found = events.filter(({ timestamp }) => timestamp >= start && timestamp <= end);
      return { events: found.slice(0, room.events), truncated: found.length > room.events };
    },
  };
}

describe('LogTail', () => {
  it('reads the whole window, every event once and in order', async () => {
    const { fetch, slices } = cloudWatch(EVENTS);
    const tail = await readLogTail(fetch, WINDOW, BOUNDS, () => 0);
    expect(tail).toEqual({ events: EVENTS, from: WINDOW.start, complete: true });
    expect(slices.length).toBeLessThan(10);
  });

  it('at a bound: the newest events without a gap; the calls after it reach the window start', async () => {
    const { fetch } = cloudWatch(EVENTS);
    const seen: LogEvent[] = [];
    let end = WINDOW.end;
    for (let calls = 0; end >= WINDOW.start; calls++) {
      expect(calls).toBeLessThan(30);
      const tail = await readLogTail(
        fetch,
        { start: WINDOW.start, end },
        { ...BOUNDS, events: 1000 },
        () => 0
      );
      expect(tail.events.length).toBeLessThanOrEqual(1000);
      expect(tail.events.at(-1)?.timestamp).toBe(Math.floor(end / 1000) * 1000);
      expect(tail.complete).toBe(tail.from === WINDOW.start);
      seen.unshift(...tail.events);
      end = tail.from - 1;
    }
    expect(seen).toEqual(EVENTS);
  });

  it('stops at its time bound with what it has so far', async () => {
    const { fetch } = cloudWatch(EVENTS);
    let clock = 0;
    const tail = await readLogTail(fetch, WINDOW, { ...BOUNDS, until: 5 }, () => (clock += 1));
    expect(tail.complete).toBe(false);
    expect(tail.events).toEqual(EVENTS.filter(({ timestamp }) => timestamp >= tail.from));
    expect(tail.events.length).toBeGreaterThan(0);
  });

  it('stops once enough of the newest were found', async () => {
    const { fetch, slices } = cloudWatch(EVENTS);
    const tail = await readLogTail(fetch, WINDOW, { ...BOUNDS, enough: 10 }, () => 0);
    expect(slices).toHaveLength(1);
    expect(tail.events.at(-1)).toEqual(EVENTS.at(-1));
  });

  it('joins a run of identical lines with its count, and names a range by its times', () => {
    const at = (second: number, message: string) => ({ timestamp: END + second * 1000, message });
    const log = logText([at(0, 'poll\n'), at(1, 'poll'), at(2, 'poll'), at(3, 'done')], time);
    expect(log.text).toBe('20:30:00 poll (the same line ×3, the last at 20:30:02)\n20:30:03 done');
    expect(logPlace(log, { start: 0, end: log.text.length }, time)).toEqual({
      what: '20:30:00-20:30:03',
      how: 'start "2026-11-16T20:30:00.000Z", end "2026-11-16T20:30:03.000Z"',
    });
    expect(
      logPlace(log, { start: log.text.indexOf('20:30:03'), end: log.text.length }, time).what
    ).toBe('20:30:03-20:30:03');
  });
});
