import { inject, injectable } from '../../../di/decorators';
import { BestEffort } from '../../../core/BestEffort';
import { LoggerFactory } from '../../../core/LoggerFactory';
import type { Logger } from '../../../core/Logger';
import { BUTTON_TEXT_MAX } from '../../../constants/chat';
import { WORKER } from '../../../constants/worker';
import { Translator } from '../../../i18n/Translator';
import { Chat } from '../../../services/chat/Chat';
import { FinalAnswers } from '../../../services/chat/FinalAnswers';
import { escapeHtml } from '../../../utils/telegram/TelegramFormat';
import { packageFile } from '../../../utils/PackageFile';
import { isSubagentStart, withoutRepeated } from '../../../utils/claude/Subagents';
import type { InlineKeyboard } from '../../../types/telegram';
import { IsolationRunner } from '../isolation/IsolationRunner';
import { WorkerActivity } from '../WorkerActivity';
import { WorkerPaths } from '../session/WorkerPaths';
import type { SdkTask } from './BackgroundTasks';
import { WorkerState, type AgentState } from '../session/WorkerState';
import { elapsedText } from '../turns/WorkerText';
import { AgentMessages, type HistoryMessage } from './AgentMessages';
import { newAgentView, type AgentView } from './AgentView';

/** The bundled subagent-history CLI (dist/cli), run as Claude's user. */
const HISTORY_CLI = 'cli/subagent-history.js';

/**
 * `/agents` (like Claude Code's agent view): the main agent and the running subagents as buttons; picking a subagent
 * shows its messages in the chat and holds the main agent's answers until the owner switches back. Questions and
 * permission prompts always come through. Only SDK APIs: the subagent's last messages from its transcript, then its
 * texts, tool calls and their results as they stream in (`forwardSubagentText`, `agent_id`). What a view shows and how
 * is AgentMessages' part; when it goes out, and the switches, are here.
 */
@injectable()
export class AgentsView {
  private readonly logger: Logger;
  /** The list `/agents` showed last (button index - 1). */
  private listed: string[] = [];
  /** What the owner saw of a subagent that finished while it was in the chat. */
  private finishedInView: { texts: string[]; at: number } | null = null;
  /** The view's chat output so far (settled()). */
  private output: Promise<void> = Promise.resolve();

  constructor(
    @inject(WorkerState) private readonly state: WorkerState,
    @inject(Chat) private readonly chat: Chat,
    @inject(FinalAnswers) private readonly answers: FinalAnswers,
    @inject(AgentMessages) private readonly messages: AgentMessages,
    @inject(IsolationRunner) private readonly isolation: IsolationRunner,
    @inject(WorkerPaths) private readonly paths: WorkerPaths,
    @inject(WorkerActivity) private readonly activity: WorkerActivity,
    @inject(BestEffort) private readonly bestEffort: BestEffort,
    @inject(Translator) private readonly i18n: Translator,
    @inject(LoggerFactory) loggerFactory: LoggerFactory
  ) {
    this.logger = loggerFactory.create('AgentsView');
  }

  /** A `system` message about tasks: keep track of the session's subagents. */
  public onTaskEvent(message: Record<string, unknown>): void {
    // The progress record lists the running subagents (the fast lane's /agents)
    this.activity.scheduleProgress();
    const taskId = String(message.task_id ?? '');
    const runId = typeof message.run_id === 'string' ? message.run_id : null;
    if (isSubagentStart(message)) {
      // A finished subagent resumed by SendMessage starts again under the same id: keep its first start
      const known = this.state.agents.get(taskId);
      // Only a first start in the foreground ends with its Agent tool result. A resumed run is always in the
      // background and its tool_use_id is SendMessage's, whose result comes at once: taking it ended the subagent
      // just resumed, and /agents did not list it (the owner, 2026-12-05)
      const foreground = !known && message.is_backgrounded !== true;
      this.state.agents.set(taskId, {
        description:
          (message.description as string) ||
          known?.description ||
          this.i18n.t('worker.noDescription'),
        type: (message.subagent_type as string) ?? known?.type ?? 'agent',
        toolUseId: foreground ? ((message.tool_use_id as string) ?? null) : null,
        since: known?.since ?? Date.now(),
        ended: false,
        runId,
        live: known?.live ?? false,
      });
    } else if (message.subtype === 'task_notification' && this.state.agents.has(taskId)) {
      const agent = this.state.agents.get(taskId) as AgentState;
      // A late notification of an earlier run (run ids sort in the order the runs opened): the resumed run goes on
      if (runId && agent.runId && runId < agent.runId) return;
      const usage = message.usage as { tool_uses?: number } | undefined;
      Object.assign(agent, {
        ended: message.status,
        summary: (message.summary as string) ?? '',
        toolUses: usage?.tool_uses ?? null,
        endedAt: Date.now(),
      });
      // Let its last streamed lines be sent, then go back to the main agent
      if (this.state.viewing?.taskId === taskId) this.endViewSoon(String(message.status), taskId);
    }
  }

