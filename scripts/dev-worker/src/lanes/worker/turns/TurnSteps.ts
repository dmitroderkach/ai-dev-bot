import { randomUUID } from 'node:crypto';
import { inject, injectable } from '../../../di/decorators';
import { StateStore } from '../../../clients/aws/StateStore';
import { TURN_STEPS } from '../../../constants/turnSteps';
import { BestEffort } from '../../../core/BestEffort';
import { Config } from '../../../core/Config';
import { Translator } from '../../../i18n/Translator';
import type { InlineKeyboard } from '../../../types/telegram';
import type { TurnStep, TurnStepsRecord } from '../../../types/turnSteps';
import { prefixCallbacks } from '../../../utils/fast-lane/FastLaneCallbacks';
import {
  fitSteps,
  recordedInput,
  recordedOutput,
  resultText,
  stepBytes,
  type RecordingOptions,
} from '../../../utils/turns/StepRecording';
import { detailsKeyboard, turnStepsKey } from '../../../utils/turns/StepsView';
import type { TurnState } from '../session/WorkerState';

/** A tool call of the main turn, as the SDK's stream gives it. */
export interface StepCall {
  id: string;
  name: string;
  input: Record<string, unknown>;
}

/** The steps of the turn in progress and how far they are saved. */
interface StepLog {
  turn: TurnState;
  turnId: string;
  steps: TurnStep[];
  /** Tool calls without a result yet: tool_use id → step. */
  open: Map<string, TurnStep>;
  /** The steps' size in the record's JSON, about. */
  bytes: number;
  finished: boolean;
  /** Changed since the last write began. */
  changed: boolean;
  /** The write on its way, if any: the next one starts after it. */
  saving: Promise<void> | null;
  timer: NodeJS.Timeout | null;
  lastSaveAt: number;
  /** A write went through; a write failed. */
  saved: boolean;
  failed: boolean;
}

/**
 * The step details of the main agent's turn (docs/DEV_WORKER.md, "Step details"): every tool call with its full input
 * and its result, secrets masked and texts clipped as they arrive, written to the state bucket as one record per turn:
 * with the first step, then at most every SAVE_INTERVAL_MS while steps change, and at the turn's end; one write after
 * another, so an older state never lands on a newer one. Best effort: the turn goes on without them. A quiet turn is
 * only remembered: nothing is written unless an owner's message claims it. "🔍 Details" (`keyboard`, `finish`) is offered
 * only for a record that is there.
 *
 * Env: BASH_DEFAULT_TIMEOUT_MS (Claude Code's own variable, passed on to it), shown as the default timeout.
 */
@injectable()
export class TurnSteps {
  private readonly secrets: readonly string[];
  private readonly bashTimeoutMs: number;
  private log: StepLog | null = null;

  constructor(
    @inject(StateStore) private readonly store: StateStore,
    @inject(BestEffort) private readonly bestEffort: BestEffort,
    @inject(Config) config: Config,
    @inject(Translator) private readonly i18n: Translator
  ) {
    this.secrets = config.secretValues();
    this.bashTimeoutMs = Number(config.string(TURN_STEPS.BASH_TIMEOUT_VARIABLE));
  }

  /** A tool call of `turn`: its step (the turn has counted it already). */
  public onToolUse(turn: TurnState, call: StepCall): void {
    if (this.log?.turn !== turn) {
      this.drop();
      this.log = {
        turn,
        turnId: randomUUID(),
        steps: [],
        open: new Map(),
        bytes: 0,
        finished: false,
        changed: false,
        saving: null,
        timer: null,
        lastSaveAt: -Infinity,
        saved: false,
        failed: false,
      };
    }
    const { log } = this;
    const step: TurnStep = {
      n: turn.steps,
      name: call.name,
      input: recordedInput(call.input, this.recording()),
      startedAt: Date.now(),
      ms: null,
      status: 'running',
      output: null,
    };
    log.steps.push(step);
    log.open.set(call.id, step);
    this.grown(log, stepBytes(step));
  }

  /** The result of a tool call; one of an ended turn or of no known call is ignored. */
  public onToolResult(id: string, content: unknown, isError: boolean): void {
    const { log } = this;
    const step = log?.open.get(id);
    if (!log || !step) return;
    log.open.delete(id);
    step.ms = Date.now() - step.startedAt;
    step.status = isError ? 'error' : 'ok';
    step.output = recordedOutput(resultText(content), this.recording());
    this.grown(log, Buffer.byteLength(step.output));
  }

