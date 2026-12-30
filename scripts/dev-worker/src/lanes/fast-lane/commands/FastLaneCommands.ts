import { inject, injectable } from '../../../di/decorators';
import type { LaneCode } from '../../../constants/chat';
import { STATE_KEYS } from '../../../constants/state';
import { FastLaneSession } from '../session/FastLaneSession';
import { LimitGate } from '../session/LimitGate';
import { LIMIT_CONTINUATION } from '../../../constants/limits';
import { PROJECTS } from '../../../constants/projects';
import { TURN_STEPS } from '../../../constants/turnSteps';
import { FastLanePlans } from './FastLanePlans';
import { FastLaneScheduledCommands } from './FastLaneScheduledCommands';
import { FastLaneTimeZone } from './FastLaneTimeZone';
import { FastLaneWorkerCommands } from './FastLaneWorkerCommands';
import { FastLaneWorkerLink } from './FastLaneWorkerLink';
import { Chat } from '../../../services/chat/Chat';
import { PinnedStatus } from '../../../services/chat/PinnedStatus';
import type { ContextWindow, SettingsFile } from '../../../types/settings';
import { workerLiveness } from '../../../utils/state/ProgressRecord';
import {
  contextWindow,
  resolveSettings,
  SETTINGS_KEY,
  settingsUpdate,
} from '../../../utils/Settings';
import type { StatusRecord } from '../../../utils/state/StatusView';
import type { ParsedCallback } from '../../../utils/telegram/TelegramFormat';
import { Translator } from '../../../i18n/Translator';
import { CompactCommand } from '../../../commands/CompactCommand';
import { LANGUAGE_CALLBACK, LanguageCommand } from '../../../commands/LanguageCommand';
import { ProjectsCommand } from '../../../commands/ProjectsCommand';
import { SettingsCommands } from '../../../commands/SettingsCommands';
import { StepDetailsCommand } from '../../../commands/StepDetailsCommand';
import { VoiceCommand } from '../../../commands/VoiceCommand';
import { LIMIT_SIMULATION } from '../../../constants/limits';
import { SimulatedLimitState } from '../../../services/limits/SimulatedLimitState';
import { parseSimulatedLimit } from '../../../utils/claude/SimulatedLimits';

const COMMAND_LIST =
  '/model, /effort, /autocompact, /mode, /voice, /language, /timezone, /scheduled, /plans, /projects, /status, /context, /background, /agents, /stop, /compact, /up, /down';

/** { name, argument } of a command message ("/model opus" → model, "opus"), or null when it is not one. */
export function parseCommand(text: unknown): { name: string; argument: string } | null {
  const value = String(text ?? '').trim();
  const match = /^\/([a-z_]+)(@\w+)?(?:\s+([\s\S]*))?$/i.exec(value);
  if (!match) return value.startsWith('/') ? { name: '', argument: '' } : null;
  return { name: match[1].toLowerCase(), argument: (match[3] ?? '').trim() };
}

/**
 * The chat commands in the fast lane: a message starting with "/" never reaches Claude Code there (its built-in
 * commands would answer). dev-bot keeps /up, /down, /start; everything else is answered here, without waking the
 * working worker. This class routes a command or a button to the class that answers it:
 *
 * - per lane, with a lane switch (SettingsCommands, the same the worker uses): /model, /effort, /autocompact, /mode;
 * - shared settings (state/settings.json `shared`): /voice (VoiceCommand), /language (LanguageCommand; both shared
 *   with the worker), /timezone (FastLaneTimeZone); a running worker gets the change as a control message
 *   (FastLaneWorkerLink);
 * - from S3: /scheduled with its cancel and series buttons (FastLaneScheduledCommands), /plans (FastLanePlans),
 *   /projects (ProjectsCommand, shared with the worker),
 *   /status (the pinned status of both lanes), /background, /context, /agents (FastLaneWorkerCommands);
 * - /stop (interrupts the worker's running turn); /compact (CompactCommand: the fast lane's own session, or the
 *   worker's, which is started only after the owner's button);
 * - /simlimit, only in the template's own stack (LIMIT_SIMULATION; elsewhere an unknown command): applied here at once,
 *   then handed to the worker as it came.
 */