  /**
   * The SDK's live background tasks (`background_tasks_changed`, a level signal that replaces the set): a subagent in
   * it runs, whatever task events came or did not come (a resumed one, a missed bookend); a subagent that leaves it
   * has ended.
   */
  public onLiveTasks(tasks: SdkTask[]): void {
    const live = new Map(
      tasks
        .filter((task) => task.task_type === 'local_agent' && !task.ambient)
        .map((task) => [task.task_id, task])
    );
    for (const [taskId, task] of live) {
      const agent = this.state.agents.get(taskId);
      if (!agent) {
        this.state.agents.set(taskId, {
          description: task.description || this.i18n.t('worker.noDescription'),
          type: task.subagent_type ?? 'agent',
          toolUseId: null,
          since: Date.now(),
          ended: false,
          runId: task.run_id ?? null,
          live: true,
        });
        continue;
      }
      agent.live = true;
      // Ended, yet listed under another run (or with no run ids to tell): resumed
      if (agent.ended && (!task.run_id || !agent.runId || task.run_id > agent.runId)) {
        Object.assign(agent, { ended: false, runId: task.run_id ?? agent.runId ?? null });
      }
    }
    for (const [taskId, agent] of this.state.agents) {
      if (!agent.live || live.has(taskId)) continue;
      agent.live = false;
      if (agent.ended) continue;
      Object.assign(agent, { ended: 'completed', endedAt: Date.now() });
      if (this.state.viewing?.taskId === taskId) this.endViewSoon('completed', taskId);
    }
    this.activity.scheduleProgress();
  }

  /** The result of the Agent tool call: a foreground subagent has ended (it may get no task notification). */
  public onAgentToolResult(toolUseId: string): void {
    for (const [taskId, agent] of this.state.agents) {
      if (agent.toolUseId !== toolUseId || agent.ended) continue;
      Object.assign(agent, { ended: 'completed', endedAt: Date.now() });
      if (this.state.viewing?.taskId === taskId) this.endViewSoon('completed', taskId);
    }
  }

  private endViewSoon(status: string, taskId: string): void {
    setTimeout(() => {
      void this.bestEffort.run(
        { reason: 'end of a subagent view', service: 'Telegram', operation: 'sendMessage' },
        () => this.endView(status, taskId)
      );
    }, WORKER.AGENT_VIEW_END_DELAY_MS);
  }

  public keyboard(): InlineKeyboard {
    const { state } = this;
    this.listed = state.runningAgents().map(([taskId]) => taskId);
    const mark = (on: boolean): string => (on ? '✓ ' : '');
    return {
      inline_keyboard: [
        [
          {
            text: `${mark(!state.viewing)}${this.i18n.t('worker.mainAgentButton')}`,
            callback_data: 'agents:0',
          },
        ],
        ...this.listed.map((taskId, i) => {
          const agent = state.agents.get(taskId);
          const label = `${mark(state.viewing?.taskId === taskId)}🤖 ${agent?.description} · ${elapsedText(agent?.since ?? Date.now())}`;
          return [
            {
              text:
                label.length > BUTTON_TEXT_MAX ? `${label.slice(0, BUTTON_TEXT_MAX - 1)}…` : label,
              callback_data: `agents:${i + 1}`,
            },
          ];
        }),
      ],
    };
  }

  public html(): string {
    const shown = this.state.viewing ? this.state.agents.get(this.state.viewing.taskId) : null;
    return [
      this.i18n.t('worker.agentsHeader', {
        shown: shown ? `🤖 ${escapeHtml(shown.description)}` : this.i18n.t('worker.agentsMain'),
      }),
      this.listed.length ? '' : this.i18n.t('worker.noSubagents'),
      shown ? this.i18n.t('worker.agentsHolding') : '',
    ]
      .filter(Boolean)
      .join('\n');
  }

