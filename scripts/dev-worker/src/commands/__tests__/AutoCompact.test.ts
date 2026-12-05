import { beforeEach, describe, expect, it } from 'vitest';
import { STATE_KEYS } from '../../constants/state';
import { createTestContainer } from '../../test-utils';
import type { ContextUsage } from '../../types/settings';
import type { InlineButton, InlineKeyboard } from '../../types/telegram';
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
} from '../../utils/Settings';
import { renderStatus } from '../../utils/StatusView';
import { parseCallback } from '../../utils/TelegramFormat';
import { Chat } from '../../services/Chat';
import { FastLaneCommands } from '../FastLaneCommands';
import { SettingsCommands } from '../SettingsCommands';
import {
  bindCommandsFixture,
  bindStateStore,
  recordingChat,
  type CommandsFixture,
  type SentItem,
} from './__mocks__/FastLaneCommands.mock';

const ONE_M = 1000000;
const K400 = 400000;
const K600 = 600000;
const MESSAGE_ID = 5;
const RUNNING = { worker: 'running', turnActive: false, updatedAt: new Date().toISOString() };

/** getContextUsage({ detail: 'summary' }) as the SDK answers it (the fields the window comes from). */
const usage = (window: number, source: string, threshold = window - 33000): ContextUsage => ({
  rawMaxTokens: window,
  autocompactSource: source,
  autoCompactThreshold: threshold,
  percentage: 9,
});

const buttons = (markup: InlineKeyboard | undefined): InlineButton[] =>
  (markup?.inline_keyboard ?? []).flat();