@injectable()
export class FastLaneCommands {
  constructor(
    @inject(Chat) private readonly chat: Chat,
    @inject(FastLaneWorkerLink) private readonly link: FastLaneWorkerLink,
    @inject(FastLaneScheduledCommands) private readonly scheduled: FastLaneScheduledCommands,
    @inject(FastLaneTimeZone) private readonly timeZone: FastLaneTimeZone,
    @inject(FastLanePlans) private readonly plans: FastLanePlans,
    @inject(ProjectsCommand) private readonly projects: ProjectsCommand,
    @inject(FastLaneWorkerCommands) private readonly worker: FastLaneWorkerCommands,
    @inject(VoiceCommand) private readonly voice: VoiceCommand,
    @inject(SettingsCommands) private readonly settingsCommands: SettingsCommands,
    @inject(CompactCommand) private readonly compact: CompactCommand,
    @inject(LanguageCommand) private readonly language: LanguageCommand,
    @inject(FastLaneSession) private readonly session: FastLaneSession,
    @inject(LimitGate) private readonly limitGate: LimitGate,
    @inject(StepDetailsCommand) private readonly stepDetails: StepDetailsCommand,
    @inject(PinnedStatus) private readonly pinned: PinnedStatus,
    @inject(Translator) private readonly i18n: Translator,
    @inject(SimulatedLimitState) private readonly simulatedLimit: SimulatedLimitState
  ) {
    // A shared setting: settings.json, and a running worker gets it as a control message
    this.language.persist = (language) => this.link.setShared({ language });
    // The pinned status in the new language at once (a button press's hold lets it run when the press is done)
    this.language.onChanged = () => void this.pinned.update();
    this.settingsCommands.host = {
      lane: 'f',
      readMeta: () => this.link.meta(),
      applyLive: async (_lane, patch) => {
        const current = (await this.link.read<SettingsFile>(SETTINGS_KEY)) ?? {};
        return this.session.applyFastLane(
          resolveSettings(settingsUpdate('f', patch)(current), null).fastLane
        );
      },
      notifyOther: async (_lane, patch) => {
        // The auto-compact window is no control message (dev-bot's control keys are a gate list): the worker reads it
        // from settings.json before its next turn, and Claude Code takes it at the worker's next start
        if ('autoCompactWindow' in patch) return this.i18n.t('commands.workerFromNextStart');
        if (await this.link.workerRunning()) {
          await this.link.sendControl(patch);
          return this.i18n.t('commands.passedToWorker');
        }
        return this.i18n.t('commands.workerAtNextStart');
      },
      claudeProcess: () => this.session.claudeProcess(),
      windowInForce: (lane) => this.windowInForce(lane),
    };
    // "Continue work" on a side project is the worker's (dev-bot starts a sleeping one)
    this.projects.continueWork = (text, reason) => this.link.toWorker({ text }, reason);
    this.compact.compactLane = (lane, instructions) =>
      lane === 'f'
        ? this.session.compactOwn(instructions)
        : this.worker.compactWorker(instructions);
  }

  private async windowInForce(lane: LaneCode): Promise<ContextWindow | null> {
    if (lane === 'f') {
      const own = await this.session.ownContext();
      if (own) return contextWindow(own);
    }
    // The other lane (or no live session here): its last figures in the pinned status record
    const status = await this.link.read<StatusRecord>(STATE_KEYS.STATUS);
    const figures = status?.[lane === 'f' ? 'fastLane' : 'worker'];
    if (lane === 'w' && !['running', 'busy'].includes(workerLiveness(await this.link.progress())))
      return null;
    return typeof figures?.ctxWindow === 'number'
      ? {
          window: figures.ctxWindow,
          source: figures.ctxWindowSource ?? null,
          threshold: figures.ctxThreshold ?? null,
        }
      : null;
  }