  /**
   * The view's chat output, in order and off the worker's message loop (best effort: a failure or Telegram's flood
   * control never holds the next message, and the chain never rejects). Resolves when everything queued so far went.
   */
  public settled(): Promise<void> {
    return this.output;
  }

  /** Queue `action` (chat output of the view) after what is queued already. */
  private enqueue(reason: string, action: () => Promise<unknown>): Promise<void> {
    this.output = this.output.then(async () => {
      await this.bestEffort.run({ reason, service: 'Telegram', operation: 'sendMessage' }, action);
    });
    return this.output;
  }

  /** `/agents`: the list goes out in the background, so the message loop never waits for Telegram for it. */
  public async report(): Promise<void> {
    const keyboard = this.keyboard();
    const html = this.html();
    void this.enqueue('agents list', () => this.chat.sayHtml(html, keyboard));
  }

  /** A button of `/agents`: show the main agent (0) or a subagent; the list is redrawn. */
  public async onButton(messageId: number, index: number): Promise<void> {
    if (index === 0) {
      if (this.state.viewing) await this.switchView(null);
    } else {
      const taskId = this.listed[index - 1];
      if (!taskId || this.state.agents.get(taskId)?.ended) {
        void this.enqueue('subagent ended', () =>
          this.chat.say(this.i18n.t('worker.subagentEnded'))
        );
      } else if (this.state.viewing?.taskId !== taskId) await this.switchView(taskId);
    }
    // A redraw of the list: skipped while Telegram asks to wait (the next /agents shows it)
    await this.chat.editHtml(messageId, this.html(), this.keyboard(), { redraw: true });
  }

  /** The view is in the chat and stays there: a redraw on its way is still wanted. */
  private isShown(view: AgentView): boolean {
    return this.state.viewing === view && !view.ended;
  }

  /**
   * Send what is new of the view after the coalescing interval (at once when it has passed). One send at a time: what
   * comes while one waits or runs, and what it left (one send makes a bounded number of calls, a redraw is skipped under
   * flood control), goes with the next one.
   */
  private scheduleFlush(view: AgentView): void {
    if (view.flushing || !this.isShown(view)) return;
    view.flushing = true;
    const wait = Math.max(0, view.lastFlushAt + WORKER.AGENT_MIRROR_INTERVAL_MS - Date.now());
    view.flushTimer = setTimeout(() => {
      view.flushTimer = null;
      view.sending = this.enqueue('subagent view', () => this.flush(view));
    }, wait);
  }

  private async flush(view: AgentView): Promise<void> {
    view.lastFlushAt = Date.now();
    try {
      await this.messages.flush(view, () => this.isShown(view));
    } finally {
      view.flushing = false;
    }
    if (this.messages.hasMore(view)) this.scheduleFlush(view);
  }

  /** The end of the view (once): what is pending goes now, after what is on its way; then nothing of it any more. */
  private finish(view: AgentView): Promise<void> {
    if (!view.ended) {
      view.ended = true;
      if (view.flushTimer) clearTimeout(view.flushTimer);
      view.sending = this.enqueue('last of a subagent view', () => this.messages.close(view));
    }
    return view.sending;
  }

  /** The worker stops, and the subagents with it: no step in the chat stays without its end. */
  public async onStop(): Promise<void> {
    if (this.state.viewing) await this.finish(this.state.viewing);
  }

  /** A streamed subagent message: shown when that subagent is in the chat, in order, coalesced. */
  public onSubagentMessage(message: Record<string, unknown>): void {
    const view = this.state.viewing;
    if (!view || message.agent_id !== view.taskId) return;
    this.messages.onMessage(view, message);
    if (this.messages.hasMore(view)) this.scheduleFlush(view);
  }

  /** A subagent's messages so far, read with Claude's rights (Claude Code writes its transcript with mode 0600). */
  private async history(taskId: string): Promise<HistoryMessage[]> {
    const out = await this.bestEffort.run(
      { reason: 'subagent history', service: 'Claude', operation: 'subagentHistory' },
      () =>
        this.isolation.claudeSh(
          'node',
          [packageFile(HISTORY_CLI), this.state.meta?.sessionId ?? '', taskId, this.paths.repoDir],
          { cwd: this.paths.home }
        )
    );
    if (out === undefined) return [];
    const history = JSON.parse(out || '[]') as HistoryMessage[];
    this.logger.info(`agent history ${taskId}: ${history.length} message(s)`);
    return history;
  }

