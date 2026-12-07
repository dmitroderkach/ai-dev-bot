import type { ScheduledRecord } from '../types/scheduled';
import { newSeriesDraft } from '../utils/schedule/SeriesLifecycle';

/** The owner zone of the series tests. */
export const WARSAW = 'Europe/Warsaw';
/** Wednesday, 17:00 in Warsaw. */
export const SERIES_NOW = Date.parse('2026-12-02T16:00:00Z');
const HALF = 0.5;

/** Every Monday at 09:00. */
export const MONDAYS = { freq: 'weekly', byWeekday: ['MO'], time: '09:00' };

/** A draft series created at SERIES_NOW in Warsaw. */
export function seriesDraft(repeat: unknown = MONDAYS, text = 'Check PRs'): ScheduledRecord {
  const { record, error } = newSeriesDraft(
    { repeat, text },
    { now: SERIES_NOW, zone: WARSAW, random: () => HALF }
  );
  if (!record) throw new Error(`no draft: ${error}`);
  return record;
}

/** A draft far in the future, created now, so the real clock of the buttons does not matter. */
export function futureSeriesDraft(id = '20261202T160000-7'): ScheduledRecord {
  return {
    ...seriesDraft({ ...MONDAYS, start: '2099-01-05' }),
    id,
    createdAt: new Date().toISOString().replace(/\.\d+Z$/, 'Z'),
  };
}
