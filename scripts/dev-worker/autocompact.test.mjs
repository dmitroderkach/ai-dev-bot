/**
 * Tests of the auto-compact window per lane (plan "/autocompact command and the auto-compact window in the status"):
 * settings.mjs (parsing, defaults, the worker's sync before a turn, the session options), the shared /autocompact
 * (settings-commands.mjs) in the fast lane and in the worker, the pinned status and /context:
 * `node --test scripts/dev-worker/*.test.mjs`.
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createFastLaneCommands } from './fast-lane-commands.mjs';
import { createSettingsCommands } from './settings-commands.mjs';
import { renderStatus } from './status.mjs';
import { parseCallback } from './telegram-format.mjs';
import {
  AUTO_COMPACT_DEFAULTS,
  autoCompactOptions,
  autoCompactState,
  changedAutoCompact,
  contextWindow,
  controlText,
  describeControl,
  explicitAutoCompact,
  formatWindow,
  parseAutoCompactWindow,
  resolveSettings,
  validAutoCompactWindow,
  validControl,
} from './settings.mjs';

const SETTINGS = 'state/settings.json';
const STATUS = 'state/status.json';

function memoryStore(initial = {}) {
  const objects = new Map(Object.entries(initial).map(([k, v]) => [k, JSON.stringify(v)]));
  return {
    objects,
    json: (key) => (objects.has(key) ? JSON.parse(objects.get(key)) : undefined),
    get: async (key) => objects.get(key) ?? null,
    getJson: async (key) => (objects.has(key) ? JSON.parse(objects.get(key)) : null),
    list: async (prefix) => [...objects.keys()].filter((key) => key.startsWith(prefix)),
    delete: async (key) => objects.delete(key),
    async updateJson(key, patch) {
      const current = objects.has(key) ? JSON.parse(objects.get(key)) : {};
      const merged = typeof patch === 'function' ? patch(current) : { ...current, ...patch };
      objects.set(key, JSON.stringify(merged));
      return merged;
    },
  };
}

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

const RUNNING = {
  worker: 'running',
  turnActive: false,
  updatedAt: new Date().toISOString(),
};

/** getContextUsage({ detail: 'summary' }) as the SDK answers it (the fields the window comes from). */
const usage = (window, source, threshold = window - 33000) => ({
  rawMaxTokens: window,
  autocompactSource: source,
  autoCompactThreshold: threshold,
  percentage: 9,
});

function fastLane({ objects = {}, own = null } = {}) {
  const store = memoryStore(objects);
  const telegram = recordingTelegram();
  const applied = [];
  const toWorker = [];
  const commands = createFastLaneCommands({
    telegram,
    store,
    voice: { voiceCommand: async () => {}, onVoiceButton: async () => {} },
    toWorker: async (message) => toWorker.push(message),
    applyFastLane: async (value) => applied.push(value),
    searchPlaces: async () => [],
    download: async () => '',
    ownContext: async () => own,
  });
  return { commands, store, telegram, applied, toWorker };
}

const buttons = (markup) => markup.inline_keyboard.flat();
const press = (host, label, messageId = 5) => {
  const message = [...host.telegram.sent].reverse().find((item) => item.markup);
  const data = buttons(message.markup).find((b) => b.text.includes(label))?.callback_data;
  assert.ok(data, `no button "${label}"`);
  return host.commands.handleCallback(messageId, parseCallback(data));
};

// ---------------------------------------------------------------------------------------------- settings.mjs

