/** Ported from scheduled-series.test.mjs (expectations unchanged): recurring series, their buttons and the CLI. */
import { mock } from 'vitest-mock-extended';
import { StateStore } from '../../clients/StateStore';
import { Config } from '../../core/Config';
import { ScheduleCommand } from '../ScheduleCommand';
import { ScheduledTaskStore } from '../ScheduledTaskStore';
import { MemoryS3 } from '../../test-utils/MemoryS3';
import { createMockLoggerFactory } from '../../test-utils';
/**
 * Recurring scheduled tasks (plan "Recurring scheduled tasks"): the series helpers of scheduled-tasks.mjs, the
 * keyboards, the worker's schedule-cli.mjs, the pinned status counts. The fast lane's tools and buttons are tested in
 * src/ (Vitest).
 * `node --test scripts/dev-worker/*.test.mjs`.
 */
import assert from 'node:assert/strict';
import { test } from 'vitest';

import {
  activateSeries,
  confirmationText,
  confirmUpdate,
  countScheduled,
  draftExpired,
  dropUpdate,
  newSeriesDraft,
  pauseSeries,
  resumeSeries,
  retimeForZone,
  seriesLine,
  skipNext,
  skippedAhead,
  unskipSeries,
  updateSeries,
  validTaskId,
} from '../../utils/ScheduledTasks';
import { renderStatus } from '../../utils/StatusView';
import { parseCallback } from '../../utils/TelegramFormat';
import { scheduledKeyboard, scheduledOrder, seriesConfirmKeyboard } from '../../utils/Keyboards';

const WARSAW = 'Europe/Warsaw';
const NOW = Date.parse('2026-12-02T16:00:00Z'); // Wednesday, 17:00 in Warsaw
const fixedRandom = () => 0.5;

/** The state bucket over an in-memory S3 and the schedule command on it (`objects` keeps the old putObject name). */
function store(initial = {}) {
  const client = new MemoryS3(initial);
  const aws = mock();
  aws.s3.mockReturnValue(client);
  const state = new StateStore(aws, new Config({ STATE_BUCKET: 'b' }), createMockLoggerFactory());
  const objects = {
    putObject: (key, text, conditions = {}) => state.put(key, text, conditions),
    state,
  };
  return { client, objects };
}

/** schedule.sh's series commands (ScheduleCommand) with the given store and clock. */
function cli(argv, { store: objects, now }) {
  const clock = mock();
  clock.now.mockImplementation(now);
  const command = new ScheduleCommand(
    objects.state,
    new ScheduledTaskStore(objects.state, createMockLoggerFactory()),
    clock
  );
  return command.run(argv);
}

const json = (client, key) => JSON.parse(String(client.read(key)));

function draft(repeat = { freq: 'weekly', byWeekday: ['MO'], time: '09:00' }, text = 'Check PRs') {
  const { record, error } = newSeriesDraft(
    { repeat, text },
    { now: NOW, zone: WARSAW, random: fixedRandom }
  );
  assert.equal(error, undefined);
  return record;
}

test('newSeriesDraft: a draft with a normalized rule, start today in the owner zone; errors', () => {
  const record = draft();
  assert.equal(validTaskId(record.id), record.id);
  assert.deepEqual(record, {
    id: record.id,
    text: 'Check PRs',
    createdAt: '2026-12-02T16:00:00Z',
    state: 'draft',
    repeat: { freq: 'weekly', interval: 1, time: '09:00', start: '2026-12-02', byWeekday: ['MO'] },
    exceptions: [],
    fired: 0,
  });
  const bad = (repeat, text = 'x') =>
    newSeriesDraft({ repeat, text }, { now: NOW, zone: WARSAW }).error;
  assert.match(bad({ freq: 'hourly', time: '09:00' }), /daily at most often/);
  assert.match(bad({ freq: 'daily', time: '09:00' }, '  '), /empty task text/);
  assert.match(
    bad({ freq: 'daily', time: '09:00', start: '2026-11-01', until: '2026-11-30' }),
    /no occurrence after now/
  );
  assert.match(bad(null), /repeat must be an object/);
});

