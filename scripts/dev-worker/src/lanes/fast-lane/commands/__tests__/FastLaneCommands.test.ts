import { beforeEach, describe, expect, it } from 'vitest';
import { mock } from 'vitest-mock-extended';
import { HANDOVER_FAILED } from '../../tools/HandOverService';
import { LANGUAGES } from '../../../../constants/i18n';
import { LIMIT_CONTINUATION } from '../../../../constants/limits';
import { STATE_KEYS } from '../../../../constants/state';
import { TURN_STEPS } from '../../../../constants/turnSteps';
import { Translator } from '../../../../i18n/Translator';
import { Chat } from '../../../../services/chat/Chat';
import { ClaudeModels } from '../../../../services/ClaudeModels';
import { projectRecord } from '../../../../services/projects/__tests__/__mocks__/Projects.mock';
import { createTestContainer } from '../../../../test-utils';
import type { InlineKeyboard } from '../../../../types/telegram';
import {
  prefixCallbacks,
  stripCallbackPrefix,
} from '../../../../utils/fast-lane/FastLaneCallbacks';
import type { GeocodedPlace } from '../../../../utils/settings/TimeZones';
import { parseCallback, type ParsedCallback } from '../../../../utils/telegram/TelegramFormat';
import { turnStepsKey } from '../../../../utils/turns/StepsView';
import { FastLaneCommands, parseCommand } from '../FastLaneCommands';
import { SettingsCommands } from '../../../../commands/SettingsCommands';
import {
  bindCommandsFixture,
  bindStateStore,
  recordingChat,
  type CommandsFixture,
  type SentItem,
} from './__mocks__/FastLaneCommands.mock';

const MESSAGE_ID = 77;
const TURN_ID = '0b9f3c1e-1111-4222-8333-444455556666';
const HOUR_MS = 60 * 60 * 1000;
const TASK_ID = '20261116T180417-26071';
const RUNNING = { worker: 'running', turnActive: true, updatedAt: new Date().toISOString() };
const STOPPED = { worker: 'stopped', turnActive: false };
const SETTINGS = STATE_KEYS.SETTINGS;
const PROGRESS = STATE_KEYS.PROGRESS;
const MODEL_ID = 'claude-opus-5-5';
const NOTIFY_OTHER = 'the fast lane applies it from its next answer';

const callbackOf = (markup: InlineKeyboard | undefined, text: string): string | undefined =>
  (markup?.inline_keyboard ?? []).flat().find((button) => button.text.includes(text))
    ?.callback_data;

