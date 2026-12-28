import { WORKER } from '../../../constants/worker';
import { BestEffort } from '../../../core/BestEffort';
import { Clock } from '../../../core/Clock';
import type { Logger } from '../../../core/Logger';
import { LoggerFactory } from '../../../core/LoggerFactory';
import { inject, injectable } from '../../../di/decorators';
import { Translator } from '../../../i18n/Translator';
import { Chat } from '../../../services/chat/Chat';
import type { DetailsOutcome } from '../../../services/chat/StepDetailsMessage';
import type { RichBlock } from '../../../types/richMessage';
import type { EditOptions, TelegramMessage } from '../../../types/telegram';
import type { TurnStep } from '../../../types/turnSteps';
import { packBlocks } from '../../../utils/claude/Subagents';
import { messageGone, telegramRefused } from '../../../utils/telegram/TelegramErrors';
import {
  agentStepFits,
  agentStepsBlocks,
  agentStepsText,
} from '../../../utils/turns/AgentStepsView';
import { WorkerState } from '../session/WorkerState';
import { StepRecorder, type StepResult } from '../turns/StepRecorder';
import { briefOf, contentParts, type ContentItem } from '../turns/WorkerText';
import type { AgentItem, AgentStepsMessage, AgentView } from './AgentView';

/** A subagent's message so far (its transcript, read by the subagent-history CLI). */
export interface HistoryMessage {
  type: string;
  content: unknown;
  /** The API message's id (the stream names it too), and when it was written (ISO). */
  id?: string;
  at?: string;
}

/** A message of the history as a replay shows it: its texts, then its tool calls. */
interface HistoryEntry {
  texts: string[];
  calls: { item: ContentItem; n: number; at?: number }[];
}

/** Calls of a view's end sent at once; the further ones AGENT_REPLAY_SPACING_MS apart. */
const LAST_CALLS_AT_ONCE = 2;

const textKey = (messageId: string | undefined, text: string): string =>
  `${messageId ?? ''}:${text}`;
const isRunning = ({ status }: TurnStep): boolean => status === 'running';
const momentOf = (iso: string | undefined): number | undefined =>
  Date.parse(iso ?? '') || undefined;

/**
 * What a shown subagent's view (`/agents`, AgentsView) sends to the chat: its texts as ordinary messages, its steps as
 * rich messages with one collapsed block per step (docs/DEV_WORKER.md, "Step details"), in order. A step appears as it
 * starts; its result is edited into the message that shows it, also when newer messages follow. Everything a view sends
 * goes one call after another (AgentsView's chain), so a message always shows its newest state last.
 */
@injectable()
export class AgentMessages {
  private readonly logger: Logger;

  constructor(
    @inject(WorkerState) private readonly state: WorkerState,
    @inject(Chat) private readonly chat: Chat,
    @inject(StepRecorder) private readonly recorder: StepRecorder,
    @inject(BestEffort) private readonly bestEffort: BestEffort,
    @inject(Clock) private readonly clock: Clock,
    @inject(Translator) private readonly i18n: Translator,
    @inject(LoggerFactory) loggerFactory: LoggerFactory
  ) {
    this.logger = loggerFactory.create('AgentMessages');
  }

  /** A streamed message of the shown subagent: its texts and tool calls, or the results of its calls. */
  public onMessage(view: AgentView, message: Record<string, unknown>): void {
    if (view.closed) return;
    const { id, content } = (message.message ?? {}) as { id?: string; content?: unknown };
    const { texts, calls, results } = contentParts(content);
    const at = this.clock.now();
    // A `user` message's texts are what the subagent is told, not what it says
    if (message.type === 'user')
      view.incoming.push(
        ...results.map((item): AgentItem => {
          const result = this.recorder.result(item.content, Boolean(item.is_error), at);
          return { kind: 'result', key: item.tool_use_id ?? '', result };
        })
      );
    else
      view.incoming.push(
        ...texts.map((text): AgentItem => ({ kind: 'text', key: textKey(id, text), text })),
        ...calls.map((call): AgentItem => {
          // Its number is known once it is placed: after the steps of the history
          return { kind: 'step', key: call.id ?? '', step: this.started(call, 0, at) };
        })
      );
  }

