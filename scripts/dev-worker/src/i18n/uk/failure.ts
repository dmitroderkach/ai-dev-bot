import type { failure as en } from '../en/failure';
import type { SectionOf } from '../types';

/** Ukrainian: the failure lines (core/FailureReporter) and what failed (CriticalFailure.what). */
export const failure: SectionOf<typeof en> = {
  'failure.critical': '⚠️ Не вдалося: {what} ({service})',
  'failure.degraded': '⚠️ Працює з перебоями: {reason} ({service})',
  'failure.saveVoiceSettings': 'зберегти налаштування голосу',
  'failure.saveLanguage': 'зберегти мову чату',
  'failure.announceSeries': 'надіслати підтвердження регулярної задачі',
  'failure.fastLaneAnswer': 'відповісти в швидкій смузі',
  'failure.saveFastLaneSession': 'зберегти сесію швидкої смуги',
  'failure.handOver': 'передати задачу робочому воркеру',
  'failure.limitContinuation': 'продовжити задачу, яку перервав ліміт Claude',
  'failure.saveContext': 'зберегти контекст у S3',
  'failure.sessionMessage': 'обробити повідомлення сесії Claude',
  'failure.handleMessage': 'обробити повідомлення',
  'failure.answer': 'надіслати відповідь',
  'failure.telegramOutage':
    '⚠️ Telegram був недоступний близько {minutes} хв (збоїв за цей час: {count}); причина в Telegram, не в Claude.',
  'failure.telegramHeld': ' Відповіді, яких він не прийняв, — нижче ({count}).',
  'failure.telegramDropped': ' Старіші відповіді не збережено (забагато): {count}.',
};
