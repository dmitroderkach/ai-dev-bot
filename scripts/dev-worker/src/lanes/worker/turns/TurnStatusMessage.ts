import { inject, injectable } from '../../../di/decorators';
import { TURN_STEPS } from '../../../constants/turnSteps';
import { WORKER } from '../../../constants/worker';
import { BestEffort } from '../../../core/BestEffort';
import { Translator } from '../../../i18n/Translator';
import { StepDetailsMessage, type DetailsOutcome } from '../../../services/chat/StepDetailsMessage';
import type { TurnStepsRecord } from '../../../types/turnSteps';
import { telegramRefused } from '../../../utils/telegram/TelegramErrors';
import { WorkerChat } from '../chat/WorkerChat';
import type { TurnState } from '../session/WorkerState';
import { TurnSteps } from './TurnSteps';

/** The record of an ended turn once its last write is through (TurnSteps.finish). */
type EndedSteps = Promise<TurnStepsRecord | undefined>;

/**
 * The status message of a turn: "⏳ Working…" with its step, the final status in its place, and, once the owner pressed
 * "🔍 Details" under it, the step details in that same message until "✖️ Hide" (docs/DEV_WORKER.md, "Step details").
 *
 * While the turn runs only the worker edits the message, so its buttons come here (no `f|` prefix) and the details are
 * drawn from memory. Closed, it is edited with a step at most every PROGRESS_EDIT_INTERVAL_MS; open, also with a step's
 * result, and a change within that interval is drawn at its end. One edit after another, each showing the newest state;
 * the final status is the last one, its buttons the fast lane's.
 */
@injectable()
export class TurnStatusMessage {
  /** The turns whose message is still the worker's: from "⏳ Working…" to the last edit. */
  private readonly live = new Set<TurnState>();

  constructor(
    @inject(WorkerChat) private readonly chat: WorkerChat,
    @inject(TurnSteps) private readonly steps: TurnSteps,
    @inject(StepDetailsMessage) private readonly details: StepDetailsMessage,
    @inject(BestEffort) private readonly bestEffort: BestEffort,
    @inject(Translator) private readonly i18n: Translator
  ) {}

  /** "⏳ Working…" of the turn. */
  public start(turn: TurnState): void {
    const text = this.i18n.t('worker.working');
    turn.line = text;
    this.live.add(turn);
    // Kept as a promise: a fast turn can end before Telegram has returned the message to edit
    turn.progressSent = this.bestEffort
      .run({ reason: 'turn progress message', service: 'Telegram', operation: 'sendMessage' }, () =>
        this.chat.call<{ message_id: number }>('sendMessage', { text })
      )
      .then((progress) => {
        turn.progress = progress ?? null;
        return turn.progress;
      });
  }

  /** A new step, with its line. */
  public onStep(turn: TurnState, line: string): void {
    turn.line = line;
    if (turn.page !== undefined) this.redrawSoon(turn);
    else if (turn.progress && Date.now() - turn.lastEdit >= WORKER.PROGRESS_EDIT_INTERVAL_MS)
      this.redrawNow(turn, 'turn progress step');
  }

  /** A step got its result: only the open details show it. */
  public onResult(turn: TurnState): void {
    if (turn.page !== undefined) this.redrawSoon(turn);
  }

  /** Something waits for the owner: the message points at the question. */
  public showWaiting(turn: TurnState): void {
    turn.line = this.i18n.t('worker.waitingForAnswer');
    this.redraw(turn, 'turn progress: waiting');
  }

  /**
   * A press of a button under the message of turn `turnId`: `what` is TURN_STEPS.OPEN, TURN_STEPS.HIDE or a page's index.
   * False when the message is not the worker's any more (the turn is over): the press is answered from the record then.
   * One that comes just before the last edit is a part of it; one during it waits, so its answer lands after it.
   */
  public async onButton(turnId: string, what: string): Promise<boolean> {
    const turn = [...this.live].find((one) => one.turnId === turnId);
    if (!turn) return false;
    if (turn.closing) {
      await turn.closing;
      return false;
    }
    turn.page = what === TURN_STEPS.HIDE ? undefined : what;
    if (!turn.finished) this.redrawNow(turn, 'step details');
    return true;
  }

  /** The turn is over: `line` is the last edit, the details still open under it if they were; nothing follows. */
  public async end(turn: TurnState, line: string, ended: EndedSteps): Promise<void> {
    // A step edit Telegram has not answered yet lands first: the final status is always the last edit (seen live,
    // 2026-12-07: a slow step edit landed after it and the turn stayed at "⏳ Working… step 1")
    await this.lastRedraw(turn);
    const record = await ended;
    if (turn.progress) {
      turn.closing = this.showFinal(turn.progress.message_id, line, record, turn.page);
      await turn.closing;
    }
    this.live.delete(turn);
  }

  /**
   * "⏳ Working…" of a turn the plan limit refused goes: the limit's line says it all. Kept (as the status line) only
   * when Telegram refuses the deletion.
   */
  public async drop(turn: TurnState, line: string, ended: EndedSteps): Promise<void> {
    await this.lastRedraw(turn);
    const { progress } = turn;
    const deleted =
      progress &&
      (await this.bestEffort.run(
        { reason: 'progress of a refused turn', service: 'Telegram', operation: 'deleteMessage' },
        () => this.chat.call<boolean>('deleteMessage', { message_id: progress.message_id })
      ));
    if (progress && !deleted) await this.end(turn, line, ended);
    this.live.delete(turn);
  }