test('activate, pause, resume, skip: the next run after now; the owner zone', () => {
  const active = activateSeries(draft(), NOW, WARSAW).record;
  assert.equal(active.state, 'active');
  assert.equal(active.anchorAt, '2026-12-02T16:00:00Z');
  assert.deepEqual(
    [active.dueDate, active.dueAt, active.dueZone],
    ['2026-12-07', '2026-12-07T08:00:00Z', WARSAW]
  );
  assert.match(activateSeries(active, NOW, WARSAW).error, /no longer a draft/);

  const paused = pauseSeries(active).record;
  assert.equal(paused.state, 'paused');
  assert.match(pauseSeries(paused).error, /only an active/);
  // Resumed after two Mondays: the paused ones are not caught up
  const later = Date.parse('2026-12-16T12:00:00Z');
  const resumed = resumeSeries(paused, later, WARSAW).record;
  assert.deepEqual([resumed.state, resumed.dueDate], ['active', '2026-12-21']);

  const skipped = skipNext(active, NOW, WARSAW);
  assert.equal(skipped.skipped, '2026-12-07');
  assert.deepEqual(skipped.record.exceptions, ['2026-12-07']);
  assert.equal(skipped.record.dueDate, '2026-12-14');
  // Skipping the last one: finished
  const last = activateSeries(
    draft({ freq: 'daily', time: '09:00', count: 1, until: '2026-12-03' }),
    NOW,
    WARSAW
  ).record;
  assert.equal(skipNext(last, NOW, WARSAW).finished, true);
});

test('updateSeries waits as pending; confirm applies it and re-times, drop keeps the old one', () => {
  const active = activateSeries(draft(), NOW, WARSAW).record;
  const pending = updateSeries(
    active,
    { repeat: { byWeekday: ['TH'], time: '10:30' } },
    NOW,
    WARSAW
  ).record;
  assert.deepEqual(pending.repeat, active.repeat);
  assert.deepEqual(pending.pending.repeat.byWeekday, ['TH']);
  const applied = confirmUpdate(pending, NOW, WARSAW).record;
  assert.equal(applied.pending, undefined);
  assert.deepEqual([applied.dueDate, applied.dueAt], ['2026-12-03', '2026-12-03T09:30:00Z']);
  assert.deepEqual(dropUpdate(pending).record, active);
  // A new freq drops the old weekdays
  const monthly = updateSeries(
    active,
    { repeat: { freq: 'monthly', byMonthDay: -1 } },
    NOW,
    WARSAW
  ).record;
  assert.deepEqual(monthly.pending.repeat, {
    freq: 'monthly',
    interval: 1,
    time: '09:00',
    start: '2026-12-02',
    byMonthDay: -1,
  });
  assert.match(updateSeries(active, {}, NOW, WARSAW).error, /nothing to change/);
  assert.match(confirmUpdate(active, NOW, WARSAW).error, /no change waits/);
});

test('retimeForZone: the next run moves to the new zone, after the last run date', () => {
  const active = activateSeries(draft(), NOW, WARSAW).record;
  const moved = retimeForZone(active, 'America/New_York');
  assert.deepEqual(
    [moved.dueDate, moved.dueAt, moved.dueZone],
    ['2026-12-07', '2026-12-07T14:00:00Z', 'America/New_York']
  );
  assert.equal(retimeForZone(active, WARSAW), null);
  assert.equal(retimeForZone(pauseSeries(active).record, 'Asia/Tokyo'), null);
});

test('lines, the confirmation text, counts and the draft expiry', () => {
  const active = activateSeries(draft(), NOW, WARSAW).record;
  assert.match(seriesLine(active, WARSAW), /^🔁 щопонеділка о 09:00 — Check PRs, наступний/);
  assert.match(seriesLine(draft(), WARSAW), /чернетка/);
  const text = confirmationText(draft(), { zone: WARSAW, now: NOW, tainted: true });
  assert.match(text, /Правило: щопонеділка о 09:00 \(Europe\/Warsaw\)/);
  assert.equal(text.split('\n')[2].split(';').length, 3);
  assert.match(text, /⚠️/);
  assert.doesNotMatch(confirmationText(draft(), { zone: WARSAW, now: NOW }), /⚠️/);
  const change = updateSeries(active, { text: 'Summarize PRs' }, NOW, WARSAW).record;
  assert.match(
    confirmationText(change, { zone: WARSAW, now: NOW }),
    /Змінити регулярну задачу[\s\S]*Задача: Summarize PRs[\s\S]*Було:/
  );
  const oneOff = { id: '20261202T160000-1', dueAt: '2026-12-03T10:00:00Z', text: 'x' };
  assert.deepEqual(countScheduled([oneOff, active, draft(), pauseSeries(active).record]), {
    oneOff: 1,
    series: 2,
  });
  assert.equal(draftExpired(draft(), NOW + 25 * 3600 * 1000), true);
  assert.equal(draftExpired(draft(), NOW + 23 * 3600 * 1000), false);
  // The pinned status shows both counts
  const status = renderStatus(
    { shared: { timeZone: WARSAW, scheduled: 1, series: 2 }, worker: {}, fastLane: {} },
    { timeZone: WARSAW, modes: {}, voiceModels: {} }
  );
  assert.match(status, /⏰ 1 · 🔁 2/);
});

