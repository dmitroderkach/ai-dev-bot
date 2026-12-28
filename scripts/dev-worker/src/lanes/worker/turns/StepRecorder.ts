import { TURN_STEPS } from '../../../constants/turnSteps';
import { Config } from '../../../core/Config';
import { inject, injectable } from '../../../di/decorators';
import { Translator } from '../../../i18n/Translator';
import type { TurnStep } from '../../../types/turnSteps';
import { maskSecrets } from '../../../utils/secrets/SecretMask';
import {
  recordedInput,
  recordedOutput,
  resultText,
  type RecordingOptions,
} from '../../../utils/turns/StepRecording';

/** A tool call, as the SDK gives it. */
export interface StepCall {
  id: string;
  name: string;
  input: Record<string, unknown>;
}

/** The result of a tool call as recorded; `at`: when it came (ms since the epoch), if known. */
export interface StepResult {
  status: 'ok' | 'error';
  output: string;
  at?: number;
}

/**
 * Tool calls and their results as the steps the chat shows, the main agent's and a subagent's alike: secrets masked,
 * then texts clipped, before anything is kept.
 *
 * Env: BASH_DEFAULT_TIMEOUT_MS (Claude Code's own variable, passed on to it), shown as the default timeout.
 */
@injectable()
export class StepRecorder {
  /** The timeout of a Bash command that names none, when the worker sets one. */
  public readonly bashTimeoutMs?: number;
  public readonly options: RecordingOptions;

  constructor(@inject(Config) config: Config, @inject(Translator) i18n: Translator) {
    const timeout = Number(config.string(TURN_STEPS.BASH_TIMEOUT_VARIABLE));
    this.bashTimeoutMs = timeout > 0 ? timeout : undefined;
    this.options = {
      secrets: config.secretValues(),
      cutLine: (count) => i18n.t('steps.cut', { count }),
    };
  }

  /** Step `n`: a call that began at `at` (unknown: the step never gets a time). */
  public started({ name, input }: Omit<StepCall, 'id'>, n: number, at?: number): TurnStep {
    return {
      n,
      name,
      input: recordedInput(input, this.options),
      startedAt: at ?? 0,
      ms: null,
      status: 'running',
      output: null,
    };
  }

  public result(content: unknown, isError: boolean, at?: number): StepResult {
    const output = recordedOutput(resultText(content), this.options);
    return { status: isError ? 'error' : 'ok', output, at };
  }

  /** `step` got its result; how long it took only when both moments are known. */
  public end(step: TurnStep, { status, output, at }: StepResult): void {
    step.ms = step.startedAt && at ? Math.max(0, at - step.startedAt) : null;
    step.status = status;
    step.output = output;
  }

  /** A line shown with the steps, its secrets masked as theirs are. */
  public masked(line: string): string {
    return maskSecrets(line, this.options.secrets);
  }
}
