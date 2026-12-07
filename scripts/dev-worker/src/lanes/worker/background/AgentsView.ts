import { inject, injectable } from '../../../di/decorators';
import { BestEffort } from '../../../core/BestEffort';
import { Clock } from '../../../core/Clock';
import { LoggerFactory } from '../../../core/LoggerFactory';
import type { Logger } from '../../../core/Logger';
import { BUTTON_TEXT_MAX } from '../../../constants/chat';
import { WORKER } from '../../../constants/worker';
import { Translator } from '../../../i18n/Translator';
import { Chat } from '../../../services/chat/Chat';
import { FinalAnswers } from '../../../services/chat/FinalAnswers';
import { escapeHtml } from '../../../utils/telegram/TelegramFormat';
import { packageFile } from '../../../utils/PackageFile';
import { isSubagentStart, packBlocks, withoutRepeated } from '../../../utils/claude/Subagents';
import type { InlineKeyboard } from '../../../types/telegram';
import { IsolationRunner } from '../isolation/IsolationRunner';
import { WorkerActivity } from '../WorkerActivity';
import { WorkerPaths } from '../session/WorkerPaths';
import type { SdkTask } from './BackgroundTasks';
import { WorkerState, type AgentState, type AgentView } from '../session/WorkerState';
import { briefOf, contentParts, elapsedText } from '../turns/WorkerText';

/** A subagent's message so far (its transcript, read by the subagent-history CLI). */
interface HistoryMessage {
  type: string;
  content: unknown;
}

/** The bundled subagent-history CLI (dist/cli), run as Claude's user. */
const HISTORY_CLI = 'cli/subagent-history.js';