test('keyboards: series buttons by state, the confirmation, one-off cancel; the order', () => {
  const active = activateSeries(draft(), NOW, WARSAW).record;
  const paused = { ...pauseSeries(active).record, id: '20261202T160000-2' };
  const fresh = { ...draft(), id: '20261202T160000-3' };
  const oneOff = { id: '20261202T160000-4', dueAt: '2026-12-03T10:00:00Z', text: 'x' };
  // Series first (active by next run, then drafts, then paused), then one-off tasks by time
  const tasks = scheduledOrder([oneOff, paused, fresh, active]);
  assert.deepEqual(
    tasks.map((t) => t.id),
    [active.id, fresh.id, paused.id, oneOff.id]
  );
  const rows = scheduledKeyboard(tasks, { seriesButtons: true }).inline_keyboard;
  const actions = rows.map((row) =>
    row.map(
      (button) =>
        parseCallback(button.callback_data).value || parseCallback(button.callback_data).kind
    )
  );
  assert.deepEqual(actions.at(-1), ['sch']);
  // An active series: pause and skip, then the cancel on its own row; a paused one: resume, then the cancel
  const joined = actions.map((row) => row.join());
  assert.ok(joined.join('|').includes('pause,skip|del'));
  assert.ok(joined.join('|').includes('resume|del'));
  // A draft's confirm button in the list sends the full confirmation (with the versioned ✅), it does not activate
  assert.ok(joined.includes('show,no'));
  // Every label says what it does (owner, 2026-12-02: a bare "🗑 Серію" deleted a series unexpectedly)
  const labels = rows.flat().map((button) => button.text);
  for (const word of ['Пауза', 'Продовжити', 'Пропустити', 'Скасувати серію']) {
    assert.ok(
      labels.some((label) => label.includes(word)),
      word
    );
  }
  for (const button of rows.flat().filter((b) => parseCallback(b.callback_data).value === 'del')) {
    assert.match(button.text, /^🗑 Скасувати серію \d+$/);
  }
  // The worker: a series only has the cancel button, which says it cancels the series
  const workerRows = scheduledKeyboard(tasks).inline_keyboard;
  assert.ok(workerRows.every((row) => row.length === 1 && row[0].callback_data.startsWith('sch:')));
  assert.ok(workerRows.some((row) => /^🗑 Скасувати серію \d+$/.test(row[0].text)));
  const confirm = seriesConfirmKeyboard(active.id, { update: true, version: 'abcdef0123' })
    .inline_keyboard[0];
  assert.deepEqual(
    confirm.map((b) => b.callback_data),
    [`series:${active.id}:upd-ok:abcdef0123`, `series:${active.id}:upd-no:abcdef0123`]
  );
  assert.ok(Buffer.byteLength(`f|${confirm[0].callback_data}`) <= 64);
});

test('schedule-cli: add a draft, list, skip, pause, resume, update (pending)', async () => {
  const { client, objects } = store({
    'state/settings.json': JSON.stringify({ shared: { timeZone: WARSAW } }),
  });
  const now = () => NOW;
  const added = await cli(
    ['add', 'Check PRs', '{"freq":"weekly","byWeekday":["MO"],"time":"09:00"}'],
    { store: objects, now }
  );
  const id = /draft series (\S+):/.exec(added)[1];
  assert.match(added, /щопонеділка о 09:00 \(Europe\/Warsaw\)/);
  const key = `state/scheduled/${id}.json`;
  assert.equal(json(client, key).state, 'draft');
  assert.match(await cli(['list'], { store: objects, now }), new RegExp(`${id}\tseries\tdraft`));
  await assert.rejects(cli(['pause', id], { store: objects, now }), /only an active series/);
  await objects.putObject(
    key,
    JSON.stringify(activateSeries(json(client, key), NOW, WARSAW).record)
  );
  assert.match(
    await cli(['skip', id], { store: objects, now }),
    /skipped 2026-12-07; next 2026-12-14T08:00:00Z/
  );
  assert.equal(await cli(['pause', id], { store: objects, now }), `paused ${id}`);
  assert.match(
    await cli(['resume', id], { store: objects, now }),
    /resumed .* next 2026-12-14T08:00:00Z/
  );
  assert.match(
    await cli(['update', id, '--repeat', '{"time":"10:00"}'], { store: objects, now }),
    /waits for the owner's ✅/
  );
  assert.equal(json(client, key).pending.repeat.time, '10:00');
  await assert.rejects(
    cli(['add', 'x', '{"freq":"hourly","time":"09:00"}'], { store: objects, now }),
    /daily at most often/
  );
  await assert.rejects(cli(['skip', '../x'], { store: objects, now }), /invalid id/);
});

