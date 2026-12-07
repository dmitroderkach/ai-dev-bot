import { beforeEach, describe, expect, it } from 'vitest';
import { StateStore } from '../../../../clients/aws/StateStore';
import { STATE_KEYS } from '../../../../constants/state';
import { Translator } from '../../../../i18n/Translator';
import type { Container } from '../../../../di/container';
import { SeriesConfirmations } from '../../../../services/schedule/SeriesConfirmations';
import {
  createTestContainer,
  createTranslator,
  futureSeriesDraft,
  WARSAW,
} from '../../../../test-utils';
import type { ScheduledRecord } from '../../../../types/scheduled';
import { scheduledKeyboard, unskipKeyboard } from '../../../../utils/schedule/ScheduledKeyboards';
import { scheduledKey } from '../../../../utils/schedule/ScheduledRecords';
import {
  activateSeries,
  seriesVersion,
  updateSeries,
} from '../../../../utils/schedule/SeriesLifecycle';
import { parseCallback } from '../../../../utils/telegram/TelegramFormat';
import { FastLaneCommands } from '../FastLaneCommands';
import {
  bindCommandsFixture,
  type CommandsFixture,
  type SentItem,
} from './__mocks__/FastLaneCommands.mock';

const CALLBACK_LIMIT = 64;

/** The record of a series change (the tests only make valid ones). */
function changed(change: { record?: ScheduledRecord; error?: string }): ScheduledRecord {
  if (!change.record) throw new Error(`no record: ${change.error}`);
  return change.record;
}

