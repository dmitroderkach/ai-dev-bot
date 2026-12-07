import { readdirSync, readFileSync } from 'node:fs';
import { injectable } from '../../../di/decorators';
import { leftoverClaudePids, type ProcReader } from '../../../utils/fast-lane/FastLaneInvocations';

/** /proc of this sandbox, as leftoverClaudePids reads it. */
export const PROC: ProcReader = {
  list: () => {
    try {
      return readdirSync('/proc');
    } catch {
      return [];
    }
  },
  cmdline: (pid) => {
    try {
      return readFileSync(`/proc/${pid}/cmdline`, 'utf8');
    } catch {
      return null;
    }
  },
  /** The parent pid from /proc/<pid>/stat (the field after the parenthesised command name). */
  ppid: (pid) => {
    try {
      const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
      const after = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
      return Number(after[1]);
    } catch {
      return null;
    }
  },
};

/**
 * The Claude Code processes of this sandbox: Lambda freezes a sandbox with whatever still runs and thaws it with the
 * next invocation, so the ones an earlier invocation left are killed (only this handler's own descendants, and only
 * inside a Lambda: anywhere else it only reports what it would kill).
 */
@injectable()
export class ClaudeProcesses {
  /** How a leftover is killed (a no-op in tests). */
  public kill: (pid: number) => void = (pid) => process.kill(pid, 'SIGKILL');
  public proc: ProcReader = PROC;

  public list(): number[] {
    return leftoverClaudePids(this.proc);
  }

  /** Kill the leftovers except `keep` (the live session's process); returns how many there were. */
  public killLeftovers(keep: number[], log: (line: string) => void): number {
    const pids = this.list().filter((pid) => !keep.includes(pid));
    if (!process.env.AWS_LAMBDA_RUNTIME_API) {
      if (pids.length) log(`not in a Lambda: leaving ${pids.length} Claude Code process(es) alone`);
      return pids.length;
    }
    for (const pid of pids) {
      try {
        this.kill(pid);
      } catch (error) {
        log(`leftover claude ${pid}: ${(error as Error).message}`);
      }
    }
    return pids.length;
  }
}
