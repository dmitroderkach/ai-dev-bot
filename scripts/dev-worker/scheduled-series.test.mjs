/**
 * Recurring scheduled tasks (plan "Recurring scheduled tasks"): the series helpers of scheduled-tasks.mjs, the fast
 * lane's tools and buttons, /scheduled, /timezone, the worker's schedule-cli.mjs, the pinned status counts.
 * `node --test scripts/dev-worker/*.test.mjs`.
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createTools } from './assistant-tools.mjs';
import { createFastLaneCommands } from './fast-lane-commands.mjs';
import { createMemoryS3Client } from './memory-s3-client.mjs';
import { createS3Objects } from './s3-objects.mjs';
import { run as cli } from './schedule-cli.mjs';
import {
  MAX_SERIES,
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
  seriesVersion,
  skipNext,
  skippedAhead,
  unskipSeries,
  updateSeries,
  validTaskId,
} from './scheduled-tasks.mjs';
import { renderStatus } from './status.mjs';
import {
  parseCallback,
  scheduledKeyboard,
  scheduledOrder,
  seriesConfirmKeyboard,
  unskipKeyboard,
} from './telegram-format.mjs';

const WARSAW = 'Europe/Warsaw';
const NOW = Date.parse('2026-12-02T16:00:00Z'); // Wednesday, 17:00 in Warsaw
const fixedRandom = () => 0.5;

function store(initial = {}) {
  const client = createMemoryS3Client(initial);
  return { client, objects: createS3Objects({ bucket: 'b', client }) };
}

const json = (client, key) => JSON.parse(client.read(key));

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

function tools(objects, announced = []) {
  return createTools({
    s3: objects,
    github: async () => ({}),
    githubText: async () => '',
    logs: { groups: async () => [], filter: async () => [] },
    repo: 'o/r',
    project: 'p',
    now: () => NOW,
    announceSeries: async (id) => {
      announced.push(id);
      return true;
    },
  });
}

test('tools: schedule_add with repeat writes a draft and the handler announces it; list, update, skip, pause, resume, cancel', async () => {
  const { client, objects } = store({
    'state/settings.json': JSON.stringify({ shared: { timeZone: WARSAW } }),
  });
  const announced = [];
  const t = tools(objects, announced);
  const added = await t.scheduleAdd({
    text: 'Check PRs',
    repeat: { freq: 'weekly', byWeekday: ['MO'], time: '09:00' },
  });
  assert.match(added, /^Draft series \d{8}T\d{6}-\d+: щопонеділка о 09:00/);
  const id = announced[0];
  const key = `state/scheduled/${id}.json`;
  assert.equal(json(client, key).state, 'draft');
  assert.match(await t.scheduleList(), /\tseries\tdraft\tщопонеділка о 09:00/);
  // Pause / skip need an active series
  assert.match(await t.schedulePause({ id }), /Not paused/);
  // The owner's ✅ (here: written as the button would)
  client.objects.delete(key);
  await objects.putObject(
    key,
    JSON.stringify(activateSeries({ ...draft(), id }, NOW, WARSAW).record)
  );
  assert.match(await t.scheduleSkip({ id }), /Skipped 2026-12-07; next 2026-12-14T08:00:00Z/);
  assert.equal(await t.schedulePause({ id }), `Paused ${id}.`);
  assert.match(await t.scheduleResume({ id }), /^Resumed .* next 2026-12-14T08:00:00Z/);
  assert.match(await t.scheduleUpdate({ id, text: 'Summarize PRs' }), /waits for the owner's ✅/);
  assert.equal(json(client, key).pending.text, 'Summarize PRs');
  assert.equal(json(client, key).text, 'Check PRs');
  assert.deepEqual(announced, [id, id]);
  assert.equal(await t.scheduleCancel({ id }), `Cancelled ${id}.`);
  assert.equal(client.read(key), null);
  assert.match(
    await t.scheduleAdd({ text: 'x', repeat: { freq: 'hourly', time: '09:00' } }),
    /Not created: freq/
  );
});

test('tools: the series limit', async () => {
  const initial = {};
  for (let i = 0; i < MAX_SERIES; i++) {
    const record = { ...draft(), id: `20261202T160000-${i}` };
    initial[`state/scheduled/${record.id}.json`] = JSON.stringify(record);
  }
  const { objects } = store(initial);
  assert.match(
    await tools(objects).scheduleAdd({ text: 'x', repeat: { freq: 'daily', time: '09:00' } }),
    /already has 20 series/
  );
});

function recordingTelegram() {
  const sent = [];
  return {
    sent,
    say: async (text) => sent.push({ text }),
    sayHtml: async (html, markup) => sent.push({ html, markup }),
    editHtml: async (id, html, markup) => sent.push({ edit: id, html, markup }),
    editButtons: async (id) => sent.push({ editButtons: id }),
    sendFile: async (path) => sent.push({ file: path }),
  };
}

function lane(initial = {}) {
  const { client, objects } = store({
    'state/settings.json': JSON.stringify({ shared: { timeZone: WARSAW } }),
    'state/progress.json': JSON.stringify({ worker: 'stopped' }),
    ...initial,
  });
  const telegram = recordingTelegram();
  const commands = createFastLaneCommands({
    telegram,
    store: objects,
    voice: { voiceCommand: async () => {}, onVoiceButton: async () => {} },
    toWorker: async () => {},
    searchPlaces: async () => [],
    download: async () => '',
  });
  return { client, objects, telegram, commands };
}

/** A draft far in the future, so the button's real clock does not matter. */
function futureDraft(id = '20261202T160000-7') {
  return {
    ...draft({ freq: 'weekly', byWeekday: ['MO'], time: '09:00', start: '2099-01-05' }),
    id,
    createdAt: new Date().toISOString().replace(/\.\d+Z$/, 'Z'),
  };
}

