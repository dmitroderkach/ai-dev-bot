import { scrub, secretValues } from '../utils/workflows/ScrubSecrets';
import { AppRuntimeError } from './AppRuntimeError';

/** The command as shown in an error (its start: the arguments of a sync are long). */
const COMMAND_SHOWN_MAX = 300;
/** The end of a failed command's stderr kept in the error (the error lines come last). */
const STDERR_KEPT_MAX = 2000;
/** The last stderr line in the message (the owner's line names it). */
const MESSAGE_DETAIL_MAX = 200;

/** What execFile rejects with: the exit code (or a system error code), the signal, the output. */
interface ExecFailure {
  code?: number | string;
  signal?: string | null;
  stderr?: string | Buffer;
}

/**
 * A local command (git, tar, the AWS CLI, opusenc) failed: its exit code (null when it did not exit: a signal, a
 * timeout, a command not found) and the end of its stderr, both kept for the log (Logger serializes them). The command,
 * the stderr and the message are scrubbed of the process's secret values (none is ever in a command line; scrubbed
 * anyway) and bounded. execFile's own error is not kept: its message is the whole command line (with the
 * environment `sudo … env -i` passes), which the log never needs.
 */
export class ShellCommandError extends AppRuntimeError {
  constructor(
    message: string,
    public readonly command: string,
    public readonly exitCode: number | null,
    public readonly stderr: string,
    public readonly signal?: string
  ) {
    super(message);
    this.name = 'ShellCommandError';
  }

  /** From execFile's rejection of `shown` (the command and its arguments as they are named in the log). */
  public static from(
    shown: readonly string[],
    error: unknown,
    environment: NodeJS.ProcessEnv = process.env
  ): ShellCommandError {
    const failure = (error ?? {}) as ExecFailure;
    const secrets = secretValues(environment);
    const clean = (text: string) => scrub(text, secrets)[0];
    const command = clean(shown.join(' ')).slice(0, COMMAND_SHOWN_MAX);
    const exitCode = typeof failure.code === 'number' ? failure.code : null;
    const signal = failure.signal ?? undefined;
    const stderr = clean(String(failure.stderr ?? '').trim()).slice(-STDERR_KEPT_MAX);
    const how =
      exitCode !== null
        ? `exit ${exitCode}`
        : signal
          ? `signal ${signal}`
          : String(failure.code ?? 'no exit code');
    const lastLine = stderr.split('\n').at(-1)?.trim().slice(0, MESSAGE_DETAIL_MAX) ?? '';
    return new ShellCommandError(
      `${command}: failed (${how.slice(0, MESSAGE_DETAIL_MAX)})${lastLine ? `: ${lastLine}` : ''}`,
      command,
      exitCode,
      stderr,
      signal
    );
  }
}