  /**
   * Show a subagent (taskId) or the main agent (null) in the chat. The switch itself is at once; what it sends (the
   * switch line, the subagent's replay, the main agent's held answers) goes in the background, so the worker's message
   * loop never waits for it (a later /agents or switch stays answered, also under Telegram's flood control).
   */
  public async switchView(taskId: string | null): Promise<void> {
    const previous = this.state.viewing;
    if (previous) void this.finish(previous);
    if (!taskId) {
      this.state.viewing = null;
      const held = this.state.heldAnswers
        .splice(0)
        .map((answer) => this.notAgainAfterView(answer))
        .filter(Boolean);
      void this.enqueue('back to the main agent', async () => {
        await this.chat.say(
          held.length
            ? this.i18n.t('worker.mainAgentHeld', { count: held.length })
            : this.i18n.t('worker.mainAgent')
        );
        // The held answers are the owner's answers: kept for Telegram if it is unavailable
        for (const answer of held) await this.answers.deliver(answer, () => this.chat.say(answer));
      });
      return;
    }
    const agent = this.state.agents.get(taskId);
    const view = newAgentView(taskId);
    this.state.viewing = view;
    view.sending = this.enqueue('subagent view', async () => {
      await this.chat.say(
        this.i18n.t('worker.viewingAgent', {
          name: agent?.description ?? taskId,
          type: agent?.type ?? 'agent',
        })
      );
      // Also while the view ends (its subagent finished): the replay goes to its end first
      const viewed = (): boolean => this.state.viewing === view;
      const history = viewed() ? await this.history(taskId) : [];
      await this.messages.replay(view, history, viewed);
      if (this.messages.hasMore(view)) this.scheduleFlush(view);
    });
  }

  /** An answer of the main agent without what repeats the subagent's messages the owner has just seen. */
  public notAgainAfterView(text: string): string {
    const seen = this.finishedInView;
    if (!text || !seen || Date.now() - seen.at > WORKER.FINISHED_IN_VIEW_MS) return text;
    return withoutRepeated(text, seen.texts.join('\n\n'));
  }

  private async endView(status: string, taskId: string): Promise<void> {
    const view = this.state.viewing;
    if (!view || view.taskId !== taskId) return;
    // Its last streamed lines first (the chain never rejects: each part is best effort)
    await this.finish(view);
    // The owner switched meanwhile: that view goes on
    if (this.state.viewing !== view) return;
    const agent = this.state.agents.get(taskId);
    const icon =
      ({ completed: '✅', failed: '🔴', stopped: '⏹' } as Record<string, string>)[status] ?? '⚪';
    const verbs: Record<string, string> = {
      completed: this.i18n.t('worker.agentCompleted'),
      failed: this.i18n.t('worker.agentFailed'),
      stopped: this.i18n.t('worker.agentStopped'),
    };
    const verb = verbs[status] ?? status;
    const details = [
      agent?.since
        ? this.i18n.t('worker.agentTook', { elapsed: elapsedText(agent.since, agent.endedAt) })
        : '',
      agent?.toolUses != null ? this.i18n.t('worker.agentToolUses', { count: agent.toolUses }) : '',
    ].filter(Boolean);
    // Its messages are already in the chat: the main agent's next answer does not repeat them
    this.finishedInView = { texts: [...view.texts], at: Date.now() };
    const line = `${icon} 🤖 ${agent?.description ?? this.i18n.t('worker.subagent')} ${verb}${details.length ? ` · ${details.join(', ')}` : ''}`;
    void this.enqueue('end of a subagent view', () => this.chat.say(line));
    await this.switchView(null);
    await this.output;
  }

  /** A message from the owner while a subagent is shown: for that subagent (relayed by the main agent). */
  public forShownAgent(text: string): string {
    const view = this.state.viewing;
    if (!view) return text;
    const agent = this.state.agents.get(view.taskId);
    return `[The owner is viewing your subagent "${agent?.description}" (agent id ${view.taskId}) in the chat and wrote this to it. Relay it to that subagent with SendMessage (to: "${view.taskId}") unless it is clearly meant for you, then keep waiting for it as before.]\n\n${text}`;
  }
}