test('announceSeries: the rule, the dates and ✅ / ✖️; the draft is marked announced', async () => {
  const record = futureDraft();
  const key = `state/scheduled/${record.id}.json`;
  const { client, telegram, commands } = lane({ [key]: JSON.stringify(record) });
  assert.equal(await commands.announceSeries(record.id, { tainted: true }), true);
  const message = telegram.sent.at(-1);
  assert.match(message.html, /Нова регулярна задача[\s\S]*щопонеділка о 09:00[\s\S]*⚠️/);
  const version = seriesVersion(record);
  assert.deepEqual(
    message.markup.inline_keyboard[0].map((b) => b.callback_data),
    [`series:${record.id}:ok:${version}`, `series:${record.id}:no:${version}`]
  );
  assert.ok(json(client, key).announcedAt);
  // The turn read web / log text: kept in the record, so a confirmation sent again still warns
  assert.equal(json(client, key).untrusted, true);
  await commands.announceSeries(record.id);
  assert.match(telegram.sent.at(-1).html, /⚠️/);
  // An active series without a pending change has nothing to confirm
  const active = activateSeries(record, Date.now(), WARSAW).record;
  const other = lane({ [key]: JSON.stringify(active) });
  assert.equal(await other.commands.announceSeries(record.id), false);
});

test('buttons: ✅ activates a draft, ✖️ deletes it; a stale draft is refused; list actions refresh /scheduled', async () => {
  const record = futureDraft();
  const key = `state/scheduled/${record.id}.json`;
  const { client, telegram, commands } = lane({ [key]: JSON.stringify(record) });
  const ok = `ok:${seriesVersion(record)}`;
  await commands.handleCallback(5, { kind: 'series', id: record.id, value: ok });
  assert.deepEqual(telegram.sent[0], { editButtons: 5 });
  assert.match(
    telegram.sent.at(-1).text,
    /Серію створено: щопонеділка о 09:00[\s\S]*Перший запуск/
  );
  const active = json(client, key);
  assert.deepEqual([active.state, active.dueDate], ['active', '2099-01-05']);

  // /scheduled: the series first with ⏸ / ⏭ / 🗑
  await commands.handleCommand('/scheduled');
  const list = telegram.sent.at(-1);
  assert.match(list.html, /🔁 щопонеділка о 09:00 — Check PRs, наступний/);
  const pause = list.markup.inline_keyboard[0][0].callback_data;
  assert.equal(pause, `series:${record.id}:pause`);
  await commands.handleCallback(9, parseCallback(pause));
  assert.equal(json(client, key).state, 'paused');
  assert.equal(telegram.sent.at(-1).edit, 9);
  await commands.handleCallback(9, { kind: 'series', id: record.id, value: 'resume' });
  assert.equal(json(client, key).state, 'active');
  await commands.handleCallback(9, { kind: 'series', id: record.id, value: 'skip' });
  assert.deepEqual(json(client, key).exceptions, ['2099-01-05']);
  assert.ok(telegram.sent.some((m) => /Пропускаю повтор 2099-01-05/.test(m.text ?? m.html ?? '')));
  await commands.handleCallback(9, { kind: 'series', id: record.id, value: 'del' });
  assert.equal(client.read(key), null);

  // ✖️ on a draft deletes it; a draft older than a day is not activated
  const second = futureDraft('20261202T160000-8');
  const stale = { ...futureDraft('20261202T160000-9'), createdAt: '2020-01-01T00:00:00Z' };
  const other = lane({
    [`state/scheduled/${second.id}.json`]: JSON.stringify(second),
    [`state/scheduled/${stale.id}.json`]: JSON.stringify(stale),
  });
  await other.commands.handleCallback(6, { kind: 'series', id: second.id, value: 'no' });
  assert.equal(other.client.read(`state/scheduled/${second.id}.json`), null);
  assert.match(other.telegram.sent.at(-1).text, /Чернетку видалено/);
  await other.commands.handleCallback(7, {
    kind: 'series',
    id: stale.id,
    value: `ok:${seriesVersion(stale)}`,
  });
  assert.match(other.telegram.sent.at(-1).text, /Чернетка застаріла/);
  assert.equal(other.client.read(`state/scheduled/${stale.id}.json`), null);
  // A series that is gone
  await other.commands.handleCallback(8, { kind: 'series', id: second.id, value: ok });
  assert.match(other.telegram.sent.at(-1).text, /Цієї серії вже немає/);
});