test('parsing and validation: auto, 1m, 400k, plain tokens; 100K to 1M only', () => {
  assert.deepEqual(parseAutoCompactWindow('auto'), { value: null });
  assert.deepEqual(parseAutoCompactWindow('Default'), { value: null });
  assert.deepEqual(parseAutoCompactWindow('1m'), { value: 1000000 });
  assert.deepEqual(parseAutoCompactWindow('1M'), { value: 1000000 });
  assert.deepEqual(parseAutoCompactWindow('400k'), { value: 400000 });
  assert.deepEqual(parseAutoCompactWindow('0.5m'), { value: 500000 });
  assert.deepEqual(parseAutoCompactWindow('500000'), { value: 500000 });
  assert.deepEqual(parseAutoCompactWindow('100k'), { value: 100000 });
  for (const bad of ['99k', '2m', '0', 'big', '', '-400k'])
    assert.ok(parseAutoCompactWindow(bad).error, bad);
  assert.equal(validAutoCompactWindow(null), null);
  assert.equal(validAutoCompactWindow(600000), 600000);
  assert.equal(validAutoCompactWindow(600000.5), undefined);
  assert.equal(validAutoCompactWindow(50000), undefined);
  assert.equal(validAutoCompactWindow('600000'), undefined);
  assert.equal(formatWindow(1000000), '1M');
  assert.equal(formatWindow(400000), '400K');
  assert.equal(formatWindow(967000), '967K');
  assert.equal(formatWindow(undefined), '?');
});

test('defaults: the worker 1M, the fast lane auto; a stored null is auto, an invalid value the default', () => {
  assert.deepEqual(AUTO_COMPACT_DEFAULTS, { fastLane: null, worker: 1000000 });
  const none = resolveSettings(null, null);
  assert.equal(none.worker.autoCompactWindow, 1000000);
  assert.equal(none.fastLane.autoCompactWindow, null);
  const set = resolveSettings(
    { worker: { autoCompactWindow: null }, fastLane: { autoCompactWindow: 600000 } },
    null
  );
  assert.equal(set.worker.autoCompactWindow, null);
  assert.equal(set.fastLane.autoCompactWindow, 600000);
  assert.equal(
    resolveSettings({ worker: { autoCompactWindow: 5 } }, null).worker.autoCompactWindow,
    1000000
  );
  // Only settings.json counts: not set there is the code's default (meta.json is no fallback for it)
  assert.equal(
    resolveSettings({}, { autoCompactWindow: 400000 }).worker.autoCompactWindow,
    1000000
  );
});

test('the session options: flag settings at start, none for auto', () => {
  assert.deepEqual(autoCompactOptions(1000000), { settings: { autoCompactWindow: 1000000 } });
  assert.deepEqual(autoCompactOptions(null), {});
});

test("the worker before a turn: a changed value from settings.json, nothing when it is the worker's own", () => {
  assert.equal(changedAutoCompact({ worker: { autoCompactWindow: 400000 } }, 1000000), 400000);
  assert.equal(changedAutoCompact({ worker: { autoCompactWindow: null } }, 1000000), null);
  assert.equal(changedAutoCompact({ worker: { autoCompactWindow: 400000 } }, 400000), undefined);
  assert.equal(changedAutoCompact({ worker: { model: 'opus' } }, 1000000), undefined);
  assert.equal(changedAutoCompact({ worker: { autoCompactWindow: 'huge' } }, 1000000), undefined);
  assert.equal(changedAutoCompact(null, 1000000), undefined);
});

test('window in force and the owner text: auto shows what Claude Code chose; a set one waits for the next session', () => {
  assert.deepEqual(contextWindow(usage(1000000, 'settings', 967000)), {
    window: 1000000,
    source: 'settings',
    threshold: 967000,
  });
  assert.equal(contextWindow(null), null);
  assert.equal(contextWindow({ percentage: 3 }), null);
  assert.deepEqual(autoCompactState(1000000, { inForce: 1000000, source: 'settings' }), {
    text: '1M',
    pending: false,
  });
  assert.deepEqual(autoCompactState(null, { inForce: 400000, source: 'model-default' }), {
    text: 'авто (400K)',
    pending: false,
  });
  assert.deepEqual(autoCompactState(400000, { inForce: 1000000, source: 'settings' }), {
    text: '1M (з наступної сесії: 400K)',
    pending: true,
  });
  // Back to auto while the session still runs with a window from settings: waits too
  assert.deepEqual(autoCompactState(null, { inForce: 1000000, source: 'settings' }), {
    text: '1M (з наступної сесії: авто)',
    pending: true,
  });
  assert.deepEqual(autoCompactState(600000), { text: '600K', pending: false });
  assert.deepEqual(autoCompactState(null), { text: 'авто', pending: false });
});

