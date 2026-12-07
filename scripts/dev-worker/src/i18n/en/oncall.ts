/**
 * English: the frame of an agent run's report (utils/workflows/OncallReport, cli/oncall/oncall-report; docs/ONCALL.md,
 * "Agent runs in a project"). The project's own texts (its reasons, its sections) are its own. Keys `oncall.<name>`.
 */
export const oncall = {
  'oncall.title': 'On-call',
  'oncall.header': '{title}: {reasons}',
  'oncall.noDecision': "the project's checks left no decision",
  'oncall.reported': "the project's checks report something",
  'oncall.forced': 'a report was asked for this run',
  'oncall.investigationFailed': 'The investigation failed: see the run.',
  'oncall.fallback': "The investigation failed; the project's raw results:",
  'oncall.followUp': 'To continue with the dev worker: Investigate the on-call run {url}',
  'oncall.failureTitle': '🔴 {title}: the run broke',
  'oncall.failureBody': 'The job failed before its report went out: see the run.',
} as const;
