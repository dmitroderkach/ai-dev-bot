import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LANGUAGE_CALLBACK } from '../../../../commands/LanguageCommand';
import { PROJECTS } from '../../../../constants/projects';
import { TURN_STEPS } from '../../../../constants/turnSteps';
import { CALLBACK_PREFIX } from '../../../../constants/chat';
import type { Language } from '../../../../constants/i18n';
import { languageName } from '../../../../i18n/languages';
import { Translator } from '../../../../i18n/Translator';
import type { PendingEntry } from '../../../../services/chat/Interactions';
import { PROJECT_ACTIONS } from '../../../../services/projects/ProjectMessages';
import {
  createTestContainer,
  futureSeriesDraft,
  seriesDraft,
  SERIES_NOW,
} from '../../../../test-utils';
import type { ScheduledRecord } from '../../../../types/scheduled';
import type { ContextUsage } from '../../../../types/settings';
import { scheduledHtml, scheduledKeyboard } from '../../../../utils/schedule/ScheduledKeyboards';
import { SCHEDULED_PREFIX } from '../../../../utils/schedule/ScheduledRecords';
import { formatWindow } from '../../../../utils/Settings';
import { callbackData } from '../../../../utils/telegram/TelegramFormat';
import type { TurnState } from '../../session/WorkerState';
import type { QueuedMessage } from '../../session/MessageDelivery';
import type { PlanWindow } from '../../../../utils/state/StatusView';
import { WorkerCommands } from '../WorkerCommands';
import { bindWorkerCommandsMocks, type WorkerCommandsMocks } from './__mocks__/WorkerCommands.mock';

/** Usage as the SDK's getContextUsage returns it (the model name included). */
/** How the worker starts Claude Code (a typed model id is checked with it). */
const CLAUDE_PROCESS = { cwd: '/repo', env: {} };
type ContextUsageWithModel = ContextUsage & { model: string };

const NOW = SERIES_NOW;
const RECEIVED_AT = NOW - 1;
const EARLIER = 0;
const MESSAGE_ID = 42;
const AGENT_INDEX = 3;
const PLAN_INDEX = 2;
const PROJECT = 'video';
const PENDING_ID = 'p1';
const TASK_ID = 'task_1';
const RETRY_ID = 'r1';
const ANSWER = 'yes';
const KYIV = 'Europe/Kyiv';
const MODEL = 'opus';
const UK: Language = 'uk';
const INSTRUCTIONS = 'keep the plan';
const AUTO_COMPACT = 400_000;
const SECOND_MS = 1000;
const FIVE_HOUR_RESET_S = (NOW + (2 * 60 + 15) * 60 * SECOND_MS) / SECOND_MS;
const WEEK_RESET_S = FIVE_HOUR_RESET_S * 2;
const WEEK_RESET_TEXT = 'Fri 21:00';
const CONTEXT: ContextUsageWithModel = {
  percentage: 61.4,
  totalTokens: 610_400,
  rawMaxTokens: 1_000_000,
  autocompactSource: 'settings',
  autoCompactThreshold: 900_000,
  model: MODEL,
};
const FIVE_HOUR: PlanWindow = { utilization: 0.12, resetsAt: FIVE_HOUR_RESET_S };
const WEEK: PlanWindow = { utilization: 0.14, resetsAt: WEEK_RESET_S };
const SCHEDULED_ID = '20261202T160000-7';
const EARLY: ScheduledRecord = { id: 'early', text: 'Early task', dueAt: '2026-12-03T08:00:00Z' };
const LATE: ScheduledRecord = { id: 'late', text: 'Late task', dueAt: '2026-12-04T08:00:00Z' };
const UNDATED: ScheduledRecord = { id: 'undated', text: 'No time' };
const EXPIRED_DRAFT: ScheduledRecord = {
  ...seriesDraft(),
  id: 'expired',
  createdAt: '2026-11-28T00:00:00Z',
};

const text = (value: string): QueuedMessage => ({ text: value });
const press = (data: string): QueuedMessage => ({
  callback: { data, message_id: MESSAGE_ID },
});

