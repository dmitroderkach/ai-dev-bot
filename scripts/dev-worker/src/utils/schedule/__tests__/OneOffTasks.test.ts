import { describe, expect, it } from 'vitest';
import { localToUtc, newScheduledTask } from '../OneOffTasks';
import { validTaskId } from '../ScheduledRecords';

const CREATED = new Date('2026-11-16T10:00:00Z');
const HALF = 0.5;

describe('ScheduledTasks', () => {
  it('turns local time to UTC across daylight saving time', () => {
    expect(localToUtc('2026-12-21 10:00', 'Europe/Warsaw')?.toISOString()).toBe(
      '2026-12-21T09:00:00.000Z'
    );
    expect(localToUtc('2026-07-01 10:00', 'Europe/Warsaw')?.toISOString()).toBe(
      '2026-07-01T08:00:00.000Z'
    );
    expect(localToUtc('2026-07-01 10:00', 'Europe/Kyiv')?.toISOString()).toBe(
      '2026-07-01T07:00:00.000Z'
    );
    expect(localToUtc('nonsense', 'Europe/Warsaw')).toBeNull();
    expect(localToUtc('2026-07-01 10:00', 'Mars/Base')).toBeNull();
  });

  it('makes a one-off task with an id of its creation time; refuses an empty text', () => {
    const { task } = newScheduledTask(
      { when: '2026-12-21 10:00', text: ' x ' },
      { now: CREATED, random: () => HALF }
    );
    expect(task?.id).toBe('20261116T100000-16384');
    expect(task?.text).toBe('x');
    expect(validTaskId(task?.id)).toBe(task?.id);
    expect(validTaskId('x/../y')).toBeNull();
    expect(newScheduledTask({ when: '2026-12-21 10:00', text: '' }).error).toMatch(/empty/);
  });
});