describe('FastLaneCommands', () => {
  let fixture: CommandsFixture;
  let commands: FastLaneCommands;
  let i18n: Translator;

  function build(objects: Record<string, unknown> = {}, simulation = false): void {
    const container = createTestContainer();
    fixture = bindCommandsFixture(container, objects, null, { simulation });
    commands = container.get(FastLaneCommands);
    i18n = container.get(Translator);
  }

  /** The last thing sent. */
  const last = (): SentItem => fixture.sent.at(-1) as SentItem;

  /** Press the button labelled `text` of the last message with buttons (as dev-bot delivers it: data parsed). */
  async function pressButton(text: string): Promise<boolean> {
    const message = [...fixture.sent].reverse().find((item) => item.markup) as SentItem;
    const data = callbackOf(message.markup, text);
    expect(data, `no button "${text}"`).toBeTruthy();
    return commands.handleCallback(MESSAGE_ID, parseCallback(data));
  }

  const press = (parsed: ParsedCallback, messageId = MESSAGE_ID) =>
    commands.handleCallback(messageId, parsed);
  const settings = () => fixture.json(SETTINGS) as Record<string, Record<string, unknown>>;

  beforeEach(() => build());

  it('parseCommand: name and argument, bot suffix, not a command', () => {
    expect(parseCommand('/model opus')).toEqual({ name: 'model', argument: 'opus' });
    expect(parseCommand('/effort@my_bot')).toEqual({ name: 'effort', argument: '' });
    expect(parseCommand('/timezone  New York ')).toEqual({
      name: 'timezone',
      argument: 'New York',
    });
    expect(parseCommand('як там?')).toBeNull();
    expect(parseCommand('/ ?')).toEqual({ name: '', argument: '' });
  });

  describe('/model, /effort, /mode', () => {
    it('its own buttons with a lane switch, never the SDK', async () => {
      expect(await commands.handleCommand('/model')).toBe(true);
      const model = last();
      expect(model.html).toMatch(/Fast lane/);
      expect(model.html).toContain('<b>sonnet (claude-sonnet-5-6)</b>');
      expect(model.html).toContain('<code>opus</code> (claude-opus-5-6)');
      expect(callbackOf(model.markup, 'Haiku (5.5)')).toBe('model:0:f');
      expect(callbackOf(model.markup, 'Previous versions')).toBe('model:previous:f');
      expect(callbackOf(model.markup, 'Haiku')).toBe('model:0:f');
      expect(callbackOf(model.markup, '✓')).toBe('model:1:f');
      expect(callbackOf(model.markup, 'Show for')).toBe('model:show:w');
      expect(await commands.handleCommand('/effort')).toBe(true);
      const effort = last();
      expect(effort.html).toMatch(/Effort \(Fast lane.*<b>low<\/b>/);
      expect(callbackOf(effort.markup, '✓ low')).toBe('effort:low:f');
      expect(callbackOf(effort.markup, 'Show for')).toBe('effort:show:w');
      // Every callback fits Telegram's limit with the fast lane prefix
      for (const button of [
        ...(model.markup?.inline_keyboard ?? []),
        ...(effort.markup?.inline_keyboard ?? []),
      ].flat())
        expect(() => prefixCallbacks({ inline_keyboard: [[button]] })).not.toThrow();
    });

    it('its own lane goes to settings.json fastLane and its live session', async () => {
      await press({ kind: 'model', id: '0', value: 'f' }, 7);
      expect(settings().fastLane).toEqual({ model: 'haiku' });
      expect(fixture.applied.at(-1)).toEqual({
        model: 'haiku',
        effort: 'low',
        autoCompactWindow: null,
      });
      expect(last().edit).toBe(7);
      expect(last().html).toContain('<b>haiku (claude-haiku-5-5)</b>');
      await commands.handleCommand('/effort default');
      expect(settings().fastLane).toEqual({ model: 'haiku', effort: null });
      expect(fixture.applied.at(-1)).toEqual({
        model: 'haiku',
        effort: null,
        autoCompactWindow: null,
      });
      expect(last().text).toMatch(/Fast lane.*effort model default/);
      await commands.handleCommand('/effort huge');
      expect(last().text).toMatch(/low \| medium/);
      expect(fixture.toWorker).toHaveLength(0);
    });

    it('the worker lane goes to settings.json worker; a running worker also gets a control message', async () => {
      build({ [PROGRESS]: STOPPED });
      await press({ kind: 'model', id: '2', value: 'w' }, 3);
      await press({ kind: 'effort', id: 'high', value: 'w' }, 3);
      await press({ kind: 'mode', id: 'auto', value: '' }, 4);
      expect(settings().worker).toEqual({ model: 'opus', effort: 'high', mode: 'auto' });
      expect(fixture.toWorker).toHaveLength(0);
      expect(last().html).toMatch(/the worker applies it at its next start/);
      expect(fixture.bucket.read(STATE_KEYS.META)).toBeNull();

      build({ [PROGRESS]: RUNNING });
      await press({ kind: 'model', id: '0', value: 'w' }, 3);
      await commands.handleCommand('/mode plan');
      expect(fixture.toWorker).toEqual([
        { text: '/model haiku', control: { model: 'haiku' } },
        { text: '/mode plan', control: { mode: 'plan' } },
      ]);
      expect(last().text).toMatch(/Worker: mode plan \(passed to the worker/);
    });

    it('/model worker <id>: checked, saved for the worker only; a running one is told, a sleeping one starts with it', async () => {
      build({ [PROGRESS]: STOPPED, [SETTINGS]: { fastLane: { model: 'sonnet' } } });
      await commands.handleCommand(`/model worker ${MODEL_ID}`);
      expect(fixture.models.check).toHaveBeenCalledWith(MODEL_ID, undefined);
      expect(settings()).toEqual({ fastLane: { model: 'sonnet' }, worker: { model: MODEL_ID } });
      expect(fixture.applied).toEqual([]);
      expect(fixture.toWorker).toEqual([]);
      expect(last().text).toBe(
        `🛠 Worker: model ${MODEL_ID} (the worker applies it at its next start)`
      );

      build({ [PROGRESS]: RUNNING });
      await commands.handleCommand('/model worker opus-5-5');
      expect(fixture.toWorker).toEqual([
        { text: `/model ${MODEL_ID}`, control: { model: MODEL_ID } },
      ]);
    });

    it('/model <short id> without a lane: the fast lane, the full id; its view shows the id, no button ticked', async () => {
      build();
      await commands.handleCommand('/model Opus-5-5');
      expect(settings()).toEqual({ fastLane: { model: MODEL_ID } });
      expect(fixture.applied.at(-1)).toMatchObject({ model: MODEL_ID });
      await commands.handleCommand('/model lambda');
      expect(last().html).toContain(`⚡ Model (Fast lane (Lambda)): <b>${MODEL_ID}</b>`);
      expect(callbackOf(last().markup, '✓')).toBeUndefined();
    });

    it('/model worker, /effort лямбда high, /autocompact воркер 400k: the lane named, in any chat language', async () => {
      build({ [PROGRESS]: STOPPED });
      await commands.handleCommand('/model worker');
      expect(last().html).toContain('🛠 Model (Worker): <b>opus (claude-opus-5-6)</b>');
      await commands.handleCommand('/effort Лямбда high');
      await commands.handleCommand('/effort worker max');
      await commands.handleCommand('/autocompact воркер 400k');
      expect(settings()).toEqual({
        fastLane: { effort: 'high' },
        worker: { effort: 'max', autoCompactWindow: 400000 },
      });
      // The aliases of the buttons need no check
      await commands.handleCommand('/model worker haiku');
      expect(last().text).toMatch(/model haiku \(claude-haiku-5-5\)/);
      expect(fixture.models.check).not.toHaveBeenCalled();
    });

    it('an id Claude refuses: said, nothing saved nor sent; one it could not check: saved, said so', async () => {
      build({ [PROGRESS]: RUNNING, [SETTINGS]: { worker: { model: 'fable' } } });
      fixture.models.check.mockResolvedValue('refused');
      await commands.handleCommand('/model worker claude-nosuch-1');
      expect(last().text).toBe(
        '⚠️ Could not select model claude-nosuch-1: Claude does not know it, or your plan does not have it.\n🛠 Worker: model fable stays'
      );
      await commands.handleCommand('/model claude-nosuch-1');
      expect(settings()).toEqual({ worker: { model: 'fable' } });
      expect(fixture.toWorker).toEqual([]);
      expect(fixture.applied).toEqual([]);

      fixture.models.check.mockResolvedValue('unchecked');
      await commands.handleCommand(`/model worker ${MODEL_ID}`);
      expect(settings().worker).toEqual({ model: MODEL_ID });
      expect(last().text).toMatch(
        /; the model was not checked: Claude did not answer the check\)$/
      );
    });

    describe('the previous versions', () => {
      const labels = () =>
        (last().markup?.inline_keyboard ?? []).map((row) => row.map((b) => b.text));

      it.each(['f', 'w'])(
        'lane %s: every family without what its alias stands for now',
        async (lane) => {
          build({ [PROGRESS]: STOPPED });
          await press({ kind: 'model', id: 'previous', value: lane }, 5);
          expect(last().edit).toBe(5);
          expect(labels()).toEqual([
            ['Opus 5.5', 'Opus 5', 'Opus 4.8'],
            ['Opus 4.7', 'Opus 4.6'],
            ['Sonnet 5.5', 'Sonnet 5', 'Sonnet 4.6'],
            ['Haiku 4.5'],
            ['Fable 5.1', 'Fable 5'],
            ['⬅️ Back'],
          ]);
          expect(callbackOf(last().markup, 'Opus 5.5')).toBe(`model:${MODEL_ID}:${lane}`);
          expect(callbackOf(last().markup, 'Back')).toBe(`model:show:${lane}`);
          expect(settings()).toBeUndefined();
          // Every callback fits Telegram's limit with the fast lane prefix
          expect(() => prefixCallbacks(last().markup!)).not.toThrow();
        }
      );

      it('one chosen: checked, saved for the lane, the first view again; it is ticked among the versions', async () => {
        build({ [PROGRESS]: RUNNING });
        await press({ kind: 'model', id: MODEL_ID, value: 'w' }, 5);
        expect(fixture.models.check).toHaveBeenCalledWith(MODEL_ID, undefined);
        expect(settings()).toEqual({ worker: { model: MODEL_ID } });
        expect(fixture.toWorker).toEqual([
          { text: `/model ${MODEL_ID}`, control: { model: MODEL_ID } },
        ]);
        expect(last().html).toContain(`🛠 Model (Worker): <b>${MODEL_ID}</b>`);
        await press({ kind: 'model', id: 'previous', value: 'w' }, 5);
        expect(labels()[0][0]).toBe('✓ Opus 5.5');
      });

      it('one the plan does not have: said under the versions, the model stays', async () => {
        build({ [PROGRESS]: RUNNING });
        fixture.models.check.mockResolvedValue('refused');
        await press({ kind: 'model', id: 'claude-opus-4-6', value: 'w' }, 5);
        expect(last().html).toMatch(/Could not select model claude-opus-4-6.*model opus stays/s);
        expect(labels()).toContainEqual(['Haiku 4.5']);
        expect(settings()).toBeUndefined();
        expect(fixture.toWorker).toEqual([]);
      });

      it('Claude Code did not name the models: the aliases without a version, every version offered', async () => {
        fixture.models.resolved.mockResolvedValue({});
        await commands.handleCommand('/model');
        expect(last().html).toContain('<b>sonnet</b>');
        expect(callbackOf(last().markup, '✓ Sonnet')).toBe('model:1:f');
        await press({ kind: 'model', id: 'previous', value: 'f' }, 5);
        expect(labels()[0][0]).toBe('Opus 5.6');
      });
    });

    it('/mode in the fast lane only reads; the buttons are the worker modes', async () => {
      build({ [SETTINGS]: { worker: { mode: 'manual' } } });
      await commands.handleCommand('/mode');
      expect(last().html).toMatch(/Fast lane: always read-only/);
      expect(last().html).toMatch(/Mode: ✋ <b>manual<\/b>/);
      expect(callbackOf(last().markup, 'auto')).toBe('mode:auto');
      await commands.handleCommand('/mode god');
      expect(last().text).toMatch(/bypass \| auto/);
    });
  });

  describe('the worker side of the same commands', () => {
    let worker: SettingsCommands;
    let sent: SentItem[];
    let live: Record<string, unknown>[];
    let read: (key: string) => Record<string, unknown> | undefined;

    function buildWorker(refuse = false): void {
      const container = createTestContainer();
      const bucket = bindStateStore(container, {});
      sent = [];
      live = [];
      container.bind(Chat).toInstance(recordingChat(sent));
      const models = mock<ClaudeModels>();
      models.resolved.mockResolvedValue({});
      container.bind(ClaudeModels).toInstance(models);
      container.bind(SettingsCommands).toSelf();
      worker = container.get(SettingsCommands);
      worker.host = {
        lane: 'w',
        readMeta: async () => ({ model: 'opus', mode: 'auto' }),
        applyLive: async (lane, patch) => {
          live.push({ lane, ...patch });
          return !refuse;
        },
        notifyOther: async () => NOTIFY_OTHER,
        claudeProcess: () => ({}),
        windowInForce: async () => null,
      };
      read = (key) => {
        const text = bucket.read(key);
        return text === null ? undefined : (JSON.parse(text) as Record<string, unknown>);
      };
    }

    it('its lane is applied live, the fast lane only written', async () => {
      buildWorker();
      await worker.handleCommand('model', '');
      const view = sent.at(-1) as SentItem;
      expect(view.html).toMatch(/Worker/);
      expect(callbackOf(view.markup, '✓')).toBe('model:2:w');
      expect(callbackOf(view.markup, 'Show for')).toBe('model:show:f');
      await worker.handleCommand('effort', 'max');
      expect(live).toEqual([{ lane: 'w', effort: 'max' }]);
      expect(read(SETTINGS)?.worker).toEqual({ effort: 'max' });
      // An old button without a lane is the host's own
      await worker.handleCallback(1, { kind: 'model', id: '3', value: '' });
      expect(live.at(-1)).toEqual({ lane: 'w', model: 'fable' });
      await worker.handleCallback(1, { kind: 'mode', id: 'plan', value: '' });
      expect(live.at(-1)).toEqual({ lane: 'w', mode: 'plan' });
      await worker.handleCallback(2, { kind: 'model', id: '0', value: 'f' });
      expect(live).toHaveLength(3);
      expect(read(SETTINGS)?.fastLane).toEqual({ model: 'haiku' });
      expect(sent.at(-1)?.html).toContain(NOTIFY_OTHER);
      expect(await worker.handleCommand('voice', '')).toBe(false);
    });

    it('a change the session refuses is not written', async () => {
      buildWorker(true);
      await worker.handleCommand('model', 'nonexistent-model');
      expect(read(SETTINGS)).toBeUndefined();
    });
  });

  describe('shared settings', () => {
    it('/timezone and /voice: a running worker gets a control message', async () => {
      build({ [PROGRESS]: STOPPED });
      await commands.handleCommand('/timezone Europe/Kyiv');
      expect(settings().shared).toEqual({ timeZone: 'Europe/Kyiv' });
      expect(fixture.toWorker).toHaveLength(0);
      await commands.handleCommand('/voice');
      expect(fixture.voice.voiceCommand).toHaveBeenCalledWith('');

      build({ [PROGRESS]: RUNNING });
      await fixture.workerLink.setShared({ voiceMode: 'on' });
      expect(settings().shared).toEqual({ voiceMode: 'on' });
      expect(fixture.toWorker).toEqual([{ text: '/voice on', control: { voiceMode: 'on' } }]);
    });

    it('/language: buttons, a text argument, an invalid one; kept in settings.json, a running worker told', async () => {
      build({ [PROGRESS]: STOPPED });
      await commands.handleCommand('/language');
      expect(last().html).toContain('Chat language: <b>English</b>');
      expect(callbackOf(last().markup, 'English')).toBe('lang:en');
      expect(callbackOf(last().markup, '✅')).toBe('lang:en');
      expect(callbackOf(last().markup, 'Українська')).toBe('lang:uk');

      await commands.handleCommand('/language de');
      expect(last().text).toBe(`ℹ️ /language ${LANGUAGES.join(' | ')}`);
      expect(settings()).toBeUndefined();

      await pressButton('Українська');
      expect(settings().shared).toEqual({ language: 'uk' });
      expect(i18n.current).toBe('uk');
      expect(last().html).toContain('Мова чату: <b>Українська</b>');
      expect(callbackOf(last().markup, '✅')).toBe('lang:uk');
      expect(fixture.toWorker).toHaveLength(0);
      expect(fixture.menu.set).toHaveBeenCalledExactlyOnceWith('uk');

      build({ [PROGRESS]: RUNNING, [SETTINGS]: { shared: { language: 'uk' } } });
      await commands.handleCommand('/language en');
      expect(settings().shared).toEqual({ language: 'en' });
      expect(last().text).toBe('🌐 Chat language: English');
      expect(fixture.toWorker).toEqual([{ text: '/language en', control: { language: 'en' } }]);
      expect(fixture.menu.set).toHaveBeenCalledExactlyOnceWith('en');
    });

    it('/timezone asks between places of different zones; the press sets it', async () => {
      const places: GeocodedPlace[] = [
        {
          id: 1,
          name: 'Paris',
          country: 'France',
          timezone: 'Europe/Paris',
          population: 2_000_000,
        },
        {
          id: 2,
          name: 'Paris',
          admin1: 'Texas',
          country: 'USA',
          timezone: 'America/Chicago',
          population: 1_500_000,
        },
      ];
      build({ [PROGRESS]: STOPPED });
      fixture.geocoding.searchPlaces.mockResolvedValue(places);
      await commands.handleCommand('/timezone Paris');
      expect(callbackOf(last().markup, 'Texas')).toBe('tz:z:America/Chicago');
      await press({ kind: 'tz', id: 'z', value: 'America/Chicago' }, 9);
      expect(settings().shared.timeZone).toBe('America/Chicago');
    });
  });

  it('/scheduled lists with cancel buttons; a button deletes the task and refreshes the list', async () => {
    const task = {
      id: TASK_ID,
      dueAt: '2026-11-16T19:05:00Z',
      timeZone: 'Europe/Warsaw',
      text: 'Check the flag',
    };
    build({ [`state/scheduled/${TASK_ID}.json`]: task });
    await commands.handleCommand('/scheduled');
    expect(last().html).toMatch(/Check the flag/);
    expect(callbackOf(last().markup, 'Cancel 1')).toBe(`sch:${TASK_ID}`);
    await press({ kind: 'sch', id: TASK_ID, value: '' }, 5);
    expect(fixture.bucket.objects.size).toBe(0);
    expect(last().html).toMatch(/No scheduled tasks/);
  });

  it("/scheduled's cancel of a limit continuation's task: the continuation cancelled too, its queue dropped", async () => {
    const resetsAt = Math.floor((Date.now() + HOUR_MS) / 1000);
    build({
      [LIMIT_CONTINUATION.KEY]: {
        state: 'active',
        limitType: 'five_hour',
        resetsAt,
        continueAt: resetsAt + 60,
        taskId: TASK_ID,
        steps: 0,
        queueOnly: true,
        createdAt: new Date().toISOString(),
        queue: [{ text: 'test', date: Math.floor(Date.now() / 1000) }],
      },
      [`state/scheduled/${TASK_ID}.json`]: {
        id: TASK_ID,
        dueAt: new Date((resetsAt + 60) * 1000).toISOString(),
        timeZone: 'Europe/Warsaw',
        text: i18n.t('worker.limitScheduledMessages'),
      },
    });
    await commands.handleCommand('/scheduled');
    expect(callbackOf(last().markup, 'Cancel 1')).toBe(`sch:${TASK_ID}`);

    await press({ kind: 'sch', id: TASK_ID, value: '' }, 5);

    expect(fixture.json(LIMIT_CONTINUATION.KEY)).toMatchObject({ state: 'cancelled', queue: [] });
    expect(fixture.json(`state/scheduled/${TASK_ID}.json`)).toBeUndefined();
    expect(fixture.sent).toContainEqual({ text: i18n.plural('worker.limitCancelledMessages', 1) });
    expect(last().html).toMatch(/No scheduled tasks/);
  });

  it('"✖️ Don\'t continue" under the worker\'s limit line (lc): the continuation and its scheduled task cancelled', async () => {
    const continuation = {
      state: 'active',
      limitType: 'five_hour',
      resetsAt: Math.floor((Date.now() + HOUR_MS) / 1000),
      continueAt: Math.floor((Date.now() + HOUR_MS) / 1000) + 60,
      taskId: TASK_ID,
      steps: 1,
      createdAt: new Date().toISOString(),
      queue: [],
    };
    build({
      [LIMIT_CONTINUATION.KEY]: continuation,
      [`state/scheduled/${TASK_ID}.json`]: { id: TASK_ID },
    });

    // The button names the limit of its line (`lc:<reset>`)
    const id = String(continuation.resetsAt);
    expect(await press({ kind: LIMIT_CONTINUATION.CALLBACK, id, value: '' }, 5)).toBe(true);

    expect(fixture.json(LIMIT_CONTINUATION.KEY)?.state).toBe('cancelled');
    expect(fixture.json(`state/scheduled/${TASK_ID}.json`)).toBeUndefined();
    expect(fixture.sent).toEqual([{ editButtons: 5 }, { text: i18n.t('worker.limitCancelled') }]);
  });

  it('/stop only to a busy worker; /compact asks before starting a sleeping one', async () => {
    build({ [PROGRESS]: RUNNING });
    await commands.handleCommand('/stop');
    // start: false: dev-bot never starts a worker for a stop or for /compact sent to a running one
    expect(fixture.toWorker).toEqual([
      { text: '/stop', interrupt: true, start: false, reason: 'the owner sent /stop' },
    ]);
    await commands.handleCommand('/compact keep the PR list');
    expect(last().html).toMatch(/Whose context should I compact/);
    expect(last().html).toMatch(/keep the PR list/);
    await pressButton('Worker');
    expect(fixture.toWorker.at(-1)).toEqual({ text: '/compact keep the PR list', start: false });

    // A crashed worker's record (running, not refreshed for an hour): treated as asleep, nothing is sent to it
    build({
      [PROGRESS]: {
        worker: 'running',
        turnActive: true,
        updatedAt: new Date(Date.now() - HOUR_MS).toISOString(),
      },
    });
    await commands.handleCommand('/stop');
    expect(last().text).toMatch(/not running anything/);
    await commands.handleCommand('/compact');
    await pressButton('Worker');
    expect(fixture.toWorker).toHaveLength(0);
    expect(callbackOf(last().markup, 'Start and compact')).toBe('compact:yes');

    build({ [PROGRESS]: STOPPED });
    await commands.handleCommand('/stop');
    expect(last().text).toMatch(/not running anything/);
    await commands.handleCommand('/compact');
    await pressButton('Worker');
    expect(fixture.toWorker).toHaveLength(0);
    expect(callbackOf(last().markup, 'Start and compact')).toBe('compact:yes');
    await press({ kind: 'compact', id: 'yes', value: '' }, 6);
    expect(fixture.toWorker).toEqual([{ text: '/compact' }]);
    await commands.handleCommand('/whatever');
    expect(last().text).toMatch(/do not know this command/);
  });

  it('"🔍 Details" and "✖️ Hide" under a worker\'s turn: its record in that message, without the worker', async () => {
    const step = { n: 1, name: 'Bash', input: { command: 'ls' }, status: 'ok', output: 'a.ts' };
    const statusLine = '✅ Done in 1 s, steps: 1';
    build({ [turnStepsKey(TURN_ID)]: { version: 1, finished: true, statusLine, steps: [step] } });
    fixture.chat.editRich.mockResolvedValue(true);
    const data = { kind: TURN_STEPS.CALLBACK, id: TURN_ID };
    expect(await press({ ...data, value: TURN_STEPS.OPEN })).toBe(true);
    expect(fixture.chat.editRich).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(fixture.chat.editRich.mock.calls)).toContain('a.ts');
    expect(await press({ ...data, value: TURN_STEPS.HIDE })).toBe(true);
    expect(fixture.chat.edit).toHaveBeenCalledExactlyOnceWith(
      MESSAGE_ID,
      statusLine,
      expect.objectContaining({ replyMarkup: expect.anything() })
    );
    expect(fixture.toWorker).toEqual([]);
  });

  describe('/simlimit', () => {
    it("the template's own stack: applied here at once (this lane refuses its next message), then handed to the worker as it came", async () => {
      build({ [PROGRESS]: STOPPED }, true);
      const before = Math.floor(Date.now() / 1000);
      await commands.handleCommand('/simlimit 5h 2');
      await commands.handleCommand('/simlimit off');
      await commands.handleCommand('/simlimit nonsense');
      const [[applied]] = fixture.simulatedLimit.applyOwn.mock.calls;
      expect(applied?.claim).toBe('five_hour');
      expect(applied?.resetsAt).toBeGreaterThanOrEqual(before + 120);
      expect(applied?.resetsAt).toBeLessThanOrEqual(before + 121);
      // Off: the off state (no window); the usage line applies nothing
      expect(fixture.simulatedLimit.applyOwn).toHaveBeenNthCalledWith(2, null);
      expect(fixture.simulatedLimit.applyOwn).toHaveBeenCalledTimes(2);
      expect(fixture.simulatedLimit.applyOwn.mock.invocationCallOrder[0]).toBeLessThan(
        fixture.handOver.handOverRaw.mock.invocationCallOrder[0]
      );
      expect(fixture.toWorker).toEqual([
        { text: '/simlimit 5h 2' },
        { text: '/simlimit off' },
        { text: '/simlimit nonsense' },
      ]);
      expect(fixture.handOver.handOverRaw).toHaveBeenCalledWith(
        { text: '/simlimit off' },
        i18n.t('commands.reasonSimlimit')
      );
    });

    it('any other stack: an unknown command, nothing applied or handed over', async () => {
      build({ [PROGRESS]: STOPPED });
      await commands.handleCommand('/simlimit 5h 2');
      expect(last().text).toMatch(/do not know this command/);
      expect(last().text).not.toContain('/simlimit');
      expect(fixture.simulatedLimit.applyOwn).not.toHaveBeenCalled();
      expect(fixture.toWorker).toEqual([]);
    });
  });

  it("/stop and the worker's /compact: no line of their own, dev-bot's hand-over line is the only one", async () => {
    // dev-bot shows every hand-over that is not a control message ("🛠 Handed over to the worker: …" or "🛠 Long
    // task: starting the worker…"): a second line from this lane told the owner the same event twice
    const handOverLines = () =>
      fixture.sent.filter((item) =>
        /Passed to the worker|Starting the worker/i.test(item.text ?? item.html ?? '')
      );
    build({ [PROGRESS]: RUNNING });
    await commands.handleCommand('/stop');
    await commands.handleCommand('/compact');
    await pressButton('Worker');
    expect(fixture.toWorker).toHaveLength(2);
    expect(handOverLines()).toEqual([]);

    build({ [PROGRESS]: STOPPED });
    await commands.handleCommand('/compact');
    await pressButton('Worker');
    await pressButton('Start and compact');
    expect(fixture.toWorker).toEqual([{ text: '/compact' }]);
    expect(handOverLines()).toEqual([]);
  });

  it('/compact: the lane switch; the fast lane compacts its own session, the worker keeps the instructions', async () => {
    build({ [PROGRESS]: STOPPED });
    await commands.handleCommand('/compact keep the release notes');
    const question = last();
    expect((question.markup?.inline_keyboard[0] ?? []).map((button) => button.text)).toEqual([
      '⚡ Fast lane',
      '🛠 Worker',
    ]);
    expect(callbackOf(question.markup, 'Fast lane')).toMatch(/^cmp:f:[0-9a-f]{12}$/);
    await pressButton('Fast lane');
    expect(fixture.session.compactOwn).toHaveBeenLastCalledWith('keep the release notes');
    expect(fixture.toWorker).toHaveLength(0);
    // The same question pressed again: its instructions are used up, so it is not run without them
    await press(parseCallback(callbackOf(question.markup, 'Fast lane')), 78);
    expect(last().text).toMatch(/no longer current/);
    expect(fixture.session.compactOwn).toHaveBeenCalledTimes(1);
    // Without instructions the buttons carry none (a press works in a later sandbox too)
    await commands.handleCommand('/compact');
    expect(callbackOf(last().markup, 'Fast lane')).toBe('cmp:f');
    await pressButton('Fast lane');
    expect(fixture.session.compactOwn).toHaveBeenLastCalledWith('');
    // 🛠 for a sleeping worker: started only after "✅ Start and compact", with the instructions kept
    await commands.handleCommand('/compact keep the PR list');
    await pressButton('Worker');
    expect(fixture.toWorker).toHaveLength(0);
    expect(callbackOf(last().markup, 'Start and compact')).toMatch(/^compact:yes:[0-9a-f]{12}$/);
    await pressButton('Start and compact');
    expect(fixture.toWorker).toEqual([{ text: '/compact keep the PR list' }]);
    // A question from another sandbox (its instructions are not here): refused, never compacted without them
    await press({ kind: 'compact', id: 'yes', value: 'aaaaaaaaaaaa' }, 79);
    expect(last().text).toMatch(/no longer current/);
    await press({ kind: 'cmp', id: 'w', value: 'bbbbbbbbbbbb' }, 80);
    expect(last().text).toMatch(/no longer current/);
    expect(fixture.toWorker).toHaveLength(1);
    expect(() => prefixCallbacks(question.markup)).not.toThrow();
  });

  it("/background, /context, /agents from the worker's records in S3", async () => {
    build({
      [PROGRESS]: {
        ...RUNNING,
        backgroundTasks: [
          { id: 'b7x2k', type: 'bash', description: 'Wait for CI', since: '2026-11-16T18:00:00Z' },
        ],
        agents: [{ description: 'Implement the fix', since: '2026-11-16T18:05:00Z' }],
      },
      [STATE_KEYS.STATUS]: {
        worker: { ctx: 41.6, updatedAt: '2026-11-16T18:10:00Z' },
        fastLane: { ctx: 7, updatedAt: '2026-11-16T18:11:00Z' },
        shared: {
          windows: {
            five_hour: { utilization: 1.02, resetsAt: Math.floor((Date.now() + HOUR_MS) / 1000) },
            // Reset since: the last known use is not the new window's
            seven_day: { utilization: 0.9, resetsAt: 1 },
          },
        },
      },
    });
    await commands.handleCommand('/background');
    expect(last().html).toMatch(/1\. bash: Wait for CI \(since 18:00 UTC\)/);
    expect(callbackOf(last().markup, 'Stop 1')).toBe('bgs:b7x2k');
    // /agents goes to the running worker itself (its list has the switch buttons and the subagent view)
    const sentBefore = fixture.sent.length;
    await commands.handleCommand('/agents');
    expect(fixture.toWorker.at(-1)).toEqual({ text: '/agents', start: false });
    // dev-bot announces the hand-over; the fast lane adds nothing of its own
    expect(fixture.sent).toHaveLength(sentBefore);
    await commands.handleCommand('/context');
    const context = String(last().text);
    expect(context).toMatch(/5 h 100%❗ ↻/);
    expect(context).toMatch(/week \?/);
    expect(context).toMatch(/Worker: ctx 42% \(at 18:10 UTC\)/);
    expect(context).toMatch(/Fast lane: ctx 7%/);
    i18n.setLanguage('uk');
    await commands.handleCommand('/context');
    expect(String(last().text)).toMatch(
      /^📊 5 год 100%❗ ↻.* · тиждень \?\n🛠 Робочий воркер: ctx 42% \(на 18:10 UTC\)\n⚡ Лямбда: ctx 7%/
    );

    build({
      [PROGRESS]: STOPPED,
      'state/background/t1.json': {
        taskId: 't1',
        description: 'npm test',
        startedAt: '2026-11-16T17:00:00Z',
      },
    });
    await commands.handleCommand('/background');
    expect(last().text).toMatch(/asleep; unfinished.*\n1\. npm test \(since 17:00 UTC\)/);
    await commands.handleCommand('/agents');
    expect(last().text).toMatch(/asleep/);
    // A sleeping worker is never started for /agents
    expect(fixture.toWorker).toHaveLength(0);
  });

  it('/agents: the list from the progress record when the hand-over failed, and how to retry', async () => {
    build({
      [PROGRESS]: {
        worker: 'running',
        turnActive: false,
        updatedAt: new Date().toISOString(),
        agents: [{ description: 'Implement /autocompact', since: '2026-12-04T10:41:00Z' }],
      },
    });
    fixture.handOver.handOverRaw.mockResolvedValue(HANDOVER_FAILED);
    await commands.handleCommand('/agents');
    expect(last().text).toMatch(/1\. Implement \/autocompact[\s\S]*Could not pass/);
  });

  it('/plans: newest first with buttons; a button sends the plan file', async () => {
    build({
      'plans/2026-11-15T15-00-a.md': '# Older plan\n',
      'plans/2026-11-16T09-00-b.md': '# Newer plan\n\n_Decision (x): approved_\n',
    });
    await commands.handleCommand('/plans');
    expect(last().html).toMatch(/1\.<\/b> Newer plan[\s\S]*approved[\s\S]*2\.<\/b> Older plan/);
    await press({ kind: 'plans', id: '0', value: '' }, 1);
    expect(last().file).toMatch(/\/2026-11-16T09-00-b\.md$/);
  });

  it('/projects: the list, a card, and "Continue work" as a task for the worker', async () => {
    build({ 'projects/index/video.json': projectRecord({ state: 'kept' }) });
    await commands.handleCommand('/projects');
    expect(last().html).toContain('Milky Way video');
    const pressed = async (text: string): Promise<void> => {
      const data = stripCallbackPrefix(callbackOf(last().markup, text));
      expect(await commands.handleCallback(MESSAGE_ID, parseCallback(data))).toBe(true);
    };
    await pressed('1');
    await pressed('Continue work');
    expect(fixture.toWorker).toEqual([{ text: expect.stringContaining('project open video') }]);
    expect(fixture.handOver.handOverRaw).toHaveBeenCalledWith(
      expect.anything(),
      i18n.t('projects.reasonContinue', { name: 'video' })
    );
  });

  it('/background stop button: the running worker gets a stopTask control message', async () => {
    const progress = {
      worker: 'running',
      turnActive: false,
      updatedAt: new Date().toISOString(),
      backgroundTasks: [
        { id: 'b7x2k', type: 'bash', description: 'Wait for CI', since: '2026-11-16T18:00:00Z' },
        { type: 'bash', description: 'An old record without an id', since: '2026-11-16T18:01:00Z' },
      ],
    };
    build({ [PROGRESS]: progress });
    await commands.handleCommand('/background');
    expect(last().markup?.inline_keyboard).toHaveLength(1);
    expect(await press({ kind: 'bgs', id: 'b7x2k', value: '' }, 42)).toBe(true);
    expect(fixture.toWorker).toEqual([{ text: '/background', control: { stopTask: 'b7x2k' } }]);
    expect(fixture.sent.at(-2)).toEqual({ editButtons: 42 });
    expect(last().text).toMatch(/Wait for CI/);
    // A task that already ended, a malformed id: nothing goes to the worker
    for (const id of ['gone1', '../x', '']) {
      await press({ kind: 'bgs', id, value: '' }, 43);
      expect(last().text).toMatch(/is gone/);
    }
    expect(fixture.toWorker).toHaveLength(1);
    build({ [PROGRESS]: { ...progress, worker: 'stopped' } });
    await press({ kind: 'bgs', id: 'b7x2k', value: '' }, 44);
    expect(fixture.toWorker).toHaveLength(0);
  });
});