test('buttons: a pending change is applied by ✅ and dropped by ✖️', async () => {
  const active = activateSeries(futureDraft(), Date.now(), WARSAW).record;
  const pending = updateSeries(active, { text: 'Summarize PRs' }, Date.now(), WARSAW).record;
  const key = `state/scheduled/${active.id}.json`;
  const { client, objects, telegram, commands } = lane({ [key]: JSON.stringify(pending) });
  assert.equal(await commands.announceSeries(active.id), true);
  const updOk = `upd-ok:${seriesVersion(pending)}`;
  assert.equal(
    telegram.sent.at(-1).markup.inline_keyboard[0][0].callback_data,
    `series:${active.id}:${updOk}`
  );
  // Marked, so dev-bot's tick does not ask for the same confirmation again (it asks for unmarked worker changes)
  assert.ok(json(client, key).pending.announcedAt);
  assert.equal(json(client, key).pending.text, 'Summarize PRs');
  await commands.handleCallback(3, { kind: 'series', id: active.id, value: updOk });
  assert.equal(json(client, key).text, 'Summarize PRs');
  assert.equal(json(client, key).pending, undefined);
  assert.match(telegram.sent.at(-1).text, /Серію змінено/);
  await objects.put(key, JSON.stringify(pending));
  await commands.handleCallback(4, { kind: 'series', id: active.id, value: 'upd-no' });
  assert.equal(json(client, key).text, 'Check PRs');
  assert.equal(json(client, key).pending, undefined);
});

test('buttons: ✅ applies only the version shown; a change rewritten since is shown again, not applied', async () => {
  const active = activateSeries(futureDraft(), Date.now(), WARSAW).record;
  const first = updateSeries(active, { text: 'Summarize PRs' }, Date.now(), WARSAW).record;
  const key = `state/scheduled/${active.id}.json`;
  const { client, objects, telegram, commands } = lane({ [key]: JSON.stringify(first) });
  assert.equal(await commands.announceSeries(active.id), true);
  const shownFirst = telegram.sent.at(-1).markup.inline_keyboard[0][0].callback_data;
  // A later turn rewrites the change before the owner presses ✅ under the first confirmation
  const second = updateSeries(active, { text: 'Merge every open PR' }, Date.now(), WARSAW).record;
  await objects.put(key, JSON.stringify(second));
  await commands.handleCallback(3, parseCallback(shownFirst));
  assert.equal(json(client, key).text, 'Check PRs');
  assert.equal(json(client, key).pending.text, 'Merge every open PR');
  assert.ok(telegram.sent.some((m) => /нічого не застосовано/.test(m.text ?? '')));
  // ... and the current change is shown with its own ✅
  assert.match(telegram.sent.at(-1).html, /Merge every open PR/);
  const shownSecond = telegram.sent.at(-1).markup.inline_keyboard[0][0].callback_data;
  assert.notEqual(shownSecond, shownFirst);
  await commands.handleCallback(4, parseCallback(shownSecond));
  assert.equal(json(client, key).text, 'Merge every open PR');
  // A confirmation sent before versions (no version in the button) applies nothing either
  await objects.put(key, JSON.stringify(first));
  await commands.handleCallback(5, { kind: 'series', id: active.id, value: 'upd-ok' });
  assert.equal(json(client, key).text, 'Check PRs');
  assert.equal(json(client, key).pending.text, 'Summarize PRs');
});