  /** Something is left to send that need not wait for the next change. */
  public hasMore(view: AgentView): boolean {
    return (
      view.incoming.length > 0 ||
      (!view.stalled && view.queue.length > 0) ||
      view.messages.some(({ messageId, changed }) => messageId && changed !== undefined)
    );
  }

  /**
   * One send of what is new: at most one message with texts and one call for the steps (a new message, or an edit of the
   * one that waits longest); hasMore() says whether another send is needed. `wanted`: the view is still shown.
   */
  public async flush(view: AgentView, wanted: () => boolean): Promise<void> {
    this.takeIn(view);
    let textsSent = false;
    let stepsSent = false;
    while (wanted()) {
      const [next] = view.queue;
      if (next && 'texts' in next && !textsSent) {
        textsSent = true;
        await this.sendTexts(view, next.texts);
        continue;
      }
      const message = stepsSent ? undefined : this.nextSteps(view);
      if (!message) break;
      // A redraw: skipped while Telegram asks to wait, the next send shows the newest state
      stepsSent = await this.draw(view, message, { redraw: true, stillWanted: wanted });
    }
    this.release(view);
  }

  /**
   * The end of the view: what is still to be shown goes once, and a step without a result says so. Nothing is sent or
   * edited afterwards.
   */
  public async close(view: AgentView): Promise<void> {
    if (view.closed) return;
    this.takeIn(view);
    view.closed = true;
    if (view.cut) view.queue = [];
    for (const message of view.messages) this.closeSteps(view, message);
    const edits = view.messages.filter(({ messageId }) => messageId);
    let calls = 0;
    for (const entry of [...edits, ...view.queue]) {
      if (calls >= LAST_CALLS_AT_ONCE) await this.clock.sleep(WORKER.AGENT_REPLAY_SPACING_MS);
      if ('texts' in entry) await this.sendTexts(view, entry.texts);
      else if (!(await this.draw(view, entry))) continue;
      calls++;
    }
    view.queue = [];
    view.messages = [];
    view.current = null;
  }

  /**
   * A subagent in the chat from its history: the brief Claude gave it in full, then at most its last
   * AGENT_REPLAY_ENTRIES messages ("… K earlier messages" before them), as few chat messages as fit in their order; at
   * most AGENT_REPLAY_MESSAGES_MAX messages in all (a brief needing more goes as a file, fewer of its messages when they
   * still do not fit), AGENT_REPLAY_SPACING_MS apart. What was streamed since the view opened is left to the stream.
   */
  public async replay(
    view: AgentView,
    history: HistoryMessage[],
    wanted: () => boolean
  ): Promise<void> {
    if (!wanted()) {
      view.cut = true;
      return;
    }
    const brief = briefOf(history.find((m) => m.type === 'user')?.content);
    const entries = this.entriesOf(view, history);
    const max = WORKER.AGENT_REPLAY_MESSAGES_MAX;
    const briefText = brief ? `${this.i18n.t('worker.agentBrief')}${brief}` : '';
    let briefMessages = briefText ? packBlocks([briefText], WORKER.AGENT_TEXT_MAX) : [];
    let shown = entries.slice(-WORKER.AGENT_REPLAY_ENTRIES);
    const steps = this.stepsOf(shown, history);
    const pack = () => this.pack(view, shown, entries.length - shown.length, steps);
    let messages = pack();
    // Too many: the brief as a file (one send), then fewer of its messages (the oldest first)
    const asFile = briefMessages.length > 1 && briefMessages.length + messages.length > max;
    if (asFile) briefMessages = [];
    const room = max - (briefText ? 1 : 0) - (briefMessages.length ? briefMessages.length - 1 : 0);
    while (messages.length > room && shown.length > 1) {
      shown = shown.slice(1);
      messages = pack();
    }
    messages = messages.slice(0, Math.max(0, room));
    view.texts.push(...shown.flatMap(({ texts }) => texts));
    for (const message of messages) if (typeof message !== 'string') this.track(view, message);
    const newest = messages.at(-1);
    view.current = newest && typeof newest !== 'string' ? newest : null;
    for (const [key, step] of steps) {
      const message = view.messages.find((one) => one.steps.includes(step));
      if (key && message && isRunning(step)) view.open.set(key, { step, message });
    }
    const say = (text: string) => (): Promise<unknown> =>
      this.sent('subagent replay', () => this.chat.say(text));
    const sends: (() => Promise<unknown>)[] = [
      ...(asFile ? [() => this.sendBrief(brief)] : briefMessages.map(say)),
      ...messages.map((message) =>
        typeof message === 'string' ? say(message) : () => this.draw(view, message)
      ),
    ];
    for (const [i, send] of sends.entries()) {
      if (i) await this.clock.sleep(WORKER.AGENT_REPLAY_SPACING_MS);
      if (!wanted()) {
        view.cut = true;
        return;
      }
      await send();
    }
    this.release(view);
  }