/**
 * `/agents` (like Claude Code's agent view): the main agent and the running subagents as buttons; picking a subagent
 * shows its messages in the chat and holds the main agent's answers until the owner switches back. Questions and
 * permission prompts always come through. Only SDK APIs: the subagent's last messages from its transcript, then its
 * text and tool calls as they stream in (`forwardSubagentText`, `agent_id`).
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
    @inject(IsolationRunner) private readonly isolation: IsolationRunner,
    @inject(WorkerPaths) private readonly paths: WorkerPaths,
    @inject(WorkerActivity) private readonly activity: WorkerActivity,
    @inject(BestEffort) private readonly bestEffort: BestEffort,
    @inject(Clock) private readonly clock: Clock,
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

  /** The name a subagent's messages carry in the chat. */
  private nameOf(view: AgentView): string {
    return this.state.agents.get(view.taskId)?.description ?? this.i18n.t('worker.subagent');
  }

  /** One message of a subagent as a block of the chat: its texts, then its tool calls. */
  private entryBlock(name: string, { texts, steps }: { texts: string[]; steps: string[] }): string {
    return [
      ...texts.map((text) => `🤖 ${name}:\n${text}`),
      ...(steps.length ? [`🔧 ${steps.join('\n🔧 ')}`] : []),
    ].join('\n\n');
  }

  /**
   * A shown subagent's new texts and steps (coalesced since the last send): the texts in one message (the newest that
   * fit, the earlier ones counted), the steps in one message edited in place.
   */
  private async flush(view: AgentView): Promise<void> {
    view.lastFlushAt = Date.now();
    const pending = view.pending;
    view.pending = { texts: [], steps: [] };
    if (!pending || this.state.viewing !== view) return;
    const name = this.nameOf(view);
    if (pending.texts.length) {
      view.stepsMessage = null;
      view.steps = [];
      view.texts.push(...pending.texts);
      await this.chat.say(this.newestText(name, pending.texts));
    }
    if (!pending.steps.length || this.state.viewing !== view) return;
    view.steps.push(...pending.steps);
    const shown = WORKER.AGENT_STEPS_SHOWN;
    const body = `🔧 ${name}\n${view.steps.slice(-shown).join('\n')}${view.steps.length > shown ? this.i18n.t('worker.agentSteps', { count: view.steps.length }) : ''}`;
    // A redraw: skipped while Telegram asks to wait (the next step shows the newest)
    if (view.stepsMessage)
      await this.chat.edit(view.stepsMessage.message_id, body, { redraw: true });
    else view.stepsMessage = await this.chat.call('sendMessage', { text: body });
  }

  /** One message of `texts`: as many of the newest as fit (one too long clipped), the earlier ones counted. */
  private newestText(name: string, texts: string[]): string {
    const max = WORKER.AGENT_TEXT_MAX;
    let kept = texts.length;
    let body = '';
    while (kept > 0) {
      const next = texts.slice(kept - 1).join('\n\n');
      if (body && next.length > max) break;
      body = next.length > max ? `${next.slice(0, max - 1)}…` : next;
      kept--;
    }
    const earlier = kept ? `${this.i18n.plural('worker.agentEarlier', kept)}\n` : '';
    return `${earlier}🤖 ${name}:\n${body}`;
  }

  /** Send the view's pending messages after the coalescing interval (at once when it has passed). */
  private scheduleFlush(view: AgentView): void {
    if (view.flushTimer) return;
    const wait = Math.max(
      0,
      (view.lastFlushAt ?? 0) + WORKER.AGENT_MIRROR_INTERVAL_MS - Date.now()
    );
    view.flushTimer = setTimeout(() => {
      view.flushTimer = null;
      view.sending = this.enqueue('subagent view', () => this.flush(view));
    }, wait);
  }

  /** What is pending of the view goes now (its end, a switch away). */
  private flushNow(view: AgentView): void {
    if (!view.flushTimer) return;
    clearTimeout(view.flushTimer);
    view.flushTimer = null;
    view.sending = this.enqueue('subagent view', () => this.flush(view));
  }

  /** A streamed subagent message: shown when that subagent is in the chat, in order, coalesced. */
  public onSubagentMessage(message: Record<string, unknown>): void {
    const view = this.state.viewing;
    if (!view || message.agent_id !== view.taskId) return;
    const parts = contentParts((message.message as { content?: unknown } | undefined)?.content);
    if (!parts.texts.length && !parts.steps.length) return;
    view.pending ??= { texts: [], steps: [] };
    view.pending.texts.push(...parts.texts);
    view.pending.steps.push(...parts.steps);
    this.scheduleFlush(view);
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
    if (previous) this.flushNow(previous);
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
    const view: AgentView = {
      taskId,
      steps: [],
      stepsMessage: null,
      texts: [],
      sending: Promise.resolve(),
    };
    this.state.viewing = view;
    view.sending = this.enqueue('subagent view', async () => {
      await this.chat.say(
        this.i18n.t('worker.viewingAgent', {
          name: agent?.description ?? taskId,
          type: agent?.type ?? 'agent',
        })
      );
      if (this.state.viewing === view) await this.replay(view, await this.history(taskId));
    });
  }

  /**
   * A subagent in the chat from its history: the brief Claude gave it in full, then at most its last
   * AGENT_REPLAY_ENTRIES messages ("… K earlier messages" before them), packed into as few chat messages as fit; at most
   * AGENT_REPLAY_MESSAGES_MAX messages in all (a brief needing more goes as a file, fewer of its messages when they
   * still do not fit), AGENT_REPLAY_SPACING_MS apart.
   */
  private async replay(view: AgentView, history: HistoryMessage[]): Promise<void> {
    const brief = briefOf(history.find((m) => m.type === 'user')?.content);
    const entries = history
      .filter((message) => message.type === 'assistant')
      .map((message) => contentParts(message.content))
      .filter((parts) => parts.texts.length || parts.steps.length);
    const name = this.nameOf(view);
    const max = WORKER.AGENT_REPLAY_MESSAGES_MAX;
    const briefText = brief ? `${this.i18n.t('worker.agentBrief')}${brief}` : '';
    let briefMessages = briefText ? packBlocks([briefText], WORKER.AGENT_TEXT_MAX) : [];
    let shown = entries.slice(-WORKER.AGENT_REPLAY_ENTRIES);
    const pack = (): string[] =>
      packBlocks(
        [
          ...(entries.length > shown.length
            ? [this.i18n.plural('worker.agentEarlier', entries.length - shown.length)]
            : []),
          ...shown.map((parts) => this.entryBlock(name, parts)),
        ],
        WORKER.AGENT_TEXT_MAX
      );
    let entryMessages = pack();
    // Too many: the brief as a file (one send), then fewer of its messages (the oldest first)
    const asFile = briefMessages.length > 1 && briefMessages.length + entryMessages.length > max;
    if (asFile) briefMessages = [];
    const room = max - (briefText ? 1 : 0) - (briefMessages.length ? briefMessages.length - 1 : 0);
    while (entryMessages.length > room && shown.length > 1) {
      shown = shown.slice(1);
      entryMessages = pack();
    }
    entryMessages = entryMessages.slice(0, Math.max(0, room));
    view.texts.push(...shown.flatMap((parts) => parts.texts));
    const sends: (() => Promise<unknown>)[] = [
      ...(asFile
        ? [
            () =>
              this.chat.sendTextDocument(
                WORKER.AGENT_BRIEF_FILE,
                brief,
                this.i18n.t('worker.agentBrief').trim()
              ),
          ]
        : briefMessages.map((text) => () => this.chat.say(text))),
      ...entryMessages.map((text) => () => this.chat.say(text)),
    ];
    for (const [i, send] of sends.entries()) {
      if (i) await this.clock.sleep(WORKER.AGENT_REPLAY_SPACING_MS);
      if (this.state.viewing !== view) return;
      await send();
    }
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
    this.flushNow(view);
    await this.output;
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
