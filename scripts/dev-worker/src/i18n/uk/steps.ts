import type { steps as en } from '../en/steps';
import type { SectionOf } from '../types';

/** Ukrainian: the step details of a turn ("🔍 Деталі" under the worker's status). */
export const steps: SectionOf<typeof en> = {
  'steps.button': '🔍 Деталі',
  'steps.hide': '✖️ Сховати',
  'steps.header': '🔍 Хід о {time} · кроки {from}–{to} з {total}',
  'steps.headerOne': '🔍 Хід о {time} · крок {from} з {total}',
  'steps.timeout': 'таймаут {time}',
  'steps.timeoutDefault': 'таймаут {time} (типовий)',
  'steps.background': 'у фоні',
  'steps.running': '⏳ Результату ще немає',
  'steps.noResult': '⏹ Хід завершився раніше, ніж прийшов результат',
  'steps.agentNoResult': '⏹ Результат не прийшов, доки субагента було показано',
  'steps.noOutput': 'Без виводу',
  'steps.outputDropped': 'Вивід не збережено: у цьому ході його забагато',
  'steps.cut': '… вирізано символів: {count} …',
  'steps.gone': 'ℹ️ Деталі цього ходу вже не зберігаються',
  'steps.unreadable': 'ℹ️ Не можу показати деталі цього ходу: їх зберегла інша версія',
  'steps.readFailed': '⚠️ Не вдалося прочитати деталі: натисни кнопку ще раз трохи згодом',
  'steps.document': '🔍 Хід о {time} · кроків: {total}',
};
