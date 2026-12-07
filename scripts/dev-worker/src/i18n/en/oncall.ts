/** English: the daily on-call report (utils/workflows/OncallReport, cli/oncall/oncall-report). Keys `oncall.<name>`. */
export const oncall = {
  'oncall.header': 'On-call: {reasons}',
  'oncall.checksFailed': 'the project checks failed',
  'oncall.failed': '{count} failed',
  'oncall.flaky': '{count} flaky',
  'oncall.forced': 'run by hand with force_report',
  'oncall.investigationFailed': 'The investigation failed: see the run.',
} as const;
