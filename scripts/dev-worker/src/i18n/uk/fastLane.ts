import type { fastLane as en } from '../en/fastLane';
import type { SectionOf } from '../types';

/** Ukrainian: the fast lane (lanes/fast-lane). */
export const fastLane: SectionOf<typeof en> = {
  'fastLane.transcribeFailed': '🎙 Не вдалося розпізнати тут: передаю повідомлення робочому воркеру',
  'fastLane.voiceMessageReason': 'голосове повідомлення',
  'fastLane.workerStartFailed': '⚠️ Не вдалося підняти воркер: надішли /up',
  'fastLane.answerFailed': '⚠️ Швидка смуга не змогла відповісти (див. логи)',
  'fastLane.compactNoSession':
    '🗜 Лямбда: живої сесії зараз немає, стискати нічого; наступна почнеться зі збереженої',
  'fastLane.compactBusy': '⏳ Лямбда зараз відповідає: /compact — після відповіді',
  'fastLane.limitContinuationReason': 'продовжити задачу, яку перервав ліміт Claude',
  'fastLane.stopReason': 'зупинити поточну задачу',
  'fastLane.unavailable': '⚠️ Швидка смуга недоступна: передаю повідомлення робочому воркеру',
  'fastLane.attachmentMessage': 'повідомлення з вкладенням',
  'fastLane.githubTokenExpired':
    '🔑 Токен GitHub швидкої смуги (github_read_token у секреті on-call) більше не працює: онови його, інакше вона не читає PR, код і логи CI.',
  'fastLane.githubTokenExpires': {
    one: '🔑 Токен GitHub швидкої смуги (github_read_token у секреті on-call) спливає {when} (за {count} дн.): онови його заздалегідь.',
    few: '🔑 Токен GitHub швидкої смуги (github_read_token у секреті on-call) спливає {when} (за {count} дн.): онови його заздалегідь.',
    many: '🔑 Токен GitHub швидкої смуги (github_read_token у секреті on-call) спливає {when} (за {count} дн.): онови його заздалегідь.',
    other:
      '🔑 Токен GitHub швидкої смуги (github_read_token у секреті on-call) спливає {when} (за {count} дн.): онови його заздалегідь.',
  },
  'fastLane.reminderAction': 'нагадування {when}: {text}',
  'fastLane.stopAction': 'зупинити поточну задачу воркера ({reason})',
  'fastLane.handOverAction': 'передати воркеру: {task}',
};