  /** Handle a command message; true when it was one (it never goes to Claude Code). */
  public async handleCommand(text: string): Promise<boolean> {
    const command = parseCommand(text);
    if (!command) return false;
    const { name, argument } = command;
    if (await this.settingsCommands.handleCommand(name, argument)) return true;
    const handlers: Record<string, () => Promise<unknown>> = {
      voice: () => this.voice.voiceCommand(argument),
      language: () => this.language.command(argument),
      timezone: () => this.timeZone.command(argument),
      scheduled: () => this.scheduled.reportScheduled(),
      plans: () => this.plans.report(),
      projects: () => this.projects.report(),
      // The pinned status of both lanes, sent again at the bottom and pinned (as the worker's /status)
      status: () => this.pinned.update({ fresh: true }),
      background: () => this.worker.reportBackground(),
      context: () => this.worker.reportContext(),
      agents: () => this.worker.reportAgents(),
      stop: () => this.worker.stopCommand(),
      compact: () => this.compact.handleCommand(argument),
      ...(this.simulatedLimit.enabled
        ? { [LIMIT_SIMULATION.COMMAND]: () => this.simulate(argument) }
        : {}),
    };
    if (handlers[name]) await handlers[name]();
    else await this.chat.say(this.i18n.t('commands.unknown', { commands: COMMAND_LIST }));
    return true;
  }

  /**
   * `/simlimit …` (the template's own stack): applied here at once (this lane's copy and proxy: its next message is
   * refused, or let go, without waiting for the worker's write), then to the worker as it came (dev-bot starts a
   * sleeping one): it writes both copies, answers in the chat and ends the limit both lanes remember on `off`.
   */
  private async simulate(argument: string): Promise<void> {
    const command = parseSimulatedLimit(argument);
    if (command.kind !== 'usage')
      await this.simulatedLimit.applyOwn(command.kind === 'on' ? command.limit : null);
    await this.link.toWorker(
      { text: `/${LIMIT_SIMULATION.COMMAND}${argument ? ` ${argument}` : ''}` },
      this.i18n.t('commands.reasonSimlimit')
    );
  }

  /** A button of these commands (callback data without the f| prefix, parsed); true when it was one. */
  public async handleCallback(messageId: number, parsed: ParsedCallback): Promise<boolean> {
    if (await this.settingsCommands.handleCallback(messageId, parsed)) return true;
    if (await this.compact.handleCallback(messageId, parsed)) return true;
    const { kind, id, value } = parsed;
    const buttons: Record<string, () => Promise<unknown>> = {
      voice: () => this.voice.onVoiceButton(messageId, id, value),
      [LANGUAGE_CALLBACK]: () => this.language.onButton(messageId, id),
      tz: () => this.timeZone.onButton(messageId, id, value),
      series: () => this.scheduled.seriesButton(messageId, id, value),
      sch: () => this.scheduled.cancelButton(messageId, id),
      plans: () => this.plans.send(Number(id)),
      [PROJECTS.CALLBACK]: () => this.projects.onButton(messageId, id, value),
      bgs: () => this.worker.stopBackgroundTask(messageId, id),
      compact: () => this.worker.compactButton(messageId, id, value),
      // "✖️ Don't continue" under the worker's plan limit line
      [LIMIT_CONTINUATION.CALLBACK]: () => this.limitGate.onCancelButton(messageId, id),
      // "🔍 Details" under the status of an ended worker's turn, the pages it opens and "✖️ Hide"
      [TURN_STEPS.CALLBACK]: () => this.stepDetails.onButton(messageId, id, value),
    };
    if (!Object.hasOwn(buttons, kind)) return false;
    await buttons[kind]();
    return true;
  }
}
