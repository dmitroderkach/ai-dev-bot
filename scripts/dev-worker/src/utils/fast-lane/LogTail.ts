/** Reading a log's time window from its end, and its events as text for the analyst. */
import type { LogEvent, LogFilterResult } from '../../types/state';
import type { RangePlace } from './UntrustedText';
import type { TextRange } from './TextPages';

const FIRST_SLICE_MS = 5 * 60_000;
const WIDEN_FACTOR = 4;
/** A slice that took less than this may be followed by a wider one, one that took longer than SLOW_MS by a narrower. */
const FAST_MS = 2000;
const SLOW_MS = 8000;
/** The next slice is sized to fill this share of the room left; with less room than the rest of it, the reading ends. */
const FILL_SHARE = 0.8;

/** The bounds of one reading. */
export interface LogTailBounds {
  events: number;
  chars: number;
  /** Read no more once this many events were found (the caller wants only the newest). */
  enough?: number;
  /** Start no slice after this moment (ms since the epoch). */
  until: number;
}

/** The newest part of a window: its events oldest first, complete from `from` to the window's end. */
export interface LogTail {
  events: LogEvent[];
  from: number;
  /** The whole window was read. */
  complete: boolean;
}

/** One slice of the window (both ends inclusive), at most `events` / `chars` of it. */
export type FetchSlice = (
  slice: { start: number; end: number },
  room: { events: number; chars: number }
) => Promise<LogFilterResult>;

const charsOf = (events: LogEvent[]): number =>
  events.reduce((sum, event) => sum + event.message.length, 0);

/**
 * The newest events of a window, though CloudWatch returns events oldest first: the window is read in slices from its
 * end backwards, each slice completely (all its pages), wider ones while they are quick and small. A slice that does not
 * fit into the room left is asked for again narrower, so what is returned never has a gap.
 */
export async function readLogTail(
  fetch: FetchSlice,
  window: { start: number; end: number },
  bounds: LogTailBounds,
  now: () => number = Date.now
): Promise<LogTail> {
  const slices: LogEvent[][] = [];
  const room = { events: bounds.events, chars: bounds.chars };
  let end = window.end;
  let span = FIRST_SLICE_MS;
  const found = () => bounds.events - room.events;
  while (end >= window.start && found() < (bounds.enough ?? Infinity) && now() < bounds.until) {
    const start = Math.max(window.start, end - span);
    const began = now();
    const { events, truncated } = await fetch({ start, end }, room);
    if (truncated && end === start && slices.length) break;
    if (truncated && end > start) {
      // Nearly full already: the rest is for the next call, not for ever narrower slices
      const spare = 1 - FILL_SHARE;
      if (room.events < bounds.events * spare || room.chars < bounds.chars * spare) break;
      const reached = (events.at(-1)?.timestamp ?? end) - start;
      span = Math.max(0, Math.min(Math.floor((end - start) / 2), reached));
      continue;
    }
    // (a truncated first slice of a single millisecond is taken as it is: there is nothing narrower)
    slices.push(events);
    room.events -= events.length;
    room.chars -= charsOf(events);
    const width = end - start + 1;
    end = start - 1;
    if (room.events <= 0 || room.chars <= 0) break;
    const took = now() - began;
    const speed = took > SLOW_MS ? 1 / 2 : took < FAST_MS ? WIDEN_FACTOR : 1;
    // Not wider than what probably still fits, if the log goes on as busy as in this slice
    const fits = Math.min(room.events / (events.length || 1), room.chars / (charsOf(events) || 1));
    span = Math.max(
      1,
      Math.floor(width * Math.min(speed, events.length ? fits * FILL_SHARE : speed))
    );
  }
  const events = slices
    .reverse()
    .flat()
    .sort((a, b) => a.timestamp - b.timestamp);
  return { events, from: end + 1, complete: end < window.start };
}

/** Events as text: where each entry (an event, or a run of identical ones) starts, and its times. */
export interface LogText {
  text: string;
  entries: { start: number; first: number; last: number }[];
}

/** "time message" lines, a run of identical messages as one line with their count and the last one's time. */
export function logText(events: LogEvent[], time: (ms: number) => string): LogText {
  const runs: { message: string; first: number; last: number; count: number }[] = [];
  for (const event of events) {
    const message = event.message.trimEnd();
    const previous = runs.at(-1);
    if (previous?.message === message) {
      previous.count++;
      previous.last = event.timestamp;
    } else runs.push({ message, first: event.timestamp, last: event.timestamp, count: 1 });
  }
  const entries: LogText['entries'] = [];
  const lines: string[] = [];
  let start = 0;
  for (const { message, first, last, count } of runs) {
    const line = `${time(first)} ${message}${count > 1 ? ` (the same line ×${count}, the last at ${time(last)})` : ''}`;
    entries.push({ start, first, last });
    lines.push(line);
    start += line.length + 1;
  }
  return { text: lines.join('\n'), entries };
}

/** A time window as the `logs` tool takes it (`start` / `end`, both inclusive). */
export const windowArguments = (start: number, end: number): string =>
  `start "${new Date(start).toISOString()}", end "${new Date(end).toISOString()}"`;

/** A range of a log text as times and the window that reads it. */
export function logPlace(
  { entries }: LogText,
  { start, end }: TextRange,
  time: (ms: number) => string
): RangePlace {
  // The last entry that starts before the range's end, the first one that reaches into the range
  const last = entries.findLastIndex((entry) => entry.start < end);
  const first = Math.max(
    entries.findLastIndex((entry) => entry.start <= start),
    0
  );
  const from = entries[first].first;
  const to = entries[last].last;
  return { what: `${time(from)}-${time(to)}`, how: windowArguments(from, to) };
}
