import { LANGUAGE_PROFILES } from '../../constants/i18n';
import type { Translator } from '../../i18n/Translator';

/** What the project's checks wrote (oncall/results-summary.json; docs/ONCALL.md). */
export interface OncallResults {
  found?: boolean;
  failed?: unknown[];
  flaky?: unknown[];
  /** The project's own reasons to report, as it words them. */
  reasons?: unknown[];
}

/** The run's inputs besides the results: the checks step's outcome and a manual run's force_report. */
export interface OncallRun {
  checksOutcome?: string;
  forceReport?: boolean;
}

/** Why this on-call run reports, in the chat language (empty: all good, no report). */
export function oncallReasons(i18n: Translator, results: OncallResults, run: OncallRun): string[] {
  const reasons: string[] = [];
  if (run.checksOutcome !== 'success') reasons.push(i18n.t('oncall.checksFailed'));
  if (Array.isArray(results.failed) && results.failed.length)
    reasons.push(i18n.t('oncall.failed', { count: results.failed.length }));
  if (Array.isArray(results.flaky) && results.flaky.length)
    reasons.push(i18n.t('oncall.flaky', { count: results.flaky.length }));
  if (Array.isArray(results.reasons)) reasons.push(...results.reasons.map(String));
  if (run.forceReport) reasons.push(i18n.t('oncall.forced'));
  return reasons;
}

/** The report for the owner's chat: why, the run's link, then the investigation's text (or that it failed). */
export function oncallMessage(
  i18n: Translator,
  { reasons, runUrl, report }: { reasons: string; runUrl: string; report: string }
): string {
  return [
    i18n.t('oncall.header', { reasons }),
    runUrl,
    '',
    report.trim() ? report : i18n.t('oncall.investigationFailed'),
  ].join('\n');
}

/** The chat language's English name, for the investigation agent's prompt (oncall/language.txt). */
export function oncallLanguageName(i18n: Translator): string {
  return LANGUAGE_PROFILES[i18n.current].englishName;
}