test('in force with min(model window, set): a smaller model window under the value set is applied, not pending', () => {
  // haiku's 200K under 400K set, the worker's 1M on a model without 1M: taken from settings, no larger than set
  assert.deepEqual(autoCompactState(400000, { inForce: 200000, source: 'settings' }), {
    text: '400K (діє 200K)',
    pending: false,
  });
  assert.deepEqual(autoCompactState(1000000, { inForce: 200000, source: 'settings' }), {
    text: '1M (діє 200K)',
    pending: false,
  });
  // A larger window from settings is the old value; the model's default while a value is set: not taken yet
  assert.equal(autoCompactState(400000, { inForce: 600000, source: 'settings' }).pending, true);
  assert.equal(
    autoCompactState(400000, { inForce: 200000, source: 'model-default' }).pending,
    true
  );
  // Nothing set: in force when the window is the model's default
  assert.equal(autoCompactState(null, { inForce: 200000, source: 'model-default' }).pending, false);
  // Figures without a source (an older image): only an exact match
  assert.equal(autoCompactState(400000, { inForce: 400000 }).pending, false);
  assert.equal(autoCompactState(400000, { inForce: 200000 }).pending, true);
});

test("the worker's settings section: only an explicit window, never the default", () => {
  assert.deepEqual(explicitAutoCompact({ model: 'opus' }), {});
  assert.deepEqual(explicitAutoCompact(null), {});
  assert.deepEqual(explicitAutoCompact({ autoCompactWindow: 400000 }), {
    autoCompactWindow: 400000,
  });
  assert.deepEqual(explicitAutoCompact({ autoCompactWindow: null }), { autoCompactWindow: null });
  assert.deepEqual(explicitAutoCompact({ autoCompactWindow: 'big' }), {});
});

test('as a setting line: the command text and the description; no control message key (dev-bot gate)', () => {
  assert.equal(controlText({ autoCompactWindow: 1000000 }), '/autocompact 1m');
  assert.equal(controlText({ autoCompactWindow: null }), '/autocompact auto');
  assert.equal(describeControl({ autoCompactWindow: 400000 }), 'автокомпакт 400K');
  assert.match(describeControl({ autoCompactWindow: null }), /автокомпакт авто/);
  assert.equal(validControl({ autoCompactWindow: 400000 }), null);
});

// ---------------------------------------------------------------------------------------------- /autocompact