describe('WorkerCommands', () => {
  let mocks: WorkerCommandsMocks;
  let commands: WorkerCommands;
  let i18n: Translator;

  beforeEach(() => {
    vi.useFakeTimers({ now: NOW });
    const container = createTestContainer();
    mocks = bindWorkerCommandsMocks(container);
    i18n = container.get(Translator);
    commands = container.get(WorkerCommands);
    mocks.state.lastActivity = EARLIER;
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  describe('configure: the hosts of the shared commands', () => {
    beforeEach(() => commands.configure());

    it('settings: the worker lane, its meta and its window in force', async () => {
      const host = mocks.settingsCommands.host;
      const window = { window: AUTO_COMPACT, source: 'settings', threshold: null };
      mocks.state.patchMeta({ model: MODEL });
      mocks.settings.windowInForce.mockResolvedValue(window);

      expect(host.lane).toBe('w');
      expect(await host.readMeta()).toEqual({ model: MODEL });
      expect(await host.windowInForce('w')).toBe(window);
      mocks.session.claudeProcess.mockReturnValue(CLAUDE_PROCESS);
      expect(host.claudeProcess()).toBe(CLAUDE_PROCESS);
      expect(mocks.settings.windowInForce).toHaveBeenCalledWith('w');
    });

    it('settings: a change of the worker lane goes to its live session', async () => {
      const host = mocks.settingsCommands.host;
      mocks.settings.setModel.mockResolvedValue(true);
      mocks.settings.setEffort.mockResolvedValue(false);
      mocks.settings.setMode.mockResolvedValue(true);
      mocks.settings.setAutoCompact.mockResolvedValue(true);

      expect(await host.applyLive('w', { model: MODEL })).toBe(true);
      expect(await host.applyLive('w', { effort: null })).toBe(false);
      expect(await host.applyLive('w', { mode: 'plan' })).toBe(true);
      expect(await host.applyLive('w', { autoCompactWindow: AUTO_COMPACT })).toBe(true);
      expect(await host.applyLive('w', { other: true })).toBe(true);

      expect(mocks.settings.setModel).toHaveBeenCalledWith(MODEL);
      expect(mocks.settings.setEffort).toHaveBeenCalledWith('default');
      expect(mocks.settings.setMode).toHaveBeenCalledWith('plan', { quiet: true });
      expect(mocks.settings.setAutoCompact).toHaveBeenCalledWith(AUTO_COMPACT);
    });

    it('settings: a change of the fast lane is a line about when it applies there', async () => {
      const host = mocks.settingsCommands.host;

      expect(await host.notifyOther('f', { autoCompactWindow: AUTO_COMPACT })).toBe(
        i18n.t('worker.fastLaneNextSession')
      );
      expect(await host.notifyOther('f', { model: MODEL })).toBe(
        i18n.t('worker.fastLaneNextAnswer')
      );
    });

    it('language: saved, Claude told, the pinned status follows', async () => {
      await mocks.language.persist(UK);
      mocks.language.onChanged();

      expect(mocks.settings.setLanguage).toHaveBeenCalledWith(UK);
      expect(mocks.delivery.deliverLanguageNote).toHaveBeenCalled();
      expect(mocks.pinned.scheduleUpdate).toHaveBeenCalled();
    });

    it("compact: the worker's own session compacts; the fast lane's is out of reach", async () => {
      await mocks.compact.compactLane('w', INSTRUCTIONS);

      expect(mocks.delivery.compact).toHaveBeenCalledWith(INSTRUCTIONS);
      expect(mocks.chat.say).not.toHaveBeenCalled();

      await mocks.compact.compactLane('f', INSTRUCTIONS);

      expect(mocks.delivery.compact).toHaveBeenCalledTimes(1);
      expect(mocks.chat.say).toHaveBeenCalledWith(i18n.t('worker.fastLaneCompactsItself'));
    });
  });

  describe('stop', () => {
    it.each(['/stop', '/STOP@my_bot'])('%s stops the turn and is no activity', async (command) => {
      const message = text(command);

      await commands.handle(message, RECEIVED_AT);

      expect(mocks.delivery.stopTurn).toHaveBeenCalledWith(message);
      expect(mocks.delivery.deliver).not.toHaveBeenCalled();
      expect(mocks.state.lastActivity).toBe(EARLIER);
    });

    it('an interrupt stops the turn', async () => {
      const message: QueuedMessage = { interrupt: true };

      await commands.handle(message, RECEIVED_AT);

      expect(mocks.delivery.stopTurn).toHaveBeenCalledWith(message);
    });

    it('"/stop" as the caption of a file is a message for Claude', async () => {
      const message: QueuedMessage = {
        text: '/stop',
        attachments: [{ kind: 'photo', file_id: 'f1' }],
      };

      await commands.handle(message, RECEIVED_AT);

      expect(mocks.delivery.stopTurn).not.toHaveBeenCalled();
      expect(mocks.delivery.deliver).toHaveBeenCalledWith(message, RECEIVED_AT);
    });
  });

  describe('commands', () => {
    it('a settings command (bot suffix, any case) is answered by the shared commands', async () => {
      mocks.settingsCommands.handleCommand.mockResolvedValue(true);

      await commands.handle(text(`/Model@my_bot ${MODEL}`), RECEIVED_AT);

      expect(mocks.settingsCommands.handleCommand).toHaveBeenCalledWith('model', MODEL);
      expect(mocks.delivery.deliver).not.toHaveBeenCalled();
      expect(mocks.state.lastActivity).toBe(NOW);
    });

    it('/compact typed here: the lane switch, with or without instructions', async () => {
      await commands.handle(text(`/compact ${INSTRUCTIONS}`), RECEIVED_AT);
      await commands.handle(text('/compact'), RECEIVED_AT);

      expect(mocks.settingsCommands.handleCommand).toHaveBeenCalledWith('compact', INSTRUCTIONS);
      expect(mocks.compact.handleCommand).toHaveBeenNthCalledWith(1, INSTRUCTIONS);
      expect(mocks.compact.handleCommand).toHaveBeenNthCalledWith(2, '');
      expect(mocks.delivery.compact).not.toHaveBeenCalled();
    });

    it('/compact handed over by the fast lane: the worker compacts at once', async () => {
      await commands.handle({ text: `/compact ${INSTRUCTIONS}`, handover: true }, RECEIVED_AT);
      await commands.handle({ text: '/compact', handover: true }, RECEIVED_AT);

      expect(mocks.delivery.compact).toHaveBeenNthCalledWith(1, INSTRUCTIONS);
      expect(mocks.delivery.compact).toHaveBeenNthCalledWith(2, undefined);
      expect(mocks.compact.handleCommand).not.toHaveBeenCalled();
    });

    it.each([
      ['/agents', () => mocks.agents.report],
      ['/plans@my_bot', () => mocks.plans.report],
      ['/projects', () => mocks.projects.report],
      ['/background', () => mocks.background.report],
    ])('%s: its report', async (command, target) => {
      await commands.handle(text(command), RECEIVED_AT);

      expect(target()).toHaveBeenCalled();
      expect(mocks.delivery.deliver).not.toHaveBeenCalled();
    });

    it('/status: a fresh pinned status', async () => {
      await commands.handle(text('/status'), RECEIVED_AT);

      expect(mocks.pinned.update).toHaveBeenCalledWith({ fresh: true });
    });

    it('/timezone with and without a place', async () => {
      await commands.handle(text(`/timezone ${KYIV}`), RECEIVED_AT);
      await commands.handle(text('/timezone'), RECEIVED_AT);

      expect(mocks.timeZone.command).toHaveBeenNthCalledWith(1, KYIV);
      expect(mocks.timeZone.command).toHaveBeenNthCalledWith(2, undefined);
    });

    it('/voice goes to the voice command', async () => {
      await commands.handle(text('/voice on'), RECEIVED_AT);
      await commands.handle(text('/voice'), RECEIVED_AT);

      expect(mocks.voice.voiceCommand).toHaveBeenNthCalledWith(1, 'on');
      expect(mocks.voice.voiceCommand).toHaveBeenNthCalledWith(2, undefined);
    });

    it('/language goes to the language command (no argument: empty)', async () => {
      await commands.handle(text(`/language ${UK}`), RECEIVED_AT);
      await commands.handle(text('/language'), RECEIVED_AT);

      expect(mocks.language.command).toHaveBeenNthCalledWith(1, UK);
      expect(mocks.language.command).toHaveBeenNthCalledWith(2, '');
    });

    it('/simlimit in any other stack: not a command, the text goes to Claude as any other', async () => {
      const message = text('/simlimit 5h 2');

      await commands.handle(message, RECEIVED_AT);

      expect(mocks.simulated.command).not.toHaveBeenCalled();
      expect(mocks.delivery.deliver).toHaveBeenCalledWith(message, RECEIVED_AT);
    });

    it("/simlimit in the template's own stack (as typed or handed over): the simulated limit", async () => {
      const container = createTestContainer();
      const own = bindWorkerCommandsMocks(container, { simulation: true });
      const ownCommands = container.get<WorkerCommands>(WorkerCommands);

      await ownCommands.handle(text('/simlimit 5h 2'), RECEIVED_AT);
      await ownCommands.handle({ text: '/simlimit@my_bot off', handover: true }, RECEIVED_AT);
      await ownCommands.handle(text('/simlimit'), RECEIVED_AT);

      expect(own.simulated.command.mock.calls).toEqual([['5h 2'], ['off'], [undefined]]);
      expect(own.delivery.deliver).not.toHaveBeenCalled();
    });
  });

  describe('messages for Claude', () => {
    it('plain text is delivered, marked as activity', async () => {
      const message = text('  how is it going?  ');

      await commands.handle(message, RECEIVED_AT);

      expect(mocks.delivery.deliver).toHaveBeenCalledWith(message, RECEIVED_AT);
      expect(mocks.state.lastActivity).toBe(NOW);
    });

    it('a message without text is delivered', async () => {
      const message: QueuedMessage = { attachments: [{ kind: 'voice', file_id: 'v1' }] };

      await commands.handle(message, RECEIVED_AT);

      expect(mocks.delivery.deliver).toHaveBeenCalledWith(message, RECEIVED_AT);
    });

    it('while a question waits, the text is its answer', async () => {
      const message = text(ANSWER);
      mocks.interactions.answersPending.mockReturnValue(true);

      await commands.handle(message, RECEIVED_AT);

      expect(mocks.interactions.answersPending).toHaveBeenCalledWith(message);
      expect(mocks.delivery.answerPending).toHaveBeenCalledWith(message);
      expect(mocks.delivery.deliver).not.toHaveBeenCalled();
    });

    it('an unknown command while a question waits is a message for Claude, not the answer', async () => {
      const message = text('/unknown thing');
      mocks.interactions.answersPending.mockReturnValue(true);

      await commands.handle(message, RECEIVED_AT);

      expect(mocks.settingsCommands.handleCommand).toHaveBeenCalledWith('unknown', 'thing');
      expect(mocks.delivery.answerPending).not.toHaveBeenCalled();
      expect(mocks.delivery.deliver).toHaveBeenCalledWith(message, RECEIVED_AT);
    });
  });

  it("continue work on a side project: the task is the owner's message for Claude", async () => {
    commands.configure();
    await mocks.projects.continueWork('continue video', 'reason');
    expect(mocks.delivery.deliver).toHaveBeenCalledWith({ text: 'continue video' });
  });

  describe('buttons', () => {
    it('a settings button: handled by the shared commands, progress follows, activity marked', async () => {
      mocks.settingsCommands.handleCallback.mockResolvedValue(true);

      await commands.handle(press(callbackData('model', '0', 'w')), RECEIVED_AT);

      expect(mocks.activity.scheduleProgress).toHaveBeenCalled();
      expect(mocks.settingsCommands.handleCallback).toHaveBeenCalledWith(MESSAGE_ID, {
        kind: 'model',
        id: '0',
        value: 'w',
      });
      expect(mocks.compact.handleCallback).not.toHaveBeenCalled();
      expect(mocks.state.lastActivity).toBe(NOW);
    });

    it('the /compact lane switch: handled by the compact command', async () => {
      mocks.compact.handleCallback.mockResolvedValue(true);

      await commands.handle(press(callbackData('compact', 'w', 'tok')), RECEIVED_AT);

      expect(mocks.compact.handleCallback).toHaveBeenCalledWith(MESSAGE_ID, {
        kind: 'compact',
        id: 'w',
        value: 'tok',
      });
      expect(mocks.interactions.pendingForButton).not.toHaveBeenCalled();
    });

    it.each([
      [
        'agents',
        callbackData('agents', AGENT_INDEX),
        () => mocks.agents.onButton,
        [MESSAGE_ID, AGENT_INDEX],
      ],
      [
        'tz',
        callbackData('tz', PENDING_ID, 'more'),
        () => mocks.timeZone.onButton,
        [MESSAGE_ID, PENDING_ID, 'more'],
      ],
      [
        'retry',
        callbackData('retry', RETRY_ID),
        () => mocks.delivery.onRetryButton,
        [MESSAGE_ID, RETRY_ID],
      ],
      [
        'bg',
        callbackData('bg', TASK_ID, 'all'),
        () => mocks.background.onRestoreButton,
        [MESSAGE_ID, TASK_ID, 'all'],
      ],
      [
        'voice',
        callbackData('voice', 'mode', 'on'),
        () => mocks.voice.onVoiceButton,
        [MESSAGE_ID, 'mode', 'on'],
      ],
      [
        LANGUAGE_CALLBACK,
        callbackData(LANGUAGE_CALLBACK, UK),
        () => mocks.language.onButton,
        [MESSAGE_ID, UK],
      ],
      ['plans', callbackData('plans', PLAN_INDEX), () => mocks.plans.send, [PLAN_INDEX]],
      [
        '/projects (a stack without the fast lane)',
        `${CALLBACK_PREFIX}${callbackData(PROJECTS.CALLBACK, PROJECT, PROJECT_ACTIONS.KEEP)}`,
        () => mocks.projects.onButton,
        [MESSAGE_ID, PROJECT, PROJECT_ACTIONS.KEEP],
      ],
      [
        '"🔍 Details" of an ended turn (a stack without the fast lane)',
        `${CALLBACK_PREFIX}${callbackData(TURN_STEPS.CALLBACK, TASK_ID, TURN_STEPS.OPEN)}`,
        () => mocks.stepDetails.onButton,
        [MESSAGE_ID, TASK_ID, TURN_STEPS.OPEN],
      ],
      [
        '"🔍 Details" pressed as its turn ended',
        callbackData(TURN_STEPS.CALLBACK, TASK_ID, TURN_STEPS.HIDE),
        () => mocks.stepDetails.onButton,
        [MESSAGE_ID, TASK_ID, TURN_STEPS.HIDE],
      ],
    ] as const)('%s buttons go to their owner', async (_kind, data, target, args) => {
      await commands.handle(press(data), RECEIVED_AT);

      expect(target()).toHaveBeenCalledWith(...args);
      expect(mocks.interactions.pendingForButton).not.toHaveBeenCalled();
    });

    it("the running turn's step details stay with its status message", async () => {
      mocks.turnStatus.onButton.mockResolvedValue(true);
      await commands.handle(press(callbackData(TURN_STEPS.CALLBACK, TASK_ID, '0')), RECEIVED_AT);
      expect(mocks.turnStatus.onButton).toHaveBeenCalledExactlyOnceWith(TASK_ID, '0');
      expect(mocks.stepDetails.onButton).not.toHaveBeenCalled();
    });

    it('a question button answers the question waiting for it', async () => {
      const entry: PendingEntry = { id: PENDING_ID, kind: 'q' };
      mocks.interactions.pendingForButton.mockResolvedValue(entry);

      await commands.handle(press(callbackData('q', PENDING_ID, '0.1')), RECEIVED_AT);

      expect(mocks.interactions.pendingForButton).toHaveBeenCalledWith(MESSAGE_ID, 'q', PENDING_ID);
      expect(mocks.interactions.onQuestionButton).toHaveBeenCalledWith(entry, '0.1');
    });

    it('a plan button goes to the permissions', async () => {
      const entry: PendingEntry = { id: PENDING_ID, kind: 'p' };
      mocks.interactions.pendingForButton.mockResolvedValue(entry);

      await commands.handle(press(callbackData('p', PENDING_ID, 'approve')), RECEIVED_AT);

      expect(mocks.permissions.onPlanButton).toHaveBeenCalledWith(entry, 'approve');
    });

    it('a permission button resolves the prompt with the decision', async () => {
      const resolve = vi.fn();
      mocks.interactions.pendingForButton.mockResolvedValue({
        id: PENDING_ID,
        kind: 'perm',
        resolve,
      });

      await commands.handle(press(callbackData('perm', PENDING_ID, 'allow')), RECEIVED_AT);

      expect(resolve).toHaveBeenCalledWith({ decision: 'allow' });
    });

    describe('"✖️ Don\'t continue" (the fast lane\'s data: here only in a stack without the fast lane)', () => {
      it.each([
        ['as either lane sends it', `${CALLBACK_PREFIX}lc:${FIVE_HOUR_RESET_S}`],
        [
          'a line sent with the prefix twice',
          `${CALLBACK_PREFIX}${CALLBACK_PREFIX}lc:${FIVE_HOUR_RESET_S}`,
        ],
        ['without the prefix', `lc:${FIVE_HOUR_RESET_S}`],
      ])(
        '%s: cancelled through the shared record, never the stale-question answer',
        async (_case, data) => {
          await commands.handle(press(data), RECEIVED_AT);

          expect(mocks.limitCancel.press).toHaveBeenCalledWith(
            MESSAGE_ID,
            String(FIVE_HOUR_RESET_S),
            expect.any(Function)
          );
          expect(mocks.interactions.pendingForButton).not.toHaveBeenCalled();
          expect(mocks.settingsCommands.handleCallback).not.toHaveBeenCalled();
          expect(mocks.chat.say).not.toHaveBeenCalled();
        }
      );

      it('the worker busy is this worker\'s turn now ("too late" when one runs)', async () => {
        await commands.handle(press(`${CALLBACK_PREFIX}lc:${FIVE_HOUR_RESET_S}`), RECEIVED_AT);
        const [, , workerBusy] = mocks.limitCancel.press.mock.calls[0];

        expect(await workerBusy()).toBe(false);
        mocks.state.turn = {} as TurnState;
        expect(await workerBusy()).toBe(true);
      });
    });

    it('a button of nothing waiting (stale) or of an unknown kind does nothing', async () => {
      mocks.interactions.pendingForButton.mockResolvedValueOnce(null);
      await commands.handle(press(callbackData('q', PENDING_ID, '0')), RECEIVED_AT);

      mocks.interactions.pendingForButton.mockResolvedValueOnce({ id: PENDING_ID, kind: 'odd' });
      await commands.handle(press(callbackData('odd', PENDING_ID, '0')), RECEIVED_AT);

      expect(mocks.interactions.onQuestionButton).not.toHaveBeenCalled();
      expect(mocks.permissions.onPlanButton).not.toHaveBeenCalled();
      expect(mocks.delivery.deliver).not.toHaveBeenCalled();
    });
  });

  describe('control messages from the fast lane', () => {
    const settingsLine = (...parts: string[]) =>
      i18n.t('worker.controlApplied', { settings: parts.join(', ') });

    it('the live settings the session took are confirmed in one line; no activity', async () => {
      mocks.settings.setModel.mockResolvedValue(true);
      mocks.settings.setEffort.mockResolvedValue(true);
      mocks.settings.setMode.mockResolvedValue(false);

      await commands.handle(
        { text: `/model ${MODEL}`, control: { model: MODEL, effort: 'default', mode: 'plan' } },
        RECEIVED_AT
      );

      expect(mocks.settings.setModel).toHaveBeenCalledWith(MODEL);
      expect(mocks.settings.setEffort).toHaveBeenCalledWith('default');
      expect(mocks.settings.setMode).toHaveBeenCalledWith('plan', { quiet: true });
      expect(mocks.chat.say).toHaveBeenCalledWith(
        settingsLine(
          `${i18n.t('settings.nameModel')} ${MODEL}`,
          `${i18n.t('settings.nameEffort')} ${i18n.t('settings.modelDefault')}`
        )
      );
      expect(mocks.settingsCommands.handleCommand).not.toHaveBeenCalled();
      expect(mocks.delivery.deliver).not.toHaveBeenCalled();
      expect(mocks.state.lastActivity).toBe(EARLIER);
    });

    it('nothing taken: nothing said', async () => {
      mocks.settings.setModel.mockResolvedValue(false);

      await commands.handle({ control: { model: MODEL } }, RECEIVED_AT);

      expect(mocks.chat.say).not.toHaveBeenCalled();
    });

    it('nothing valid: nothing done', async () => {
      await commands.handle({ text: '/model', control: { model: '' } }, RECEIVED_AT);

      expect(mocks.settings.setModel).not.toHaveBeenCalled();
      expect(mocks.chat.say).not.toHaveBeenCalled();
      expect(mocks.delivery.deliver).not.toHaveBeenCalled();
    });

    it('a new time zone: in meta, a note for Claude, saved, confirmed', async () => {
      await commands.handle({ control: { timeZone: KYIV, voiceMode: 'on' } }, RECEIVED_AT);

      expect(mocks.state.meta).toEqual({ timeZone: KYIV, voiceMode: 'on' });
      expect(mocks.state.notesForClaude).toHaveLength(1);
      expect(mocks.state.notesForClaude[0]).toContain(KYIV);
      expect(mocks.settings.saveMetaQuietly).toHaveBeenCalled();
      expect(mocks.delivery.deliverLanguageNote).toHaveBeenCalled();
      expect(mocks.chat.say).toHaveBeenCalledWith(
        settingsLine(
          `${i18n.t('settings.nameTimeZone')} ${KYIV}`,
          `${i18n.t('settings.nameVoiceMode')} on`
        )
      );
    });

    it('a new chat language: saved and its note delivered, no time zone note', async () => {
      await commands.handle({ control: { language: UK } }, RECEIVED_AT);

      expect(mocks.state.meta).toEqual({ language: UK });
      expect(mocks.state.notesForClaude).toEqual([]);
      expect(mocks.delivery.deliverLanguageNote).toHaveBeenCalled();
      expect(mocks.chat.say).toHaveBeenCalledWith(
        settingsLine(`${i18n.t('settings.nameLanguage')} ${languageName(UK)}`)
      );
    });

    it('a background task to stop: stopped, nothing else said', async () => {
      await commands.handle({ control: { stopTask: TASK_ID } }, RECEIVED_AT);

      expect(mocks.background.stop).toHaveBeenCalledWith(TASK_ID);
      expect(mocks.settings.saveMetaQuietly).not.toHaveBeenCalled();
      expect(mocks.chat.say).not.toHaveBeenCalled();
    });
  });

  describe('/context', () => {
    it('context, both plan windows with their resets, the tokens and the auto-compact window', async () => {
      mocks.settings.contextUsage.mockResolvedValue(CONTEXT);
      mocks.settings.workerAutoCompact.mockReturnValue(CONTEXT.rawMaxTokens ?? null);
      mocks.limits.planWindows.mockResolvedValue({ five_hour: FIVE_HOUR, seven_day: WEEK });
      mocks.limits.weekdayTimeText.mockReturnValue(WEEK_RESET_TEXT);

      await commands.handle(text('/context'), RECEIVED_AT);

      expect(mocks.limits.weekdayTimeText).toHaveBeenCalledWith(WEEK_RESET_S);
      expect(mocks.chat.say).toHaveBeenCalledWith(
        [
          `ctx 61% · 5h 12% ↻2h15m · week 14% ↻${WEEK_RESET_TEXT}`,
          i18n.t('worker.contextTokens', { used: 610, max: 1000, model: MODEL }),
          i18n.t('worker.contextAutoCompact', {
            state: formatWindow(CONTEXT.rawMaxTokens),
            threshold: i18n.t('worker.contextCompactsFrom', {
              window: formatWindow(CONTEXT.autoCompactThreshold),
            }),
          }),
        ].join('\n')
      );
    });

    it('windows without resets, no compaction threshold', async () => {
      const context: ContextUsageWithModel = {
        ...CONTEXT,
        autocompactSource: undefined,
        autoCompactThreshold: undefined,
      };
      mocks.settings.contextUsage.mockResolvedValue(context);
      mocks.settings.workerAutoCompact.mockReturnValue(CONTEXT.rawMaxTokens ?? null);
      mocks.limits.planWindows.mockResolvedValue({
        five_hour: { ...FIVE_HOUR, resetsAt: null },
        seven_day: { ...WEEK, resetsAt: null },
      });

      await commands.handle(text('/context'), RECEIVED_AT);

      const [said] = mocks.chat.say.mock.calls[0];
      const lines = said.split('\n');
      expect(lines[0]).toBe('ctx 61% · 5h 12% · week 14%');
      expect(lines[2]).toBe(
        i18n.t('worker.contextAutoCompact', {
          state: formatWindow(CONTEXT.rawMaxTokens),
          threshold: '',
        })
      );
      expect(mocks.limits.weekdayTimeText).not.toHaveBeenCalled();
    });

    it('nothing known yet: question marks and when the limits show up', async () => {
      mocks.settings.contextUsage.mockResolvedValue(null);
      mocks.limits.planWindows.mockResolvedValue({});

      await commands.handle(text('/context'), RECEIVED_AT);

      expect(mocks.chat.say).toHaveBeenCalledWith(
        ['ctx ? · 5h ? · week ?', i18n.t('worker.limitsAfterFirstAnswer')].join('\n')
      );
    });
  });

  describe('/scheduled', () => {
    it('series first, then one-off tasks by time; expired drafts and undated tasks left out', async () => {
      const draft = futureSeriesDraft(SCHEDULED_ID);
      mocks.scheduled.readAll.mockResolvedValue([LATE, EXPIRED_DRAFT, UNDATED, EARLY, draft]);
      const shown = [draft, EARLY, LATE];

      await commands.handle(text('/scheduled'), RECEIVED_AT);

      const [html, keyboard] = mocks.chat.sayHtml.mock.calls[0];
      expect(html).toBe(scheduledHtml(i18n, shown, mocks.zone.get()));
      expect(keyboard).toEqual(scheduledKeyboard(i18n, shown));
      expect(keyboard?.inline_keyboard.flat().map((button) => button.callback_data)).toEqual([
        callbackData('sch', SCHEDULED_ID),
        callbackData('sch', EARLY.id),
        callbackData('sch', LATE.id),
      ]);
    });

    it('the list could not be read: an empty list', async () => {
      mocks.bestEffort.run.mockResolvedValue(undefined);

      await commands.handle(text('/scheduled'), RECEIVED_AT);

      expect(mocks.chat.sayHtml).toHaveBeenCalledWith(i18n.t('keyboards.scheduledNone'), {
        inline_keyboard: [],
      });
    });

    it('a cancel button deletes the task and edits the list in place', async () => {
      mocks.scheduled.readAll.mockResolvedValue([LATE]);

      await commands.handle(press(callbackData('sch', EARLY.id)), RECEIVED_AT);

      // The task of a plan limit's continuation: the continuation cancelled too (the shared record), before the task goes
      expect(mocks.limitCancel.cancelFromScheduled).toHaveBeenCalledWith(EARLY.id);
      expect(mocks.limitCancel.cancelFromScheduled.mock.invocationCallOrder[0]).toBeLessThan(
        mocks.store.delete.mock.invocationCallOrder[0]
      );
      expect(mocks.store.delete).toHaveBeenCalledWith(`${SCHEDULED_PREFIX}${EARLY.id}.json`);
      expect(mocks.pinned.scheduleUpdate).toHaveBeenCalled();
      expect(mocks.chat.editHtml).toHaveBeenCalledWith(
        MESSAGE_ID,
        scheduledHtml(i18n, [LATE], mocks.zone.get()),
        scheduledKeyboard(i18n, [LATE])
      );
      expect(mocks.chat.sayHtml).not.toHaveBeenCalled();
    });

    it('a cancel button with an unsafe id deletes nothing, the list is shown again', async () => {
      mocks.scheduled.readAll.mockResolvedValue([]);

      await commands.handle(press(callbackData('sch', '../meta')), RECEIVED_AT);

      expect(mocks.store.delete).not.toHaveBeenCalled();
      expect(mocks.limitCancel.cancelFromScheduled).not.toHaveBeenCalled();
      expect(mocks.chat.editHtml).toHaveBeenCalledWith(
        MESSAGE_ID,
        i18n.t('keyboards.scheduledNone'),
        { inline_keyboard: [] }
      );
    });
  });
});