test('unskip: a skipped run comes back and is the next again; the nearest by default; past or unknown dates refused', () => {
  const active = activateSeries(draft(), NOW, WARSAW).record;
  // Skip twice (as in the owner's live test): Dec 7 and Dec 14
  const once = skipNext(active, NOW, WARSAW).record;
  const twice = skipNext(once, NOW, WARSAW).record;
  assert.deepEqual(twice.exceptions, ['2026-12-07', '2026-12-14']);
  assert.equal(twice.dueDate, '2026-12-21');
  assert.deepEqual(skippedAhead(twice, NOW, WARSAW), ['2026-12-07', '2026-12-14']);
  // No date: the nearest skipped one ahead comes back and is the next run again
  const back = unskipSeries(twice, {}, NOW, WARSAW);
  assert.equal(back.restored, '2026-12-07');
  assert.deepEqual(back.record.exceptions, ['2026-12-14']);
  assert.deepEqual(
    [back.record.dueDate, back.record.dueAt],
    ['2026-12-07', '2026-12-07T08:00:00Z']
  );
  // A given date
  const second = unskipSeries(twice, { date: '2026-12-14' }, NOW, WARSAW);
  assert.equal(second.restored, '2026-12-14');
  assert.equal(second.record.dueDate, '2026-12-14');
  // A skipped date already past is not run late
  const later = Date.parse('2026-12-10T12:00:00Z');
  assert.deepEqual(skippedAhead(twice, later, WARSAW), ['2026-12-14']);
  assert.match(unskipSeries(twice, { date: '2026-12-07' }, later, WARSAW).error, /already past/);
  assert.equal(unskipSeries(twice, {}, later, WARSAW).restored, '2026-12-14');
  assert.match(
    unskipSeries(twice, {}, Date.parse('2026-12-20T12:00:00Z'), WARSAW).error,
    /every skipped occurrence is already past/
  );
  assert.match(
    unskipSeries(active, {}, NOW, WARSAW).error,
    /no occurrence of this series is skipped/
  );
  assert.match(
    unskipSeries(twice, { date: '2026-12-08' }, NOW, WARSAW).error,
    /not a skipped date/
  );
  // A paused series keeps its state; the date only leaves the exceptions
  const paused = unskipSeries(pauseSeries(twice).record, {}, NOW, WARSAW);
  assert.deepEqual([paused.record.state, paused.record.exceptions], ['paused', ['2026-12-14']]);
  // The lists show the skipped dates ahead
  assert.match(seriesLine(twice, WARSAW, NOW), /пропущено: 07\.12, 14\.12/);
  assert.doesNotMatch(seriesLine(active, WARSAW, NOW), /пропущено/);
});

test('unskip: the CLI brings a skipped run back', async () => {
  const record = activateSeries(futureDraft(), Date.now(), WARSAW).record;
  const key = `state/scheduled/${record.id}.json`;
  const { objects } = store({
    'state/settings.json': JSON.stringify({ shared: { timeZone: WARSAW } }),
    [key]: JSON.stringify(skipNext(record, Date.now(), WARSAW).record),
  });
  const now = () => Date.now();
  assert.match(
    await cli(['unskip', record.id, '2099-01-05'], { store: objects, now }),
    /brought back 2099-01-05; next 2099-01-05T08:00:00Z/
  );
});

function futureDraft(id = '20261202T160000-7') {
  return {
    ...draft({ freq: 'weekly', byWeekday: ['MO'], time: '09:00', start: '2099-01-05' }),
    id,
    createdAt: new Date().toISOString().replace(/\.\d+Z$/, 'Z'),
  };
}