test('fast lane /autocompact: its own window, buttons, lane switch; applied to its session, next session noted', async () => {
  const lane = fastLane({ own: usage(400000, 'model-default', 367000) });
  await lane.commands.handleCommand('/autocompact');
  const view = lane.telegram.sent.at(-1);
  assert.match(view.html, /Автокомпакт \(Лямбда.*<b>авто \(400K\)<\/b>/);
  assert.match(view.html, /Діє зараз: вікно 400K, стиснення з ~367K/);
  assert.deepEqual(
    buttons(view.markup).map((b) => [b.text, b.callback_data]),
    [
      ['✅ Авто', 'acw:auto:f'],
      ['400K', 'acw:400k:f'],
      ['600K', 'acw:600k:f'],
      ['1M', 'acw:1m:f'],
      ['🛠 Показати для: Робочий воркер', 'acw:show:w'],
    ]
  );
  // A button: written to fastLane, the live session gets it, the view says it waits for the next session
  await press(lane, '1M');
  assert.deepEqual(lane.store.json(SETTINGS).fastLane, { autoCompactWindow: 1000000 });
  assert.equal(lane.applied.at(-1).autoCompactWindow, 1000000);
  const edited = lane.telegram.sent.at(-1);
  assert.equal(edited.edit, 5);
  assert.match(edited.html, /<b>400K \(з наступної сесії: 1M\)<\/b>/);
  assert.match(edited.html, /застосується з наступної сесії Лямбди/);
  assert.equal(buttons(edited.markup)[3].text, '✅ 1M');
  // The argument form
  await lane.commands.handleCommand('/autocompact 600k');
  assert.equal(lane.store.json(SETTINGS).fastLane.autoCompactWindow, 600000);
  assert.match(
    lane.telegram.sent.at(-1).text,
    /⚡ Лямбда.*автокомпакт 600K.*застосується з наступної сесії Лямбди/
  );
  await lane.commands.handleCommand('/autocompact 5m');
  assert.match(lane.telegram.sent.at(-1).text, /\/autocompact auto \| 400k/);
  assert.equal(lane.toWorker.length, 0);
});

test("fast lane /autocompact for the worker: settings.json only (no control message), the worker's next start", async () => {
  const lane = fastLane({
    objects: {
      'state/progress.json': RUNNING,
      [STATUS]: {
        worker: { ctxWindow: 1000000, ctxWindowSource: 'settings', ctxThreshold: 967000 },
      },
    },
  });
  await lane.commands.handleCommand('/autocompact');
  await press(lane, 'Робочий воркер');
  const view = lane.telegram.sent.at(-1);
  // The worker's figures from the status record: 1M set and in force
  assert.match(view.html, /Автокомпакт \(Робочий воркер\): <b>1M<\/b>/);
  assert.match(view.html, /Діє зараз: вікно 1M, стиснення з ~967K/);
  await press(lane, '400K');
  assert.deepEqual(lane.store.json(SETTINGS).worker, { autoCompactWindow: 400000 });
  assert.equal(lane.toWorker.length, 0);
  // The notice once: the view says it, so the other lane's note is not added
  const notice = lane.telegram.sent.at(-1).html;
  assert.equal(notice.match(/застосується з наступного старту робочого воркера/g)?.length, 1);
  assert.doesNotMatch(notice, /робочий воркер застосує з наступного старту/);
  assert.match(lane.telegram.sent.at(-1).html, /1M \(з наступної сесії: 400K\)/);
});

test('worker /autocompact: the same module; its lane applied live, the fast lane only written', async () => {
  const store = memoryStore();
  const telegram = recordingTelegram();
  const live = [];
  const commands = createSettingsCommands({
    host: 'w',
    telegram,
    store,
    readMeta: async () => ({ model: 'opus' }),
    applyLive: async (lane, patch) => {
      live.push({ lane, ...patch });
      return true;
    },
    notifyOther: async (lane, patch) =>
      'autoCompactWindow' in patch ? 'Лямбда застосує з наступної своєї сесії' : '',
    windowInForce: async (lane) =>
      lane === 'w' ? contextWindow(usage(1000000, 'settings', 967000)) : null,
  });
  assert.equal(await commands.handleCommand('autocompact', ''), true);
  assert.match(telegram.sent.at(-1).html, /Робочий воркер\): <b>1M<\/b>/);
  await commands.handleCommand('autocompact', 'auto');
  assert.deepEqual(live, [{ lane: 'w', autoCompactWindow: null }]);
  assert.deepEqual(store.json(SETTINGS).worker, { autoCompactWindow: null });
  assert.match(
    telegram.sent.at(-1).text,
    /Робочий воркер: автокомпакт авто.*застосується з наступного старту робочого воркера/
  );
  await commands.handleCallback(9, { kind: 'acw', id: '400k', value: 'f' });
  assert.equal(live.length, 1);
  assert.deepEqual(store.json(SETTINGS).fastLane, { autoCompactWindow: 400000 });
  assert.match(telegram.sent.at(-1).html, /Лямбда застосує з наступної своєї сесії/);
});