  /** The history's messages with texts or steps, without those the stream brought since the view opened. */
  private entriesOf(view: AgentView, history: HistoryMessage[]): HistoryEntry[] {
    const streamed = new Set(
      view.incoming.filter(({ kind }) => kind !== 'result').map(({ key }) => key)
    );
    const isNew = (key: string): boolean => {
      if (streamed.has(key)) return false;
      view.known.add(key);
      return true;
    };
    return history
      .filter(({ type }) => type === 'assistant')
      .map(({ id, at, content }) => {
        const { texts, calls } = contentParts(content);
        return {
          texts: texts.filter((text) => isNew(textKey(id, text))),
          calls: calls
            .filter((item) => !item.id || isNew(item.id))
            .map((item) => ({ item, n: ++view.steps, at: momentOf(at) })),
        };
      })
      .filter(({ texts, calls }) => texts.length || calls.length);
  }

  /** The steps of `entries` with their results in the history: tool_use id → step. */
  private stepsOf(entries: HistoryEntry[], history: HistoryMessage[]): [string, TurnStep][] {
    const results = new Map(
      history
        .filter(({ type }) => type === 'user')
        .flatMap(({ at, content }) =>
          contentParts(content).results.map((item) => [item.tool_use_id, { item, at }] as const)
        )
    );
    return entries.flatMap(({ calls }) =>
      calls.map(({ item, n, at }): [string, TurnStep] => {
        const step = this.started(item, n, at);
        const found = item.id ? results.get(item.id) : undefined;
        if (found) {
          const { content, is_error: isError } = found.item;
          this.recorder.end(
            step,
            this.recorder.result(content, Boolean(isError), momentOf(found.at))
          );
        }
        return [item.id ?? '', step];
      })
    );
  }

  /** The chat messages of a replay's `entries`: texts next to each other in one, steps next to each other in one. */
  private pack(
    view: AgentView,
    entries: HistoryEntry[],
    left: number,
    steps: [string, TurnStep][]
  ): (string | AgentStepsMessage)[] {
    const name = this.nameOf(view);
    const earlier = left ? this.i18n.plural('worker.agentEarlier', left) : undefined;
    const byNumber = new Map(steps.map(([, step]) => [step.n, step]));
    const messages: (string | AgentStepsMessage)[] = [];
    let texts: string[] = [];
    const endTexts = (): void => {
      if (texts.length && earlier && !messages.length) texts.unshift(earlier);
      messages.push(...packBlocks(texts, WORKER.AGENT_TEXT_MAX));
      texts = [];
    };
    for (const entry of entries) {
      texts.push(...entry.texts.map((text) => `🤖 ${name}:\n${text}`));
      for (const { n } of entry.calls) {
        endTexts();
        const step = byNumber.get(n) as TurnStep;
        const last = messages.at(-1);
        if (last && typeof last !== 'string' && this.fits(last, step)) last.steps.push(step);
        else
          messages.push({
            ...this.newMessage(view, step),
            ...(messages.length ? {} : { earlier }),
          });
      }
    }
    endTexts();
    return messages;
  }