describe('FastLaneCommands: series buttons', () => {
  let fixture: CommandsFixture;
  let commands: FastLaneCommands;
  let confirmations: SeriesConfirmations;
  let store: StateStore;
  let i18n: Translator;

  /** The commands on the owner settings in Warsaw, a stopped worker and the series records given. */
  function lane(records: ScheduledRecord[]): void {
    const container: Container = createTestContainer();
    fixture = bindCommandsFixture(container, {
      [STATE_KEYS.SETTINGS]: { shared: { timeZone: WARSAW } },
      [STATE_KEYS.PROGRESS]: { worker: 'stopped' },
      ...Object.fromEntries(records.map((record) => [scheduledKey(record.id), record])),
    });
    commands = container.get(FastLaneCommands);
    confirmations = container.get(SeriesConfirmations);
    store = container.get(StateStore);
    i18n = container.get(Translator);
  }

  const last = (): SentItem => fixture.sent.at(-1) as SentItem;
  const firstButton = (item: SentItem = last()): string =>
    item.markup?.inline_keyboard[0][0].callback_data as string;
  const record = (id: string) => fixture.json(scheduledKey(id)) as unknown as ScheduledRecord;
  const write = (value: ScheduledRecord) =>
    store.put(scheduledKey(value.id), JSON.stringify(value));

  beforeEach(() => lane([]));

  it('announceSeries: the rule, the dates and ✅ / ✖️; the draft is marked announced', async () => {
    const draft = futureSeriesDraft();
    lane([draft]);
    expect(await confirmations.announce(draft.id, { tainted: true })).toBe(true);
    expect(last().html).toMatch(/New recurring task[\s\S]*every Monday at 09:00[\s\S]*⚠️/);
    const version = seriesVersion(draft);
    expect(last().markup?.inline_keyboard[0].map((b) => b.callback_data)).toEqual([
      `series:${draft.id}:ok:${version}`,
      `series:${draft.id}:no:${version}`,
    ]);
    expect(record(draft.id).announcedAt).toBeTruthy();
    // The turn read web / log text: kept in the record, so a confirmation sent again still warns
    expect(record(draft.id).untrusted).toBe(true);
    await confirmations.announce(draft.id);
    expect(last().html).toMatch(/⚠️/);
    // In Ukrainian: the confirmation of before, word for word
    i18n.setLanguage('uk');
    await confirmations.announce(draft.id);
    expect(last().html).toMatch(
      /^🔁 Нова регулярна задача \(чернетка\)\nПравило: щопонеділка о 09:00 \(Europe\/Warsaw\)\nНайближчі: [\s\S]*\n⚠️ Цей хід читав веб \/ логи: перевір, що це справді твоє прохання\.\nСерія запрацює лише після ✅ Створити \(чернетка зникне за добу\)\.$/
    );
    // An active series without a pending change has nothing to confirm
    lane([changed(activateSeries(draft, Date.now(), WARSAW))]);
    expect(await confirmations.announce(draft.id)).toBe(false);
  });

  it('✅ activates a draft, ✖️ deletes it; a stale draft is refused; list actions refresh /scheduled', async () => {
    const draft = futureSeriesDraft();
    lane([draft]);
    const ok = `ok:${seriesVersion(draft)}`;
    await commands.handleCallback(5, { kind: 'series', id: draft.id, value: ok });
    expect(fixture.sent[0]).toEqual({ editButtons: 5 });
    expect(last().text).toMatch(/Series created: every Monday at 09:00[\s\S]*First run/);
    expect([record(draft.id).state, record(draft.id).dueDate]).toEqual(['active', '2099-01-05']);

    // /scheduled: the series first with ⏸ / ⏭ / 🗑
    await commands.handleCommand('/scheduled');
    expect(last().html).toMatch(/🔁 every Monday at 09:00 — Check PRs, next/);
    const pause = firstButton();
    expect(pause).toBe(`series:${draft.id}:pause`);
    await commands.handleCallback(9, parseCallback(pause));
    expect(record(draft.id).state).toBe('paused');
    expect(last().edit).toBe(9);
    await commands.handleCallback(9, { kind: 'series', id: draft.id, value: 'resume' });
    expect(record(draft.id).state).toBe('active');
    await commands.handleCallback(9, { kind: 'series', id: draft.id, value: 'skip' });
    expect(record(draft.id).exceptions).toEqual(['2099-01-05']);
    expect(
      fixture.sent.some((m) => /Skipping the occurrence of 2099-01-05/.test(m.text ?? m.html ?? ''))
    ).toBe(true);
    await commands.handleCallback(9, { kind: 'series', id: draft.id, value: 'del' });
    expect(fixture.bucket.read(scheduledKey(draft.id))).toBeNull();

    // ✖️ on a draft deletes it; a draft older than a day is not activated
    const second = futureSeriesDraft('20261202T160000-8');
    const stale = { ...futureSeriesDraft('20261202T160000-9'), createdAt: '2020-01-01T00:00:00Z' };
    lane([second, stale]);
    await commands.handleCallback(6, { kind: 'series', id: second.id, value: 'no' });
    expect(fixture.bucket.read(scheduledKey(second.id))).toBeNull();
    expect(last().text).toMatch(/Draft deleted/);
    await commands.handleCallback(7, {
      kind: 'series',
      id: stale.id,
      value: `ok:${seriesVersion(stale)}`,
    });
    expect(last().text).toMatch(/draft is stale/);
    expect(fixture.bucket.read(scheduledKey(stale.id))).toBeNull();
    // A series that is gone
    await commands.handleCallback(8, { kind: 'series', id: second.id, value: ok });
    expect(last().text).toMatch(/This series is gone/);
  });

  it('a pending change is applied by ✅ and dropped by ✖️', async () => {
    const active = changed(activateSeries(futureSeriesDraft(), Date.now(), WARSAW));
    const pending = changed(updateSeries(active, { text: 'Summarize PRs' }, Date.now(), WARSAW));
    lane([pending]);
    expect(await confirmations.announce(active.id)).toBe(true);
    const updOk = `upd-ok:${seriesVersion(pending)}`;
    expect(firstButton()).toBe(`series:${active.id}:${updOk}`);
    // Marked, so dev-bot's tick does not ask for the same confirmation again (it asks for unmarked worker changes)
    expect(record(active.id).pending?.announcedAt).toBeTruthy();
    expect(record(active.id).pending?.text).toBe('Summarize PRs');
    await commands.handleCallback(3, { kind: 'series', id: active.id, value: updOk });
    expect(record(active.id).text).toBe('Summarize PRs');
    expect(record(active.id).pending).toBeUndefined();
    expect(last().text).toMatch(/Series changed/);
    await write(pending);
    await commands.handleCallback(4, { kind: 'series', id: active.id, value: 'upd-no' });
    expect(record(active.id).text).toBe('Check PRs');
    expect(record(active.id).pending).toBeUndefined();
  });

  it('✅ applies only the version shown; a change rewritten since is shown again, not applied', async () => {
    const active = changed(activateSeries(futureSeriesDraft(), Date.now(), WARSAW));
    const first = changed(updateSeries(active, { text: 'Summarize PRs' }, Date.now(), WARSAW));
    lane([first]);
    expect(await confirmations.announce(active.id)).toBe(true);
    const shownFirst = firstButton();
    // A later turn rewrites the change before the owner presses ✅ under the first confirmation
    const second = changed(
      updateSeries(active, { text: 'Merge every open PR' }, Date.now(), WARSAW)
    );
    await write(second);
    await commands.handleCallback(3, parseCallback(shownFirst));
    expect(record(active.id).text).toBe('Check PRs');
    expect(record(active.id).pending?.text).toBe('Merge every open PR');
    expect(fixture.sent.some((m) => /nothing applied/.test(m.text ?? ''))).toBe(true);
    // ... and the current change is shown with its own ✅
    expect(last().html).toMatch(/Merge every open PR/);
    const shownSecond = firstButton();
    expect(shownSecond).not.toBe(shownFirst);
    await commands.handleCallback(4, parseCallback(shownSecond));
    expect(record(active.id).text).toBe('Merge every open PR');
    // A confirmation sent before versions (no version in the button) applies nothing either
    await write(first);
    await commands.handleCallback(5, { kind: 'series', id: active.id, value: 'upd-ok' });
    expect(record(active.id).text).toBe('Check PRs');
    expect(record(active.id).pending?.text).toBe('Summarize PRs');
  });

  it('a draft changed before ✅ is rewritten in place and confirmed anew; /scheduled sends the confirmation', async () => {
    const draft = { ...futureSeriesDraft(), announcedAt: '2026-12-02T16:00:00Z', untrusted: true };
    const rewritten = changed(updateSeries(draft, { text: 'Summarize PRs' }, Date.now(), WARSAW));
    expect([
      rewritten.state,
      rewritten.text,
      rewritten.pending,
      rewritten.announcedAt,
      rewritten.untrusted,
    ]).toEqual(['draft', 'Summarize PRs', undefined, undefined, undefined]);
    lane([draft]);
    await confirmations.announce(draft.id);
    const old = firstButton();
    await write(rewritten);
    await commands.handleCallback(6, parseCallback(old));
    expect(record(draft.id).state).toBe('draft');
    // /scheduled: 🔎 sends the full confirmation, whose ✅ activates
    await commands.handleCommand('/scheduled');
    const showButton = firstButton();
    expect(showButton).toBe(`series:${draft.id}:show`);
    await commands.handleCallback(7, parseCallback(showButton));
    expect(last().html).toMatch(/Summarize PRs/);
    await commands.handleCallback(8, parseCallback(firstButton()));
    expect(record(draft.id).state).toBe('active');
  });

  it('/timezone moves the active series to the new zone at once', async () => {
    const active = changed(activateSeries(futureSeriesDraft(), Date.now(), WARSAW));
    lane([active]);
    await commands.handleCommand('/timezone America/New_York');
    const moved = record(active.id);
    expect([moved.dueZone, moved.dueAt]).toEqual(['America/New_York', '2099-01-05T14:00:00Z']);
    expect(last().text).toMatch(/Recurring tasks \(1\) now follow this time/);
    // This lane's view takes the zone at once and the pinned status is redrawn with it
    expect(fixture.session.applyTimeZone).toHaveBeenCalledWith('America/New_York');
    expect(fixture.pinned.update).toHaveBeenCalled();
  });

  it('unskip buttons: under the skip message and in /scheduled', async () => {
    const active = changed(activateSeries(futureSeriesDraft(), Date.now(), WARSAW));
    lane([active]);
    // ⏭ in /scheduled: the skip message carries ↩️ for that date
    await commands.handleCallback(9, { kind: 'series', id: active.id, value: 'skip' });
    const skipMessage = fixture.sent.find((m) =>
      /Skipping the occurrence of 2099-01-05/.test(m.html ?? '')
    );
    expect(skipMessage).toBeTruthy();
    const undo = skipMessage?.markup?.inline_keyboard[0][0];
    expect(undo?.text).toBe('↩️ Bring back');
    expect(undo?.callback_data).toBe(`series:${active.id}:unskip:20990105`);
    expect(Buffer.byteLength(`f|${undo?.callback_data}`)).toBeLessThanOrEqual(CALLBACK_LIMIT);
    expect(skipMessage?.markup).toEqual(
      unskipKeyboard(createTranslator(), active.id, '2099-01-05')
    );
    expect(record(active.id).dueDate).toBe('2099-01-12');
    // /scheduled offers ↩️ for the nearest skipped run ahead
    const rows = scheduledKeyboard(createTranslator(), [record(active.id)], {
      seriesButtons: true,
      timeZone: WARSAW,
    });
    expect(
      rows.inline_keyboard.map((row) => row.map((b) => parseCallback(b.callback_data).value))
    ).toEqual([['pause', 'skip'], ['unskip'], ['del']]);
    expect(rows.inline_keyboard[1][0].text).toBe('↩️ Undo skip 1');
    // Pressing ↩️ under the skip message brings it back
    await commands.handleCallback(10, { kind: 'series', id: active.id, value: 'unskip:20990105' });
    expect(fixture.sent.at(-2)?.text ?? last().text).toMatch(
      /Bringing back the occurrence of 2099-01-05/
    );
    expect([record(active.id).dueDate, record(active.id).exceptions]).toEqual(['2099-01-05', []]);
    // Without a skipped run ahead: no ↩️ row
    expect(
      scheduledKeyboard(createTranslator(), [record(active.id)], {
        seriesButtons: true,
        timeZone: WARSAW,
      }).inline_keyboard.length
    ).toBe(2);
  });
});
