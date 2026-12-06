/**
 * The fast lane's Lambda sandbox across invocations: the busy marker dev-bot routes by, Claude Code processes an earlier
 * invocation left behind, and a saved session too big to resume.
 */

const RESUME_MAX_BYTES = 2 * 1024 * 1024;

/** True when a saved session transcript is too big to resume (a fresh session then; the chat log keeps continuity). */
export const tooBigToResume = (bytes: number, max: number = RESUME_MAX_BYTES): boolean =>
  Number(bytes) > max;

/**
 * The busy marker (fast-lane/busy.json): while the fast lane handles the owner's messages, dev-bot sends later ones
 * here too, so a message it hands over reaches the worker before the owner's next one. dev-bot counts the marker only
 * while its updatedAt is fresh (120 s), so it is refreshed every BUSY_REFRESH_MS.
 */
export const BUSY_KEY = 'fast-lane/busy.json';
export const BUSY_REFRESH_MS = 30_000;

/** What to do with the marker: 'put' (mark or refresh), 'delete' (clear) or null (nothing). */
export function busyMarkerAction({
  busy,
  markedAt,
  now = Date.now(),
  refreshMs = BUSY_REFRESH_MS,
}: {
  busy: boolean;
  markedAt: number | null;
  now?: number;
  refreshMs?: number;
}): 'put' | 'delete' | null {
  if (busy) return markedAt === null || now - markedAt >= refreshMs ? 'put' : null;
  return markedAt === null ? null : 'delete';
}

/** /proc as leftoverClaudePids reads it. */
export interface ProcReader {
  list(): string[];
  cmdline(pid: number): string | null;
  ppid?(pid: number): number | null;
}

const MAX_ANCESTRY = 32;

/**
 * Claude Code processes left in this sandbox by earlier invocations (Lambda freezes a sandbox with whatever still runs
 * and thaws it with the next invocation, where those processes compete for the CPU). Only descendants of `self` (this
 * handler process): never our own process, its parent or any other Claude Code on the machine.
 */
export function leftoverClaudePids(
  proc: ProcReader,
  { self = process.pid, parent = process.ppid }: { self?: number; parent?: number } = {}
): number[] {
  const descends = (pid: number) => {
    let current = pid;
    for (let depth = 0; depth < MAX_ANCESTRY; depth++) {
      const up = proc.ppid ? proc.ppid(current) : null;
      if (up === null || up === undefined || up <= 0) return false;
      if (up === self) return true;
      current = up;
    }
    return false;
  };
  const pids: number[] = [];
  for (const name of proc.list()) {
    if (!/^\d+$/.test(name)) continue;
    const pid = Number(name);
    if (pid === self || pid === parent || !descends(pid)) continue;
    const argv = String(proc.cmdline(pid) ?? '')
      .split('\0')
      .filter(Boolean);
    if (!argv.length) continue;
    const program = argv[0].split('/').pop();
    if (program === 'claude' || argv.slice(0, 2).some((arg) => arg.includes('claude-agent-sdk')))
      pids.push(pid);
  }
  return pids;
}
