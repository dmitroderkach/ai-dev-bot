import { beforeEach, describe, expect, it } from 'vitest';
import { HANDOVER_FAILED } from '../../lanes/fast-lane/HandOverService';
import { STATE_KEYS } from '../../constants/state';
import { Chat } from '../../services/Chat';
import { createTestContainer } from '../../test-utils';
import type { InlineKeyboard } from '../../types/telegram';
import { prefixCallbacks } from '../../utils/FastLaneCore';
import type { GeocodedPlace } from '../../utils/SessionState';
import { parseCallback, type ParsedCallback } from '../../utils/TelegramFormat';
import { FastLaneCommands, parseCommand } from '../FastLaneCommands';
import { SettingsCommands } from '../SettingsCommands';
import {
  bindCommandsFixture,
  bindStateStore,
  recordingChat,
  type CommandsFixture,
  type SentItem,
} from './__mocks__/FastLaneCommands.mock';

const MESSAGE_ID = 77;
const HOUR_MS = 60 * 60 * 1000;
const TASK_ID = '20261116T180417-26071';
const RUNNING = { worker: 'running', turnActive: true, updatedAt: new Date().toISOString() };
const STOPPED = { worker: 'stopped', turnActive: false };
const SETTINGS = STATE_KEYS.SETTINGS;
const PROGRESS = STATE_KEYS.PROGRESS;

const callbackOf = (markup: InlineKeyboard | undefined, text: string): string | undefined =>
  (markup?.inline_keyboard ?? []).flat().find((button) => button.text.includes(text))
    ?.callback_data;

