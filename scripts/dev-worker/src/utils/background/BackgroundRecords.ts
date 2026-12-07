/**
 * The worker's background tasks as the state bucket keeps them (state/background/): the record of a live task, the note
 * that restores the chosen ones in a new session, and the task id a control message may name.
 */
import { clipText } from '../telegram/TextClip';

/** A live background task of the SDK (task_started / task_progress). */
export interface LiveTask {
  task_id: string;
  task_type?: string;
  description?: string;
  subagent_type?: string;
}

/**
 * A record of a live background task, saved while it runs: what it is (shell command / subagent), its command or
 * prompt, and the owner's message it was started for.
 */
export function backgroundRecord(
  task: LiveTask,
  {
    start,
    call,
    purpose,
    sessionId,
    now = new Date(),
  }: {
    start?: { task_type?: string; description?: string; prompt?: string; subagent_type?: string };
    call?: { name?: string; input?: Record<string, string | undefined> };
    purpose?: string | null;
    sessionId?: string | null;
    now?: Date;
  } = {}
): BackgroundRecord {
  const input = call?.input ?? {};
  return {
    taskId: task.task_id,
    taskType: task.task_type ?? start?.task_type ?? 'unknown',
    tool: call?.name ?? null,
    description: task.description || start?.description || input.description || '',
    command: input.command ?? null,
    prompt: input.prompt ?? start?.prompt ?? null,
    subagentType: task.subagent_type ?? start?.subagent_type ?? input.subagent_type ?? null,
    purpose: purpose ? clipText(purpose, 1000) : null,
    startedAt: now.toISOString(),
    sessionId: sessionId ?? null,
  };
}

const isAgent = (record: BackgroundRecord): boolean =>
  record.taskType === 'local_agent' || Boolean(record.prompt && !record.command);

/** Claude's instructions to start the chosen tasks again (English, like every note for Claude). */
export function restoreNote(records: BackgroundRecord[]): string {
  const lines = records.map((record, i) => {
    const purpose = record.purpose
      ? ` It was started for the owner's message: «${clipText(record.purpose, 600)}».`
      : '';
    if (isAgent(record)) {
      return (
        `${i + 1}. Subagent${record.subagentType ? ` (${record.subagentType})` : ''} "${record.description}", ` +
        `task id ${record.taskId}.${purpose} Resume it with SendMessage to "${record.taskId}" (its transcript is ` +
        `restored), asking it to continue where it stopped; if that fails, launch it again in the background with ` +
        `the same prompt: «${clipText(record.prompt, 4000)}»`
      );
    }
    return (
      `${i + 1}. ${record.tool ?? 'Shell'} task "${record.description}".${purpose} Run it again in the background ` +
      `(run_in_background): ${record.command ? `\`${clipText(record.command, 4000)}\`` : '(the command was not recorded: rebuild it from the description and the conversation)'}`
    );
  });
  return (
    '[Worker note: these background tasks were still running when the previous worker run ended (or the Claude ' +
    'session restarted), so they were stopped. The owner chose to restore them: start each again the same way, ' +
    'then tell the owner in one or two lines what you restarted.\n' +
    `${lines.join('\n')}]`
  );
}

/** A background task id of the SDK (task_id) as a control message may name it (stopTask), or null. */
export function validBackgroundTaskId(id: unknown): string | null {
  const value = String(id ?? '');
  return /^[A-Za-z0-9_-]{1,64}$/.test(value) ? value : null;
}

/** A background task record of a stopped run (state/background/), offered for restoring. */
export interface BackgroundRecord {
  taskId?: string;
  taskType?: string;
  tool?: string | null;
  description?: string;
  command?: string | null;
  prompt?: string | null;
  subagentType?: string | null;
  purpose?: string | null;
  startedAt?: string;
  sessionId?: string | null;
}