  /** What was streamed since the last send, placed: a text or a step in a message to come, a result at its step. */
  private takeIn(view: AgentView): void {
    const items = view.incoming.splice(0);
    if (items.length) view.stalled = false;
    for (const item of items) {
      if (item.kind === 'result') this.setResult(view, item.key, item.result);
      else if (view.cut || view.known.has(item.key)) continue;
      else if (item.kind === 'text') this.addText(view, item.text);
      else this.addStep(view, item.key, item.step);
    }
  }

  /** Texts that wait go together, so a fast subagent never gets ahead of what the chat takes. */
  private addText(view: AgentView, text: string): void {
    for (const entry of view.queue)
      if ('texts' in entry) {
        entry.texts.push(text);
        return;
      }
    view.queue.push({ texts: [text] });
    view.current = null;
  }

  private addStep(view: AgentView, key: string, step: TurnStep): void {
    step.n = ++view.steps;
    let message = view.current;
    if (message && this.fits(message, step)) message.steps.push(step);
    else {
      message = this.newMessage(view, step);
      this.track(view, message);
      view.current = message;
      this.closeOldest(view);
    }
    if (key) view.open.set(key, { step, message });
    this.touch(view, message);
  }

  private setResult(view: AgentView, key: string, result: StepResult): void {
    const found = view.open.get(key);
    if (!found) return;
    view.open.delete(key);
    this.recorder.end(found.step, result);
    this.touch(view, found.message);
  }

  /** Too many messages wait for results (a step whose result never comes): the oldest one waits no more. */
  private closeOldest(view: AgentView): void {
    const waiting = view.messages.filter(({ closed, steps }) => !closed && steps.some(isRunning));
    if (waiting.length > WORKER.AGENT_OPEN_MESSAGES_MAX) this.closeSteps(view, waiting[0]);
  }

  /** The running steps of `message` get no result any more. */
  private closeSteps(view: AgentView, message: AgentStepsMessage): void {
    message.closed = true;
    for (const [key, { message: its }] of view.open) if (its === message) view.open.delete(key);
    if (message.steps.some(isRunning)) this.touch(view, message);
  }

  private newMessage(view: AgentView, step: TurnStep): AgentStepsMessage {
    return { name: this.nameOf(view), steps: [step], closed: false, plain: view.plain };
  }

  /** A new message with steps: it waits for its place in the chat. */
  private track(view: AgentView, message: AgentStepsMessage): void {
    view.messages.push(message);
    view.queue.push(message);
    this.touch(view, message);
  }

  private touch(view: AgentView, message: AgentStepsMessage): void {
    message.changed ??= ++view.changes;
  }

  /** The message whose send or edit is due longest; a new one only when nothing goes before it. */
  private nextSteps(view: AgentView): AgentStepsMessage | undefined {
    return view.messages
      .filter((message) => message.messageId || message === view.queue[0])
      .filter(({ changed }) => changed !== undefined)
      .sort((a, b) => Number(a.changed) - Number(b.changed))[0];
  }

  /** Forget the messages that can change no more. */
  private release(view: AgentView): void {
    view.messages = view.messages.filter(
      (message) =>
        message === view.current ||
        message.changed !== undefined ||
        (!message.closed && message.steps.some(isRunning))
    );
  }

