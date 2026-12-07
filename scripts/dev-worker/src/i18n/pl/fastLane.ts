import type { fastLane as en } from '../en/fastLane';
import type { SectionOf } from '../types';

/** Polish: the fast lane (lanes/fast-lane). */
export const fastLane: SectionOf<typeof en> = {
  'fastLane.transcribeFailed':
    '🎙 Nie udało się rozpoznać nagrania tutaj: przekazuję wiadomość workerowi',
  'fastLane.voiceMessageReason': 'wiadomość głosowa',
  'fastLane.workerStartFailed': '⚠️ Nie udało się uruchomić workera: wyślij /up',
  'fastLane.answerFailed': '⚠️ Szybka ścieżka nie zdołała odpowiedzieć (zob. logi)',
  'fastLane.compactNoSession':
    '🗜 Lambda: nie ma teraz żywej sesji, nie ma czego kompresować; następna zacznie się od zapisanej',
  'fastLane.compactBusy': '⏳ Lambda właśnie odpowiada: /compact po odpowiedzi',
  'fastLane.limitContinuationReason': 'kontynuować zadanie przerwane przez limit Claude',
  'fastLane.stopReason': 'zatrzymać bieżące zadanie',
  'fastLane.unavailable': '⚠️ Szybka ścieżka niedostępna: przekazuję wiadomość workerowi',
  'fastLane.attachmentMessage': 'wiadomość z załącznikiem',
  'fastLane.githubTokenExpired':
    '🔑 Token GitHub szybkiej ścieżki (github_read_token w sekrecie on-call) już nie działa: odnów go, inaczej nie przeczyta PR, kodu ani logów CI.',
  'fastLane.githubTokenExpires': {
    one: '🔑 Token GitHub szybkiej ścieżki (github_read_token w sekrecie on-call) wygasa {when} (za {count} dzień): odnów go z wyprzedzeniem.',
    few: '🔑 Token GitHub szybkiej ścieżki (github_read_token w sekrecie on-call) wygasa {when} (za {count} dni): odnów go z wyprzedzeniem.',
    many: '🔑 Token GitHub szybkiej ścieżki (github_read_token w sekrecie on-call) wygasa {when} (za {count} dni): odnów go z wyprzedzeniem.',
    other:
      '🔑 Token GitHub szybkiej ścieżki (github_read_token w sekrecie on-call) wygasa {when} (za {count} dnia): odnów go z wyprzedzeniem.',
  },
  'fastLane.reminderAction': 'przypomnienie {when}: {text}',
  'fastLane.stopAction': 'zatrzymać bieżące zadanie workera ({reason})',
  'fastLane.handOverAction': 'przekazać workerowi: {task}',
};
