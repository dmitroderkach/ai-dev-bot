import type { failure as en } from '../en/failure';
import type { SectionOf } from '../types';

/** Polish: the failure lines (core/FailureReporter) and what failed (CriticalFailure.what). */
export const failure: SectionOf<typeof en> = {
  'failure.critical': '⚠️ Nie udało się: {what} ({service})',
  'failure.degraded': '⚠️ Działa z przerwami: {reason} ({service})',
  'failure.saveVoiceSettings': 'zapisać ustawień głosu',
  'failure.saveLanguage': 'zapisać języka czatu',
  'failure.announceSeries': 'wysłać potwierdzenia zadania cyklicznego',
  'failure.fastLaneAnswer': 'odpowiedzieć w szybkiej ścieżce',
  'failure.saveFastLaneSession': 'zapisać sesji szybkiej ścieżki',
  'failure.handOver': 'przekazać zadania workerowi',
  'failure.saveContext': 'zapisać kontekstu w S3',
  'failure.sessionMessage': 'obsłużyć wiadomości sesji Claude',
  'failure.handleMessage': 'obsłużyć wiadomości',
};