  /**
   * The turn was cut off with its session or the worker, without a result: a message with buttons gets its last edit
   * (they would lead to a turn nobody runs); one that never had any stays as it is.
   */
  public async cutOff(turn: TurnState, line: string, ended: EndedSteps): Promise<void> {
    await turn.progressSent;
    if ((await ended) || turn.detailsShown) await this.end(turn, line, ended);
    this.live.delete(turn);
  }

  private async lastRedraw(turn: TurnState): Promise<void> {
    clearTimeout(turn.redrawTimer);
    if (turn.redraws) await turn.redraws;
  }

  /** Redraw as soon as PROGRESS_EDIT_INTERVAL_MS since the last one allows: the changes until then go with it. */
  private redrawSoon(turn: TurnState): void {
    if (turn.redrawTimer) return;
    const reason = 'step details';
    const wait = turn.lastEdit + WORKER.PROGRESS_EDIT_INTERVAL_MS - Date.now();
    if (wait <= 0) this.redrawNow(turn, reason);
    else turn.redrawTimer = setTimeout(() => this.redrawNow(turn, reason), wait).unref();
  }

  private redrawNow(turn: TurnState, reason: string): void {
    clearTimeout(turn.redrawTimer);
    turn.redrawTimer = undefined;
    turn.lastEdit = Date.now();
    this.redraw(turn, reason);
  }

  /**
   * Redraw the message: one edit after another, only the newest one still waiting, none once the turn ended, and a retry
   * of one given up then (Telegram slow or failing: a late step edit must never land on the final status, which the
   * turn's end edits in only after these). A redraw: skipped while Telegram asks to wait (the next one or the turn's end
   * shows the newest; with the details open, or not hidden yet, the next one comes by itself).
   */
  private redraw(turn: TurnState, reason: string): void {
    if (!turn.progress) return;
    const asked = (turn.redrawsAsked ?? 0) + 1;
    turn.redrawsAsked = asked;
    const stillWanted = (): boolean => !turn.finished && turn.redrawsAsked === asked;
    const send = async (): Promise<void> => {
      // The steps are untrusted input: a page that cannot be made must not end the worker either
      if (stillWanted())
        await this.bestEffort.run(
          { reason: 'step details page', service: 'Worker', operation: 'draw' },
          () => this.draw(turn, reason, stillWanted)
        );
      const pending = turn.shown === undefined && (turn.page !== undefined || turn.detailsShown);
      if (pending && stillWanted()) this.redrawSoon(turn);
    };
    // Nothing on its way: it goes at once; otherwise after the one Telegram has not answered yet
    const queued = turn.redraws ? turn.redraws.then(send) : send();
    turn.redraws = queued;
    void queued.then(() => {
      if (turn.redraws === queued) turn.redraws = undefined;
    });
  }

  /** One edit with the newest state of a running turn; none when the message shows it already. */
  private async draw(turn: TurnState, reason: string, stillWanted: () => boolean): Promise<void> {
    const { page, line = '', shown, detailsShown } = turn;
    const messageId = turn.progress?.message_id ?? 0;
    const record = this.steps.record(turn);
    const open =
      page !== undefined && record
        ? this.details.page(record, this.steps.masked(line), page)
        : undefined;
    const replyMarkup = open ? open.keyboard : this.steps.keyboard(turn);
    const content = JSON.stringify([open?.blocks ?? line, replyMarkup]);
    if (content === shown) return;
    // Unknown until Telegram answers: an edit that failed may have landed all the same
    turn.shown = undefined;
    if (open) turn.detailsShown = true;
    const options = { redraw: true, stillWanted };
    let outcome: DetailsOutcome | undefined;
    await this.bestEffort.run(
      { reason, service: 'Telegram', operation: 'editMessageText' },
      async () => {
        try {
          if (open) outcome = await this.details.show(messageId, open, options);
          else {
            // Named every time: Telegram drops the buttons an edit leaves out
            const buttons = replyMarkup ? { replyMarkup } : {};
            const done = await this.chat.edit(messageId, line, { ...options, ...buttons });
            outcome = done ? 'shown' : 'skipped';
          }
        } catch (error) {
          if (telegramRefused(error)) outcome = 'refused';
          throw error;
        }
      }
    );
    if (outcome === 'shown') {
      turn.shown = content;
      turn.detailsShown = Boolean(open);
    } else if (open && record && (outcome === 'refused' || outcome === 'gone')) {
      // Closed until the next press, so a refused page is never tried with every redraw; the steps come as a file
      if (turn.page === page) turn.page = undefined;
      Object.assign(turn, { shown, detailsShown });
      if (outcome === 'refused') void this.details.sendDocument(messageId, record);
      if (stillWanted()) await this.draw(turn, reason, stillWanted);
    } else if (outcome === 'refused') turn.detailsShown = false;
  }

  /** The last edit (best effort: the answer itself follows); without a record (nothing was saved) it has no buttons. */
  private async showFinal(
    messageId: number,
    line: string,
    record: TurnStepsRecord | undefined,
    page: string | undefined
  ): Promise<void> {
    await this.bestEffort.run(
      { reason: 'turn status', service: 'Telegram', operation: 'editMessageText' },
      async () => {
        if (!record) {
          await this.chat.edit(messageId, line);
          return;
        }
        if (page !== undefined) {
          if ((await this.details.openEnded(messageId, record, page)) !== 'refused') return;
          void this.details.sendDocument(messageId, record);
        }
        await this.details.closeEnded(messageId, record);
      }
    );
  }
}
