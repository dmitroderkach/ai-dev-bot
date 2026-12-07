import type { oncall as en } from '../en/oncall';
import type { SectionOf } from '../types';

/** Ukrainian: the frame of an agent run's report. */
export const oncall: SectionOf<typeof en> = {
  'oncall.title': 'Онкол',
  'oncall.header': '{title}: {reasons}',
  'oncall.noDecision': 'перевірки проєкту не залишили рішення',
  'oncall.reported': 'перевірки проєкту щось знайшли',
  'oncall.forced': 'звіт попросили для цього прогону',
  'oncall.investigationFailed': 'Розслідування не вдалося: див. прогін.',
  'oncall.fallback': 'Розслідування не вдалося; сирі результати проєкту:',
  'oncall.followUp': 'Щоб продовжити з дев-воркером: Розбери онкол-прогін {url}',
  'oncall.failureTitle': '🔴 {title}: прогін зламався',
  'oncall.failureBody': 'Джоба впала до того, як звіт пішов: див. прогін.',
};