  /** An owner's message claimed the quiet turn: its steps so far count, and are written from now on. */
  public onClaimed(turn: TurnState): void {
    if (this.log?.turn === turn) this.schedule(this.log);
  }

  /** "🔍 Details" under "⏳ Working…" of `turn`: once it has a step, unless its record could not be written. */
  public keyboard(turn: TurnState): InlineKeyboard | undefined {
    const { log } = this;
    if (log?.turn !== turn || (log.failed && !log.saved)) return undefined;
    return this.details(log);
  }

  /**
   * The end of `turn`: the last write starts at once. Resolves with "🔍 Details" for the final status once it is there,
   * after FINAL_SAVE_WAIT_MS at the latest (the write then ends by itself); without them when nothing was ever saved.
   */
  public async finish(turn: TurnState): Promise<InlineKeyboard | undefined> {
    const { log } = this;
    this.drop();
    if (log?.turn !== turn || turn.quiet) return undefined;
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([
      this.saveLast(log),
      new Promise((resolve) => (timer = setTimeout(resolve, TURN_STEPS.FINAL_SAVE_WAIT_MS))),
    ]);
    clearTimeout(timer);
    return log.saved ? this.details(log) : undefined;
  }

  /** The session is gone and the turn with it: its record is closed in the background, nothing stays here. */
  public onSessionLost(): void {
    const { log } = this;
    this.drop();
    if (log && !log.turn.quiet) void this.saveLast(log);
  }

  private drop(): void {
    if (this.log?.timer) clearTimeout(this.log.timer);
    this.log = null;
  }

  private recording(): RecordingOptions {
    return { secrets: this.secrets, cutLine: (count) => this.i18n.t('steps.cut', { count }) };
  }

  /** The button's press goes to the fast lane, which answers it also while the worker sleeps. */
  private details(log: StepLog): InlineKeyboard {
    return prefixCallbacks(detailsKeyboard(this.i18n, log.turnId));
  }

  /** The log changed by about `bytes`: kept within the record's size (in memory too), and written. */
  private grown(log: StepLog, bytes: number): void {
    log.bytes += bytes;
    if (log.bytes > TURN_STEPS.RECORD_MAX_BYTES)
      log.bytes = fitSteps(log.steps, TURN_STEPS.RECORD_MAX_BYTES, this.recording().cutLine);
    this.schedule(log);
  }

  private schedule(log: StepLog): void {
    if (log.turn.quiet) return;
    log.changed = true;
    if (log.saving || log.timer || log.finished) return;
    const wait = log.lastSaveAt + TURN_STEPS.SAVE_INTERVAL_MS - Date.now();
    if (wait <= 0) void this.save(log);
    else
      log.timer = setTimeout(() => {
        log.timer = null;
        void this.save(log);
      }, wait).unref();
  }

  /** The last write: after the one on its way, with the turn's end. */
  private async saveLast(log: StepLog): Promise<void> {
    log.finished = true;
    if (log.saving) await log.saving;
    await this.save(log);
  }

  private save(log: StepLog): Promise<void> {
    log.changed = false;
    log.lastSaveAt = Date.now();
    log.saving = this.write(log).then((written) => {
      log.saving = null;
      if (written) log.saved = true;
      else log.failed = true;
      if (log.changed) this.schedule(log);
    });
    return log.saving;
  }

  private async write(log: StepLog): Promise<boolean> {
    const record: TurnStepsRecord = {
      version: TURN_STEPS.VERSION,
      turnId: log.turnId,
      started: log.turn.started,
      updatedAt: Date.now(),
      finished: log.finished,
      ...(this.bashTimeoutMs > 0 ? { bashTimeoutMs: this.bashTimeoutMs } : {}),
      steps: log.steps,
    };
    // The state of this moment: a step that ends while it is on its way goes with the next one
    const body = JSON.stringify(record);
    const written = await this.bestEffort.run(
      { reason: 'step details', service: 'S3', operation: 'putObject' },
      async () => {
        await this.store.put(turnStepsKey(log.turnId), body, { contentType: 'application/json' });
        return true;
      }
    );
    return written === true;
  }
}
