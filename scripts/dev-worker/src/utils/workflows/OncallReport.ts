/**
 * The agent run's texts (docs/ONCALL.md, "Agent runs in a project"; .github/workflows/agent-run.yml): the project's
 * decision, why the run reports, the agent's prompt, its report out of the transcript, and the message frame, in the
 * chat language. The project's own texts (its reasons, its sections, its raw results) come as it wrote them.
 */
import { AppRuntimeError } from '../../errors/AppRuntimeError';
import type { Translator } from '../../i18n/Translator';

/** What the project's checks decided (oncall/decision): whether to report, and why, in their own words. */
export interface OncallDecision {
  report: boolean;
  reasons: string[];
}

/** When an agent run reports (agent-run.yml input `report`). */
export type ReportMode = 'decision' | 'always';

export const REPORT_MODES: readonly ReportMode[] = ['decision', 'always'];

const DECISION_LINE = /^(report|reason)=(.*)$/;
const REPORT_VALUES: Record<string, boolean> = { yes: true, no: false };

/**
 * The decision file: one `report=yes|no` line and any number of `reason=<text>` lines (the project's words, in the chat
 * language if it likes); empty lines and `#` comments are skipped. Anything else throws: a decision nobody can read
 * must fail the step, not pass for "all good".
 */
export function parseDecision(text: string): OncallDecision {
  let report: boolean | undefined;
  const reasons: string[] = [];
  for (const raw of text.split('\n')) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const match = DECISION_LINE.exec(line);
    if (!match) throw new AppRuntimeError(`oncall/decision: not report= or reason=: ${line}`);
    const [, key, value] = match;
    if (key === 'reason') {
      if (value.trim()) reasons.push(value.trim());
      continue;
    }
    if (report !== undefined) throw new AppRuntimeError('oncall/decision: report= given twice');
    report = REPORT_VALUES[value.trim()];
    if (report === undefined)
      throw new AppRuntimeError(`oncall/decision: report=${value} is not yes or no`);
  }
  if (report === undefined) throw new AppRuntimeError('oncall/decision: no report= line');
  return { report, reasons };
}

/** The report mode of the input `report` (empty: `decision`); anything else throws. */
export function reportMode(value: string | undefined): ReportMode {
  const mode = (value ?? '').trim() || 'decision';
  if (!(REPORT_MODES as readonly string[]).includes(mode))
    throw new AppRuntimeError(`report: ${mode} is not one of ${REPORT_MODES.join(', ')}`);
  return mode as ReportMode;
}

/**
 * Why the run reports (empty: no report). No decision (the project's checks broke before writing it) reports: silence
 * would read as all good. A decision to report without reasons gets the frame's own reason; `always` adds its own.
 */
export function oncallReasons(
  i18n: Translator,
  decision: OncallDecision | null,
  mode: ReportMode
): string[] {
  const reasons: string[] = [];
  if (!decision) reasons.push(i18n.t('oncall.noDecision'));
  else if (decision.report)
    reasons.push(...(decision.reasons.length ? decision.reasons : [i18n.t('oncall.reported')]));
  if (mode === 'always') reasons.push(i18n.t('oncall.forced'));
  return reasons;
}

/** The message's title: the project's (input `title`) or the frame's own in the chat language. */
export function oncallTitle(i18n: Translator, title: string | undefined): string {
  return title?.trim() || i18n.t('oncall.title');
}

/** What goes into the report message (agent-run.yml, "Send the report"). */
export interface OncallMessageParts {
  title: string;
  reasons: string;
  runUrl: string;
  /** oncall/message-extra.txt: the project's own sections, before the agent's report. */
  extra: string;
  /** oncall/report.txt: the agent's answer. */
  report: string;
  /** oncall/fallback.txt: the project's raw results, shown when the agent produced nothing. */
  fallback: string;
}

/**
 * The report for the owner's chat: the title and why, the run's link, the project's sections, the agent's report (or the
 * project's raw results, or that the investigation failed), and the line that hands the run to the dev worker.
 */
export function oncallMessage(i18n: Translator, parts: OncallMessageParts): string {
  const report = parts.report.trim()
    ? parts.report.trim()
    : parts.fallback.trim()
      ? `${i18n.t('oncall.fallback')}\n${parts.fallback.trim()}`
      : i18n.t('oncall.investigationFailed');
  return [
    `${i18n.t('oncall.header', { title: parts.title, reasons: parts.reasons.trim() })}\n${parts.runUrl}`,
    parts.extra.trim(),
    report,
    i18n.t('oncall.followUp', { url: parts.runUrl }),
  ]
    .filter(Boolean)
    .join('\n\n');
}

/** The notice that the run broke before its report went out (agent-run.yml, "Report on-call failure"). */
export function oncallFailureMessage(
  i18n: Translator,
  { title, runUrl }: { title: string; runUrl: string }
): string {
  return [
    `${i18n.t('oncall.failureTitle', { title })}\n${i18n.t('oncall.failureBody')}\n${runUrl}`,
    i18n.t('oncall.followUp', { url: runUrl }),
  ].join('\n\n');
}

const LANGUAGE_PLACEHOLDER = '{{LANGUAGE}}';

/**
 * The agent's prompt: the template's rules (scripts/oncall/agent-prompt.md) with the project's instructions appended;
 * `{{LANGUAGE}}` in either is the chat language's English name.
 */
export function agentPrompt(skeleton: string, instructions: string, languageName: string): string {
  return `${skeleton.trimEnd()}\n\n${instructions.trim()}\n`.replaceAll(
    LANGUAGE_PLACEHOLDER,
    languageName
  );
}

/** The agent's report: the text of the last `result` event of its stream-json transcript, or null. */
export function transcriptReport(transcript: string): string | null {
  let report: string | null = null;
  for (const line of transcript.split('\n')) {
    if (!line.trim()) continue;
    let event: unknown;
    try {
      event = JSON.parse(line);
    } catch {
      // A line cut off by a killed process is no event
      continue;
    }
    const { type, result } = (event ?? {}) as { type?: unknown; result?: unknown };
    if (type === 'result' && typeof result === 'string') report = result;
  }
  return report;
}