describe('FastLaneCommands', () => {
  let fixture: CommandsFixture;
  let commands: FastLaneCommands;

  function build(objects: Record<string, unknown> = {}): void {
    const container = createTestContainer();
    fixture = bindCommandsFixture(container, objects);
    commands = container.get(FastLaneCommands);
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
      expect(model.html).toMatch(/Лямбда/);
      expect(model.html).toMatch(/<b>sonnet<\/b>/);
      expect(callbackOf(model.markup, 'Haiku')).toBe('model:0:f');
      expect(callbackOf(model.markup, '✓')).toBe('model:1:f');
      expect(callbackOf(model.markup, 'Показати для')).toBe('model:show:w');
      expect(await commands.handleCommand('/effort')).toBe(true);
      const effort = last();
      expect(effort.html).toMatch(/Effort \(Лямбда.*<b>low<\/b>/);
      expect(callbackOf(effort.markup, '✓ low')).toBe('effort:low:f');
      expect(callbackOf(effort.markup, 'Показати для')).toBe('effort:show:w');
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
      expect(last().html).toMatch(/<b>haiku<\/b>/);
      await commands.handleCommand('/effort default');
      expect(settings().fastLane).toEqual({ model: 'haiku', effort: null });
      expect(fixture.applied.at(-1)).toEqual({
        model: 'haiku',
        effort: null,
        autoCompactWindow: null,
      });
      expect(last().text).toMatch(/Лямбда.*effort за замовчуванням моделі/);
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
      expect(last().html).toMatch(/застосує при наступному старті/);
      expect(fixture.bucket.read(STATE_KEYS.META)).toBeNull();

      build({ [PROGRESS]: RUNNING });
      await press({ kind: 'model', id: '0', value: 'w' }, 3);
      await commands.handleCommand('/mode plan');
      expect(fixture.toWorker).toEqual([
        { text: '/model haiku', control: { model: 'haiku' } },
        { text: '/mode plan', control: { mode: 'plan' } },
      ]);
      expect(last().text).toMatch(/Робочий воркер: режим plan \(передано/);
    });

    it('/mode in the fast lane only reads; the buttons are the worker modes', async () => {
      build({ [SETTINGS]: { worker: { mode: 'manual' } } });
      await commands.handleCommand('/mode');
      expect(last().html).toMatch(/Лямбда: завжди лише читає/);
      expect(last().html).toMatch(/Режим: ✋ <b>manual<\/b>/);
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
      container.bind(SettingsCommands).toSelf();
      worker = container.get(SettingsCommands);
      worker.host = {
        lane: 'w',
        readMeta: async () => ({ model: 'opus', mode: 'auto' }),
        applyLive: async (lane, patch) => {
          live.push({ lane, ...patch });
          return !refuse;
        },
        notifyOther: async () => 'Лямбда застосує з наступної відповіді',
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
      expect(view.html).toMatch(/Робочий воркер/);
      expect(callbackOf(view.markup, '✓')).toBe('model:2:w');
      expect(callbackOf(view.markup, 'Показати для')).toBe('model:show:f');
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
      expect(sent.at(-1)?.html).toMatch(/Лямбда застосує з наступної відповіді/);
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
      await commands.setShared({ voiceMode: 'on' });
      expect(settings().shared).toEqual({ voiceMode: 'on' });
      expect(fixture.toWorker).toEqual([{ text: '/voice on', control: { voiceMode: 'on' } }]);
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
    expect(callbackOf(last().markup, 'Скасувати 1')).toBe(`sch:${TASK_ID}`);
    await press({ kind: 'sch', id: TASK_ID, value: '' }, 5);
    expect(fixture.bucket.objects.size).toBe(0);
    expect(last().html).toMatch(/Запланованих задач немає/);
  });

  it('/stop only to a busy worker; /compact asks before starting a sleeping one', async () => {
    build({ [PROGRESS]: RUNNING });
    await commands.handleCommand('/stop');
    // start: false: dev-bot never starts a worker for a stop or for /compact sent to a running one
    expect(fixture.toWorker).toEqual([
      { text: '/stop', interrupt: true, start: false, reason: 'the owner sent /stop' },
    ]);
    await commands.handleCommand('/compact keep the PR list');
    expect(last().html).toMatch(/Чий контекст стиснути/);
    expect(last().html).toMatch(/keep the PR list/);
    await pressButton('Робочий воркер');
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
    expect(last().text).toMatch(/нічого не виконує/);
    await commands.handleCommand('/compact');
    await pressButton('Робочий воркер');
    expect(fixture.toWorker).toHaveLength(0);
    expect(callbackOf(last().markup, 'Підняти')).toBe('compact:yes');

    build({ [PROGRESS]: STOPPED });
    await commands.handleCommand('/stop');
    expect(last().text).toMatch(/нічого не виконує/);
    await commands.handleCommand('/compact');
    await pressButton('Робочий воркер');
    expect(fixture.toWorker).toHaveLength(0);
    expect(callbackOf(last().markup, 'Підняти')).toBe('compact:yes');
    await press({ kind: 'compact', id: 'yes', value: '' }, 6);
    expect(fixture.toWorker).toEqual([{ text: '/compact' }]);
    await commands.handleCommand('/whatever');
    expect(last().text).toMatch(/не знаю/);
  });

  it("/stop and the worker's /compact: no line of their own, dev-bot's hand-over line is the only one", async () => {
    // dev-bot shows every hand-over that is not a control message ("🛠 Передано робочому воркеру: …" or "🛠 Довга
    // задача: піднімаю робочий воркер…"): a second line from this lane told the owner the same event twice
    const handOverLines = () =>
      fixture.sent.filter((item) =>
        /Передав робочому|Піднімаю робочий/.test(item.text ?? item.html ?? '')
      );
    build({ [PROGRESS]: RUNNING });
    await commands.handleCommand('/stop');
    await commands.handleCommand('/compact');
    await pressButton('Робочий воркер');
    expect(fixture.toWorker).toHaveLength(2);
    expect(handOverLines()).toEqual([]);

    build({ [PROGRESS]: STOPPED });
    await commands.handleCommand('/compact');
    await pressButton('Робочий воркер');
    await pressButton('Підняти');
    expect(fixture.toWorker).toEqual([{ text: '/compact' }]);
    expect(handOverLines()).toEqual([]);
  });

  it('/compact: the lane switch; the fast lane compacts its own session, the worker keeps the instructions', async () => {
    build({ [PROGRESS]: STOPPED });
    await commands.handleCommand('/compact keep the release notes');
    const question = last();
    expect((question.markup?.inline_keyboard[0] ?? []).map((button) => button.text)).toEqual([
      '⚡ Лямбда',
      '🛠 Робочий воркер',
    ]);
    expect(callbackOf(question.markup, 'Лямбда')).toMatch(/^cmp:f:[0-9a-f]{12}$/);
    await pressButton('Лямбда');
    expect(fixture.session.compactOwn).toHaveBeenLastCalledWith('keep the release notes');
    expect(fixture.toWorker).toHaveLength(0);
    // The same question pressed again: its instructions are used up, so it is not run without them
    await press(parseCallback(callbackOf(question.markup, 'Лямбда')), 78);
    expect(last().text).toMatch(/неактуальне/);
    expect(fixture.session.compactOwn).toHaveBeenCalledTimes(1);
    // Without instructions the buttons carry none (a press works in a later sandbox too)
    await commands.handleCommand('/compact');
    expect(callbackOf(last().markup, 'Лямбда')).toBe('cmp:f');
    await pressButton('Лямбда');
    expect(fixture.session.compactOwn).toHaveBeenLastCalledWith('');
    // 🛠 for a sleeping worker: started only after "✅ Підняти і стиснути", with the instructions kept
    await commands.handleCommand('/compact keep the PR list');
    await pressButton('Робочий воркер');
    expect(fixture.toWorker).toHaveLength(0);
    expect(callbackOf(last().markup, 'Підняти')).toMatch(/^compact:yes:[0-9a-f]{12}$/);
    await pressButton('Підняти');
    expect(fixture.toWorker).toEqual([{ text: '/compact keep the PR list' }]);
    // A question from another sandbox (its instructions are not here): refused, never compacted without them
    await press({ kind: 'compact', id: 'yes', value: 'aaaaaaaaaaaa' }, 79);
    expect(last().text).toMatch(/неактуальне/);
    await press({ kind: 'cmp', id: 'w', value: 'bbbbbbbbbbbb' }, 80);
    expect(last().text).toMatch(/неактуальне/);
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
        shared: { windows: { five_hour: { utilization: 0.12, resetsAt: 1794859200 } } },
      },
    });
    await commands.handleCommand('/background');
    expect(last().html).toMatch(/1\. bash: Wait for CI \(з 18:00 UTC\)/);
    expect(callbackOf(last().markup, 'Зупинити 1')).toBe('bgs:b7x2k');
    // /agents goes to the running worker itself (its list has the switch buttons and the subagent view)
    const sentBefore = fixture.sent.length;
    await commands.handleCommand('/agents');
    expect(fixture.toWorker.at(-1)).toEqual({ text: '/agents', start: false });
    // dev-bot announces the hand-over; the fast lane adds nothing of its own
    expect(fixture.sent).toHaveLength(sentBefore);
    await commands.handleCommand('/context');
    const context = String(last().text);
    expect(context).toMatch(/5 год 12%/);
    expect(context).toMatch(/тиждень \?/);
    expect(context).toMatch(/Робочий воркер: ctx 42% \(на 18:10 UTC\)/);
    expect(context).toMatch(/Лямбда: ctx 7%/);

    build({
      [PROGRESS]: STOPPED,
      'state/background/t1.json': {
        taskId: 't1',
        description: 'npm test',
        startedAt: '2026-11-16T17:00:00Z',
      },
    });
    await commands.handleCommand('/background');
    expect(last().text).toMatch(/спить; незавершені.*\n1\. npm test/);
    await commands.handleCommand('/agents');
    expect(last().text).toMatch(/спить/);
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
    expect(last().text).toMatch(/1\. Implement \/autocompact[\s\S]*Не вдалося передати/);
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
      expect(last().text).toMatch(/вже немає/);
    }
    expect(fixture.toWorker).toHaveLength(1);
    build({ [PROGRESS]: { ...progress, worker: 'stopped' } });
    await press({ kind: 'bgs', id: 'b7x2k', value: '' }, 44);
    expect(fixture.toWorker).toHaveLength(0);
  });
});
