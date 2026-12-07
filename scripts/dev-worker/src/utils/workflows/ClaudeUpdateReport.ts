import type { Translator } from '../../i18n/Translator';

/** The outcomes and versions of a Claude Code update run (the workflow's environment). */
export type ClaudeUpdateRun = Record<string, string | undefined>;

const mark = (outcome: string | undefined): string =>
  outcome === 'success' ? '✅' : outcome === 'skipped' ? '⏭' : '🔴';

/** The owner's report of a Claude Code update run (green with the PR, a check run, or what failed), in the chat language. */
export function claudeUpdateReportText(i18n: Translator, e: ClaudeUpdateRun): string {
  const checks = [
    `${mark(e.UNIT)} ${i18n.t('ci.unitTests')}`,
    `${mark(e.SMOKE)} ${i18n.t('ci.sdkContract')}`,
    `${mark(e.WORKER)} ${i18n.t('ci.workerEndToEnd')}`,
    `${mark(e.FAST_LANE)} ${i18n.t('ci.fastLane')}`,
    `${mark(e.CLI_SMOKE)} ${i18n.t('ci.oncallCli')}`,
  ];
  const green = [e.UNIT, e.SMOKE, e.WORKER, e.FAST_LANE, e.CLI_SMOKE].every((o) => o === 'success');
  const versions = { cli: String(e.CLI), sdk: String(e.SDK) };
  // A forced run on the versions already pinned: a check of the integrations, no PR to open
  const unchanged = e.CLI === e.FROM_CLI && e.SDK === e.FROM_SDK;
  let head: string;
  if (unchanged) {
    head = i18n.t(green ? 'ci.checkRunGreen' : 'ci.checkRunRed', versions);
  } else if (!green) {
    head = i18n.t('ci.updateBreaks', {
      ...versions,
      fromCli: String(e.FROM_CLI),
      fromSdk: String(e.FROM_SDK),
    });
  } else if (!e.PR_URL) {
    head = i18n.t('ci.prNotOpened', { ...versions, outcome: String(e.PR_OUTCOME) });
  } else {
    head = i18n.t(e.NAME_PREFIX ? 'ci.prReadyProject' : 'ci.prReadyTemplate', {
      ...versions,
      url: e.PR_URL,
    });
  }
  return `${head}\n\n${checks.join('\n')}\n${e.RUN_URL}`;
}