test('a draft changed before ✅ is rewritten in place and confirmed anew; /scheduled sends the confirmation', async () => {
  const record = { ...futureDraft(), announcedAt: '2026-12-02T16:00:00Z', untrusted: true };
  const changed = updateSeries(record, { text: 'Summarize PRs' }, Date.now(), WARSAW).record;
  assert.deepEqual(
    [changed.state, changed.text, changed.pending, changed.announcedAt, changed.untrusted],
    ['draft', 'Summarize PRs', undefined, undefined, undefined]
  );
  const key = `state/scheduled/${record.id}.json`;
  const { client, objects, telegram, commands } = lane({ [key]: JSON.stringify(record) });
  await commands.announceSeries(record.id);
  const old = telegram.sent.at(-1).markup.inline_keyboard[0][0].callback_data;
  await objects.put(key, JSON.stringify(changed));
  await commands.handleCallback(6, parseCallback(old));
  assert.equal(json(client, key).state, 'draft');
  // /scheduled: 🔎 sends the full confirmation, whose ✅ activates
  await commands.handleCommand('/scheduled');
  const showButton = telegram.sent.at(-1).markup.inline_keyboard[0][0].callback_data;
  assert.equal(showButton, `series:${record.id}:show`);
  await commands.handleCallback(7, parseCallback(showButton));
  assert.match(telegram.sent.at(-1).html, /Summarize PRs/);
  await commands.handleCallback(
    8,
    parseCallback(telegram.sent.at(-1).markup.inline_keyboard[0][0].callback_data)
  );
  assert.equal(json(client, key).state, 'active');
});

test('/timezone moves the active series to the new zone at once', async () => {
  const active = activateSeries(futureDraft(), Date.now(), WARSAW).record;
  const key = `state/scheduled/${active.id}.json`;
  const { client, telegram, commands } = lane({ [key]: JSON.stringify(active) });
  await commands.handleCommand('/timezone America/New_York');
  const moved = json(client, key);
  assert.deepEqual([moved.dueZone, moved.dueAt], ['America/New_York', '2099-01-05T14:00:00Z']);
  assert.match(telegram.sent.at(-1).text, /Регулярні задачі \(1\) тепер за цим часом/);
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

test('unskip buttons: under the skip message and in /scheduled; the tool and the CLI', async () => {
  const record = activateSeries(futureDraft(), Date.now(), WARSAW).record;
  const key = `state/scheduled/${record.id}.json`;
  const { client, objects, telegram, commands } = lane({ [key]: JSON.stringify(record) });
  // ⏭ in /scheduled: the skip message carries ↩️ for that date
  await commands.handleCallback(9, { kind: 'series', id: record.id, value: 'skip' });
  const skipMessage = telegram.sent.find((m) => /Пропускаю повтор 2099-01-05/.test(m.html ?? ''));
  assert.ok(skipMessage);
  const undo = skipMessage.markup.inline_keyboard[0][0];
  assert.equal(undo.text, '↩️ Повернути');
  assert.equal(undo.callback_data, `series:${record.id}:unskip:20990105`);
  assert.ok(Buffer.byteLength(`f|${undo.callback_data}`) <= 64);
  assert.deepEqual(unskipKeyboard(record.id, '2099-01-05'), skipMessage.markup);
  assert.equal(json(client, key).dueDate, '2099-01-12');
  // /scheduled offers ↩️ for the nearest skipped run ahead
  const rows = scheduledKeyboard([json(client, key)], { seriesButtons: true, timeZone: WARSAW });
  assert.deepEqual(
    rows.inline_keyboard.map((row) => row.map((b) => parseCallback(b.callback_data).value)),
    [['pause', 'skip'], ['unskip'], ['del']]
  );
  assert.equal(rows.inline_keyboard[1][0].text, '↩️ Повернути пропуск 1');
  // Pressing ↩️ under the skip message brings it back
  await commands.handleCallback(10, { kind: 'series', id: record.id, value: 'unskip:20990105' });
  assert.match(
    telegram.sent.at(-2)?.text ?? telegram.sent.at(-1).text,
    /Повертаю повтор 2099-01-05/
  );
  assert.deepEqual([json(client, key).dueDate, json(client, key).exceptions], ['2099-01-05', []]);
  // Without a skipped run ahead: no ↩️ row
  assert.equal(
    scheduledKeyboard([json(client, key)], { seriesButtons: true, timeZone: WARSAW })
      .inline_keyboard.length,
    2
  );

  // The tool (by words) and the CLI
  const t = tools(objects);
  await t.scheduleSkip({ id: record.id });
  assert.match(await t.scheduleList({}), /skipped ahead \(can be brought back\): 2099-01-05/);
  assert.match(
    await t.scheduleUnskip({ id: record.id }),
    /Brought back 2099-01-05; next 2099-01-05T08:00:00Z/
  );
  assert.match(
    await t.scheduleUnskip({ id: record.id }),
    /Not brought back: no occurrence of this series is skipped/
  );
  await t.scheduleSkip({ id: record.id });
  const now = () => Date.now();
  assert.match(
    await cli(['unskip', record.id, '2099-01-05'], { store: objects, now }),
    /brought back 2099-01-05; next 2099-01-05T08:00:00Z/
  );
});
