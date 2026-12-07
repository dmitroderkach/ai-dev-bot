import { beforeEach, describe, expect, it, vi } from 'vitest';
import { StateStore } from '../../../../clients/aws/StateStore';
import type { Container } from '../../../../di/container';
import { SeriesConfirmations } from '../../../../services/schedule/SeriesConfirmations';
import {
  createTestContainer,
  futureSeriesDraft,
  SERIES_NOW,
  seriesDraft,
  WARSAW,
} from '../../../../test-utils';
import { scheduledKey } from '../../../../utils/schedule/ScheduledRecords';
import { activateSeries, MAX_SERIES } from '../../../../utils/schedule/SeriesLifecycle';
import { ScheduleTools } from '../ScheduleTools';
import { bindToolsFixture, type ToolsFixture } from '../../__tests__/__mocks__/AssistantTools.mock';

const SETTINGS = { 'state/settings.json': JSON.stringify({ shared: { timeZone: WARSAW } }) };

describe('ScheduleTools: recurring scheduled tasks', () => {
  let container: Container;
  let fixture: ToolsFixture;
  let schedule: ScheduleTools;
  let announced: string[];

  /** The tools on the state given, at SERIES_NOW; confirmations recorded, not sent. */
  function build(objects: Record<string, string> = SETTINGS): void {
    container = createTestContainer();
    fixture = bindToolsFixture(container, objects);
    announced = [];
    vi.spyOn(
      container.get<SeriesConfirmations>(SeriesConfirmations),
      'announce'
    ).mockImplementation(async (id) => {
      announced.push(id);
      return true;
    });
    schedule = container.get(ScheduleTools);
    schedule['now'] = () => SERIES_NOW;
  }

  const json = (key: string) => JSON.parse(fixture.bucket.read(key) ?? 'null');

  beforeEach(() => build());

  it('schedule_add with repeat writes a draft and the handler announces it; list, update, skip, pause, resume, cancel', async () => {
    const added = await schedule.scheduleAdd({
      text: 'Check PRs',
      repeat: { freq: 'weekly', byWeekday: ['MO'], time: '09:00' },
    });
    expect(added).toMatch(/^Draft series \d{8}T\d{6}-\d+: every Monday at 09:00/);
    const id = announced[0];
    const key = scheduledKey(id);
    expect(json(key).state).toBe('draft');
    expect(await schedule.scheduleList()).toMatch(/\tseries\tdraft\tevery Monday at 09:00/);
    // Pause / skip need an active series
    expect(await schedule.schedulePause({ id })).toMatch(/Not paused/);
    // The owner's ✅ (here: written as the button would)
    fixture.bucket.objects.delete(key);
    await container
      .get<StateStore>(StateStore)
      .put(
        key,
        JSON.stringify(activateSeries({ ...seriesDraft(), id }, SERIES_NOW, WARSAW).record)
      );
    expect(await schedule.scheduleSkip({ id })).toMatch(
      /Skipped 2026-12-07; next 2026-12-14T08:00:00Z/
    );
    expect(await schedule.schedulePause({ id })).toBe(`Paused ${id}.`);
    expect(await schedule.scheduleResume({ id })).toMatch(/^Resumed .* next 2026-12-14T08:00:00Z/);
    expect(await schedule.scheduleUpdate({ id, text: 'Summarize PRs' })).toMatch(
      /waits for the owner's ✅/
    );
    expect(json(key).pending.text).toBe('Summarize PRs');
    expect(json(key).text).toBe('Check PRs');
    expect(announced).toEqual([id, id]);
    expect(await schedule.scheduleCancel({ id })).toBe(`Cancelled ${id}.`);
    expect(fixture.bucket.read(key)).toBeNull();
    expect(
      await schedule.scheduleAdd({ text: 'x', repeat: { freq: 'hourly', time: '09:00' } })
    ).toMatch(/Not created: freq/);
  });

  it('the series limit', async () => {
    const initial: Record<string, string> = {};
    for (let i = 0; i < MAX_SERIES; i++) {
      const record = { ...seriesDraft(), id: `20261202T160000-${i}` };
      initial[scheduledKey(record.id)] = JSON.stringify(record);
    }
    build(initial);
    expect(
      await schedule.scheduleAdd({ text: 'x', repeat: { freq: 'daily', time: '09:00' } })
    ).toMatch(/already has 20 series/);
  });

  it('unskip by words: a skipped run comes back; nothing skipped is refused', async () => {
    const record = activateSeries(futureSeriesDraft(), Date.now(), WARSAW).record;
    if (!record) throw new Error('not activated');
    build({ ...SETTINGS, [scheduledKey(record.id)]: JSON.stringify(record) });
    schedule['now'] = () => Date.now();
    await schedule.scheduleSkip({ id: record.id });
    expect(await schedule.scheduleList()).toMatch(
      /skipped ahead \(can be brought back\): 2099-01-05/
    );
    expect(await schedule.scheduleUnskip({ id: record.id })).toMatch(
      /Brought back 2099-01-05; next 2099-01-05T08:00:00Z/
    );
    expect(await schedule.scheduleUnskip({ id: record.id })).toMatch(
      /Not brought back: no occurrence of this series is skipped/
    );
  });
});