  /** Send or edit `message` with its newest state (best effort); false when the chat shows it already: no call. */
  private async draw(
    view: AgentView,
    message: AgentStepsMessage,
    options: EditOptions = {}
  ): Promise<boolean> {
    if (!message.messageId) message.plain ||= view.plain;
    const { messageId, plain } = message;
    const blocks = agentStepsBlocks(this.i18n, message, {
      finished: message.closed,
      bashTimeoutMs: this.recorder.bashTimeoutMs,
      noResult: this.i18n.t('steps.agentNoResult'),
    });
    const text = agentStepsText(message);
    const content = JSON.stringify(plain ? text : blocks);
    if (content === message.shown) {
      message.changed = undefined;
      return false;
    }
    // Unknown until Telegram answers: an edit that failed may have landed all the same
    message.shown = undefined;
    const outcome = await this.sent(
      'subagent steps',
      () => this.put(message, plain ? text : blocks, options),
      messageId ? 'editMessageText' : 'sendRichMessage'
    );
    if (outcome === 'shown') {
      Object.assign(message, { shown: content, changed: undefined });
      this.unqueue(view, message);
    } else if (outcome === 'refused' && !plain) {
      if (!view.plain) this.logger.warn('the steps of this subagent view go on as plain text');
      view.plain = true;
      message.plain = true;
      return this.draw(view, message, options);
    } else if (outcome === 'refused' || outcome === 'gone') this.giveUp(view, message);
    else if (!messageId) view.stalled = true;
    return true;
  }

  /** One call of `draw`; a refusal is logged and told, any other failure throws. */
  private async put(
    message: AgentStepsMessage,
    content: string | RichBlock[],
    options: EditOptions
  ): Promise<DetailsOutcome> {
    const { messageId } = message;
    const rich = typeof content !== 'string';
    try {
      if (messageId) {
        const done = rich
          ? await this.chat.editRich(messageId, content, undefined, options)
          : await this.chat.edit(messageId, content, options);
        return done ? 'shown' : 'skipped';
      }
      const sent = rich
        ? await this.chat.sayRich(content)
        : await this.chat.call<TelegramMessage>('sendMessage', { text: content });
      message.messageId = sent.message_id;
      return 'shown';
    } catch (error) {
      if (!telegramRefused(error)) throw error;
      const gone = messageGone(error);
      this.logger.warn(`subagent steps: ${gone ? 'the message is gone' : 'refused'}`, { error });
      return gone ? 'gone' : 'refused';
    }
  }

  /** The message is gone, or Telegram takes it in no form: the next step starts a new one. */
  private giveUp(view: AgentView, message: AgentStepsMessage): void {
    message.changed = undefined;
    this.unqueue(view, message);
    this.closeSteps(view, message);
    message.changed = undefined;
    if (view.current === message) view.current = null;
  }

  private unqueue(view: AgentView, message: AgentStepsMessage): void {
    view.queue = view.queue.filter((entry) => entry !== message);
  }

  /** The texts at the head of the queue as one message. */
  private async sendTexts(view: AgentView, texts: string[]): Promise<void> {
    view.queue.shift();
    view.texts.push(...texts);
    await this.sent('subagent view', () =>
      this.chat.say(this.newestText(this.nameOf(view), texts))
    );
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

  private sendBrief(brief: string): Promise<unknown> {
    return this.sent('subagent brief', () =>
      this.chat.sendTextDocument(
        WORKER.AGENT_BRIEF_FILE,
        brief,
        this.i18n.t('worker.agentBrief').trim()
      )
    );
  }

  private sent<T>(
    reason: string,
    action: () => Promise<T>,
    operation = 'sendMessage'
  ): Promise<T | undefined> {
    return this.bestEffort.run({ reason, service: 'Telegram', operation }, action);
  }

  private started({ name = '', input = {} }: ContentItem, n: number, at?: number): TurnStep {
    return this.recorder.started({ name, input }, n, at);
  }

  private fits(message: AgentStepsMessage, step: TurnStep): boolean {
    return agentStepFits(this.i18n, message, step, message.plain);
  }

  /** The name a subagent's messages carry in the chat. */
  private nameOf(view: AgentView): string {
    return this.state.agents.get(view.taskId)?.description ?? this.i18n.t('worker.subagent');
  }
}