// ---------------------------------------------------------------------------------------------- status, /context

test('pinned status: the auto-compact line (set from settings.json, in force from each lane); the first line unchanged', () => {
  const record = {
    worker: {
      state: 'running',
      model: 'opus',
      mode: 'bypass',
      ctx: 41,
      autoCompactWindow: 1000000,
      ctxWindow: 1000000,
      ctxWindowSource: 'settings',
    },
    fastLane: {
      model: 'sonnet',
      ctx: 9,
      autoCompactWindow: null,
      ctxWindow: 400000,
      ctxWindowSource: 'model-default',
    },
    shared: {},
  };
  const text = renderStatus(record, { modes: {} });
  assert.match(text, /🗜 Автокомпакт: воркер 1M · лямбда авто \(400K\)/);
  // The fast lane changed the worker's window: settings.json says 400K while the worker's own figures still say 1M
  const set = { worker: 400000, fastLane: null };
  assert.match(
    renderStatus(record, { modes: {}, autoCompactSet: set }),
    /🗜 Автокомпакт: воркер 1M \(з наступної сесії: 400K\) · лямбда авто \(400K\)/
  );
  // A sleeping worker (no window in force): the value set only; no figures at all: no line
  assert.match(
    renderStatus({ worker: { state: 'stopped', autoCompactWindow: 1000000 }, fastLane: {} }),
    /🗜 Автокомпакт: воркер 1M · лямбда авто/
  );
  assert.doesNotMatch(renderStatus({ worker: {}, fastLane: {} }), /Автокомпакт/);
  assert.match(
    renderStatus(
      { worker: {}, fastLane: {} },
      { autoCompactSet: { worker: 1000000, fastLane: null } }
    ),
    /🗜 Автокомпакт: воркер 1M · лямбда авто/
  );
});

test('pinned status: the documented first line is as before (the pinned bar shows ~60 characters)', () => {
  // docs/DEV_WORKER.md "Pinned status": the example first line, before /autocompact and now
  const documented = '🔵🚀 opus · ctx 41% · ⚡sonnet ctx 9% · 5г 12% · тж 30% · 🔊$0.93/10';
  const record = {
    worker: {
      state: 'busy',
      mode: 'bypass',
      model: 'opus',
      ctx: 41,
      autoCompactWindow: 1000000,
      ctxWindow: 1000000,
      ctxWindowSource: 'settings',
    },
    fastLane: { model: 'sonnet', ctx: 9, ctxWindow: 400000, ctxWindowSource: 'model-default' },
    shared: {
      windows: { five_hour: { utilization: 0.12 }, seven_day: { utilization: 0.3 } },
      speech: '$0.93/10',
    },
  };
  const [first] = renderStatus(record, {
    modes: { bypass: { emoji: '🚀' } },
    autoCompactSet: { worker: 1000000, fastLane: null },
  }).split('\n');
  assert.equal(first, documented);
  assert.ok([...first].length <= [...documented].length);
});

test('/context in the fast lane: each lane window and where compaction starts', async () => {
  const lane = fastLane({
    objects: {
      [STATUS]: {
        worker: {
          ctx: 41,
          ctxWindow: 1000000,
          ctxThreshold: 967000,
          updatedAt: '2026-12-04T10:00:00Z',
        },
        fastLane: {
          ctx: 9,
          ctxWindow: 400000,
          ctxThreshold: 367000,
          updatedAt: '2026-12-04T10:00:00Z',
        },
      },
    },
  });
  await lane.commands.handleCommand('/context');
  const text = lane.telegram.sent.at(-1).text;
  assert.match(text, /Робочий воркер: ctx 41% \(на 10:00 UTC\) · вікно 1M, стиснення з ~967K/);
  assert.match(text, /Лямбда: ctx 9% \(на 10:00 UTC\) · вікно 400K, стиснення з ~367K/);
});