describe('auto-compact window', () => {
  describe('settings', () => {
    it('parses and validates: auto, 1m, 400k, plain tokens; 100K to 1M only', () => {
      expect(parseAutoCompactWindow('auto')).toEqual({ value: null });
      expect(parseAutoCompactWindow('Default')).toEqual({ value: null });
      expect(parseAutoCompactWindow('1m')).toEqual({ value: ONE_M });
      expect(parseAutoCompactWindow('1M')).toEqual({ value: ONE_M });
      expect(parseAutoCompactWindow('400k')).toEqual({ value: K400 });
      expect(parseAutoCompactWindow('0.5m')).toEqual({ value: 500000 });
      expect(parseAutoCompactWindow('500000')).toEqual({ value: 500000 });
      expect(parseAutoCompactWindow('100k')).toEqual({ value: 100000 });
      for (const bad of ['99k', '2m', '0', 'big', '', '-400k'])
        expect(parseAutoCompactWindow(bad).error).toBeTruthy();
      expect(validAutoCompactWindow(null)).toBeNull();
      expect(validAutoCompactWindow(K600)).toBe(K600);
      expect(validAutoCompactWindow(600000.5)).toBeUndefined();
      expect(validAutoCompactWindow(50000)).toBeUndefined();
      expect(validAutoCompactWindow('600000')).toBeUndefined();
      expect(formatWindow(ONE_M)).toBe('1M');
      expect(formatWindow(K400)).toBe('400K');
      expect(formatWindow(967000)).toBe('967K');
      expect(formatWindow(undefined)).toBe('?');
    });

    it('defaults: the worker 1M, the fast lane auto; a stored null is auto, an invalid value the default', () => {
      expect(AUTO_COMPACT_DEFAULTS).toEqual({ fastLane: null, worker: ONE_M });
      const none = resolveSettings(null, null);
      expect(none.worker.autoCompactWindow).toBe(ONE_M);
      expect(none.fastLane.autoCompactWindow).toBeNull();
      const set = resolveSettings(
        { worker: { autoCompactWindow: null }, fastLane: { autoCompactWindow: K600 } },
        null
      );
      expect(set.worker.autoCompactWindow).toBeNull();
      expect(set.fastLane.autoCompactWindow).toBe(K600);
      expect(
        resolveSettings({ worker: { autoCompactWindow: 5 } }, null).worker.autoCompactWindow
      ).toBe(ONE_M);
      // Only settings.json counts: not set there is the code's default (meta.json is no fallback for it)
      expect(resolveSettings({}, { autoCompactWindow: K400 }).worker.autoCompactWindow).toBe(ONE_M);
    });

    it('session options: flag settings at start, none for auto', () => {
      expect(autoCompactOptions(ONE_M)).toEqual({ settings: { autoCompactWindow: ONE_M } });
      expect(autoCompactOptions(null)).toEqual({});
    });

    it("the worker before a turn: a changed value from settings.json, nothing when it is the worker's own", () => {
      expect(changedAutoCompact({ worker: { autoCompactWindow: K400 } }, ONE_M)).toBe(K400);
      expect(changedAutoCompact({ worker: { autoCompactWindow: null } }, ONE_M)).toBeNull();
      expect(changedAutoCompact({ worker: { autoCompactWindow: K400 } }, K400)).toBeUndefined();
      expect(changedAutoCompact({ worker: { model: 'opus' } }, ONE_M)).toBeUndefined();
      expect(changedAutoCompact({ worker: { autoCompactWindow: 'huge' } }, ONE_M)).toBeUndefined();
      expect(changedAutoCompact(null, ONE_M)).toBeUndefined();
    });

    it('window in force and the owner text: auto shows what Claude Code chose; a set one waits for the next session', () => {
      expect(contextWindow(usage(ONE_M, 'settings', 967000))).toEqual({
        window: ONE_M,
        source: 'settings',
        threshold: 967000,
      });
      expect(contextWindow(null)).toBeNull();
      expect(contextWindow({ percentage: 3 })).toBeNull();
      expect(autoCompactState(ONE_M, { inForce: ONE_M, source: 'settings' })).toEqual({
        text: '1M',
        pending: false,
      });
      expect(autoCompactState(null, { inForce: K400, source: 'model-default' })).toEqual({
        text: 'авто (400K)',
        pending: false,
      });
      expect(autoCompactState(K400, { inForce: ONE_M, source: 'settings' })).toEqual({
        text: '1M (з наступної сесії: 400K)',
        pending: true,
      });
      expect(autoCompactState(null, { inForce: ONE_M, source: 'settings' })).toEqual({
        text: '1M (з наступної сесії: авто)',
        pending: true,
      });
      expect(autoCompactState(K600)).toEqual({ text: '600K', pending: false });
      expect(autoCompactState(null)).toEqual({ text: 'авто', pending: false });
    });

    it('in force with min(model window, set): a smaller model window under the value set is applied', () => {
      expect(autoCompactState(K400, { inForce: 200000, source: 'settings' })).toEqual({
        text: '400K (діє 200K)',
        pending: false,
      });
      expect(autoCompactState(ONE_M, { inForce: 200000, source: 'settings' })).toEqual({
        text: '1M (діє 200K)',
        pending: false,
      });
      expect(autoCompactState(K400, { inForce: K600, source: 'settings' }).pending).toBe(true);
      expect(autoCompactState(K400, { inForce: 200000, source: 'model-default' }).pending).toBe(
        true
      );
      expect(autoCompactState(null, { inForce: 200000, source: 'model-default' }).pending).toBe(
        false
      );
      expect(autoCompactState(K400, { inForce: K400 }).pending).toBe(false);
      expect(autoCompactState(K400, { inForce: 200000 }).pending).toBe(true);
    });

    it("the worker's settings section: only an explicit window, never the default", () => {
      expect(explicitAutoCompact({ model: 'opus' })).toEqual({});
      expect(explicitAutoCompact(null)).toEqual({});
      expect(explicitAutoCompact({ autoCompactWindow: K400 })).toEqual({ autoCompactWindow: K400 });
      expect(explicitAutoCompact({ autoCompactWindow: null })).toEqual({ autoCompactWindow: null });
      expect(explicitAutoCompact({ autoCompactWindow: 'big' as never })).toEqual({});
    });

    it('as a setting line: the command text and the description; no control message key (dev-bot gate)', () => {
      expect(controlText({ autoCompactWindow: ONE_M })).toBe('/autocompact 1m');
      expect(controlText({ autoCompactWindow: null })).toBe('/autocompact auto');
      expect(describeControl({ autoCompactWindow: K400 })).toBe('автокомпакт 400K');
      expect(describeControl({ autoCompactWindow: null })).toMatch(/автокомпакт авто/);
      expect(validControl({ autoCompactWindow: K400 })).toBeNull();
    });
  });

  describe('/autocompact in the fast lane', () => {
    let fixture: CommandsFixture;
    let commands: FastLaneCommands;

    function build(objects: Record<string, unknown> = {}, own: ContextUsage | null = null): void {
      const container = createTestContainer();
      fixture = bindCommandsFixture(container, objects, own);
      commands = container.get(FastLaneCommands);
    }

    /** Press the button labelled `label` of the last message with buttons. */
    async function press(label: string): Promise<boolean> {
      const message = [...fixture.sent].reverse().find((item) => item.markup) as SentItem;
      const data = buttons(message.markup).find((b) => b.text.includes(label))?.callback_data;
      expect(data, `no button "${label}"`).toBeTruthy();
      return commands.handleCallback(MESSAGE_ID, parseCallback(data));
    }

    beforeEach(() => build());

    it('its own window, buttons, lane switch; applied to its session, the next session noted', async () => {
      build({}, usage(K400, 'model-default', 367000));
      await commands.handleCommand('/autocompact');
      const view = fixture.sent.at(-1) as SentItem;
      expect(view.html).toMatch(/Автокомпакт \(Лямбда.*<b>авто \(400K\)<\/b>/);
      expect(view.html).toMatch(/Діє зараз: вікно 400K, стиснення з ~367K/);
      expect(buttons(view.markup).map((b) => [b.text, b.callback_data])).toEqual([
        ['✅ Авто', 'acw:auto:f'],
        ['400K', 'acw:400k:f'],
        ['600K', 'acw:600k:f'],
        ['1M', 'acw:1m:f'],
        ['🛠 Показати для: Робочий воркер', 'acw:show:w'],
      ]);
      await press('1M');
      expect(fixture.json(STATE_KEYS.SETTINGS)?.fastLane).toEqual({ autoCompactWindow: ONE_M });
      expect(fixture.applied.at(-1)?.autoCompactWindow).toBe(ONE_M);
      const edited = fixture.sent.at(-1) as SentItem;
      expect(edited.edit).toBe(MESSAGE_ID);
      expect(edited.html).toMatch(/<b>400K \(з наступної сесії: 1M\)<\/b>/);
      expect(edited.html).toMatch(/застосується з наступної сесії Лямбди/);
      expect(buttons(edited.markup)[3].text).toBe('✅ 1M');
      await commands.handleCommand('/autocompact 600k');
      expect(
        (fixture.json(STATE_KEYS.SETTINGS)?.fastLane as Record<string, unknown>).autoCompactWindow
      ).toBe(K600);
      expect(fixture.sent.at(-1)?.text).toMatch(
        /⚡ Лямбда.*автокомпакт 600K.*застосується з наступної сесії Лямбди/
      );
      await commands.handleCommand('/autocompact 5m');
      expect(fixture.sent.at(-1)?.text).toMatch(/\/autocompact auto \| 400k/);
      expect(fixture.toWorker).toHaveLength(0);
    });

    it("for the worker: settings.json only (no control message), the worker's next start", async () => {
      build({
        [STATE_KEYS.PROGRESS]: RUNNING,
        [STATE_KEYS.STATUS]: {
          worker: { ctxWindow: ONE_M, ctxWindowSource: 'settings', ctxThreshold: 967000 },
        },
      });
      await commands.handleCommand('/autocompact');
      await press('Робочий воркер');
      const view = fixture.sent.at(-1) as SentItem;
      expect(view.html).toMatch(/Автокомпакт \(Робочий воркер\): <b>1M<\/b>/);
      expect(view.html).toMatch(/Діє зараз: вікно 1M, стиснення з ~967K/);
      await press('400K');
      expect(fixture.json(STATE_KEYS.SETTINGS)?.worker).toEqual({ autoCompactWindow: K400 });
      expect(fixture.toWorker).toHaveLength(0);
      // The notice once: the view says it, so the other lane's note is not added
      const notice = String(fixture.sent.at(-1)?.html);
      expect(notice.match(/застосується з наступного старту робочого воркера/g)).toHaveLength(1);
      expect(notice).not.toMatch(/робочий воркер застосує з наступного старту/);
      expect(notice).toMatch(/1M \(з наступної сесії: 400K\)/);
    });

    it('/context: each lane window and where compaction starts', async () => {
      build({
        [STATE_KEYS.STATUS]: {
          worker: {
            ctx: 41,
            ctxWindow: ONE_M,
            ctxThreshold: 967000,
            updatedAt: '2026-12-04T10:00:00Z',
          },
          fastLane: {
            ctx: 9,
            ctxWindow: K400,
            ctxThreshold: 367000,
            updatedAt: '2026-12-04T10:00:00Z',
          },
        },
      });
      await commands.handleCommand('/context');
      const text = String(fixture.sent.at(-1)?.text);
      expect(text).toMatch(
        /Робочий воркер: ctx 41% \(на 10:00 UTC\) · вікно 1M, стиснення з ~967K/
      );
      expect(text).toMatch(/Лямбда: ctx 9% \(на 10:00 UTC\) · вікно 400K, стиснення з ~367K/);
    });
  });

  it('/autocompact in the worker: the same commands; its lane applied live, the fast lane only written', async () => {
    const container = createTestContainer();
    const bucket = bindStateStore(container, {});
    const sent: SentItem[] = [];
    container.bind(Chat).toInstance(recordingChat(sent));
    container.bind(SettingsCommands).toSelf();
    const commands = container.get<SettingsCommands>(SettingsCommands);
    const live: Record<string, unknown>[] = [];
    commands.host = {
      lane: 'w',
      readMeta: async () => ({ model: 'opus' }),
      applyLive: async (lane, patch) => {
        live.push({ lane, ...patch });
        return true;
      },
      notifyOther: async (_lane, patch) =>
        'autoCompactWindow' in patch ? 'Лямбда застосує з наступної своєї сесії' : '',
      windowInForce: async (lane) =>
        lane === 'w' ? contextWindow(usage(ONE_M, 'settings', 967000)) : null,
    };
    const settings = () =>
      JSON.parse(String(bucket.read(STATE_KEYS.SETTINGS))) as Record<string, unknown>;
    expect(await commands.handleCommand('autocompact', '')).toBe(true);
    expect(sent.at(-1)?.html).toMatch(/Робочий воркер\): <b>1M<\/b>/);
    await commands.handleCommand('autocompact', 'auto');
    expect(live).toEqual([{ lane: 'w', autoCompactWindow: null }]);
    expect(settings().worker).toEqual({ autoCompactWindow: null });
    expect(sent.at(-1)?.text).toMatch(
      /Робочий воркер: автокомпакт авто.*застосується з наступного старту робочого воркера/
    );
    await commands.handleCallback(9, { kind: 'acw', id: '400k', value: 'f' });
    expect(live).toHaveLength(1);
    expect(settings().fastLane).toEqual({ autoCompactWindow: K400 });
    expect(sent.at(-1)?.html).toMatch(/Лямбда застосує з наступної своєї сесії/);
  });

  describe('the pinned status', () => {
    const record = {
      worker: {
        state: 'running',
        model: 'opus',
        mode: 'bypass',
        ctx: 41,
        autoCompactWindow: ONE_M,
        ctxWindow: ONE_M,
        ctxWindowSource: 'settings',
      },
      fastLane: {
        model: 'sonnet',
        ctx: 9,
        autoCompactWindow: null,
        ctxWindow: K400,
        ctxWindowSource: 'model-default',
      },
      shared: {},
    };

    it('the auto-compact line: set from settings.json, in force from each lane', () => {
      expect(renderStatus(record, { modes: {} })).toMatch(
        /🗜 Автокомпакт: воркер 1M · лямбда авто \(400K\)/
      );
      // The fast lane changed the worker's window: settings.json says 400K while the worker's figures still say 1M
      expect(
        renderStatus(record, { modes: {}, autoCompactSet: { worker: K400, fastLane: null } })
      ).toMatch(/🗜 Автокомпакт: воркер 1M \(з наступної сесії: 400K\) · лямбда авто \(400K\)/);
      expect(
        renderStatus({ worker: { state: 'stopped', autoCompactWindow: ONE_M }, fastLane: {} })
      ).toMatch(/🗜 Автокомпакт: воркер 1M · лямбда авто/);
      expect(renderStatus({ worker: {}, fastLane: {} })).not.toMatch(/Автокомпакт/);
      expect(
        renderStatus(
          { worker: {}, fastLane: {} },
          { autoCompactSet: { worker: ONE_M, fastLane: null } }
        )
      ).toMatch(/🗜 Автокомпакт: воркер 1M · лямбда авто/);
    });

    it('the documented first line is as before (the pinned bar shows ~60 characters)', () => {
      const documented = '🔵🚀 opus · ctx 41% · ⚡sonnet ctx 9% · 5г 12% · тж 30% · 🔊$0.93/10';
      const [first] = renderStatus(
        {
          worker: { ...record.worker, state: 'busy' },
          fastLane: { model: 'sonnet', ctx: 9, ctxWindow: K400, ctxWindowSource: 'model-default' },
          shared: {
            windows: {
              five_hour: { utilization: 0.12, resetsAt: null },
              seven_day: { utilization: 0.3, resetsAt: null },
            },
            speech: '$0.93/10',
          },
        },
        { modes: { bypass: { emoji: '🚀' } }, autoCompactSet: { worker: ONE_M, fastLane: null } }
      ).split('\n');
      expect(first).toBe(documented);
    });
  });
});
