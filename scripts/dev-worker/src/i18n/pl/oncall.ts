import type { oncall as en } from '../en/oncall';
import type { SectionOf } from '../types';

/** Polish: the frame of an agent run's report. */
export const oncall: SectionOf<typeof en> = {
  'oncall.title': 'Dyżur',
  'oncall.header': '{title}: {reasons}',
  'oncall.noDecision': 'sprawdzenia projektu nie zostawiły decyzji',
  'oncall.reported': 'sprawdzenia projektu coś zgłaszają',
  'oncall.forced': 'raport zamówiony dla tego przebiegu',
  'oncall.investigationFailed': 'Analiza się nie udała: zob. przebieg.',
  'oncall.fallback': 'Analiza się nie udała; surowe wyniki projektu:',
  'oncall.followUp': 'Aby kontynuować z dev workerem: Przeanalizuj przebieg dyżuru {url}',
  'oncall.failureTitle': '🔴 {title}: przebieg się zepsuł',
  'oncall.failureBody': 'Zadanie nie powiodło się przed wysłaniem raportu: zob. przebieg.',
};
