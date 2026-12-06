import type { oncall as en } from '../en/oncall';
import type { SectionOf } from '../types';

/** Ukrainian: the daily on-call report. */
export const oncall: SectionOf<typeof en> = {
  'oncall.header': 'On-call: {reasons}',
  'oncall.checksFailed': 'перевірки проєкту впали',
  'oncall.failed': '{count} впали',
  'oncall.flaky': '{count} флейкі',
  'oncall.forced': 'запуск вручну з force_report',
  'oncall.investigationFailed': 'Розслідування не вдалося: див. прогін.',
};
