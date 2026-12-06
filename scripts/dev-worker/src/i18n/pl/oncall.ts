import type { oncall as en } from '../en/oncall';
import type { SectionOf } from '../types';

/** Polish: the daily on-call report. */
export const oncall: SectionOf<typeof en> = {
  'oncall.header': 'On-call: {reasons}',
  'oncall.checksFailed': 'sprawdzenia projektu nie przeszły',
  'oncall.failed': 'nieudane: {count}',
  'oncall.flaky': 'niestabilne: {count}',
  'oncall.forced': 'uruchomienie ręczne z force_report',
  'oncall.investigationFailed': 'Analiza się nie udała: zob. przebieg.',
};
