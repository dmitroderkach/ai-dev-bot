import type { steps as en } from '../en/steps';
import type { SectionOf } from '../types';

/** Polish: the step details of a turn ("🔍 Szczegóły" under the worker's status). */
export const steps: SectionOf<typeof en> = {
  'steps.button': '🔍 Szczegóły',
  'steps.hide': '✖️ Ukryj',
  'steps.header': '🔍 Tura z {time} · kroki {from}–{to} z {total}',
  'steps.headerOne': '🔍 Tura z {time} · krok {from} z {total}',
  'steps.timeout': 'limit czasu {time}',
  'steps.timeoutDefault': 'limit czasu {time} (domyślny)',
  'steps.background': 'w tle',
  'steps.running': '⏳ Nie ma jeszcze wyniku',
  'steps.noResult': '⏹ Tura skończyła się przed wynikiem',
  'steps.agentNoResult': '⏹ Wynik nie przyszedł, dopóki subagent był pokazywany',
  'steps.noOutput': 'Brak wyjścia',
  'steps.outputDropped': 'Wyjście nie zostało zachowane: w tej turze jest go za dużo',
  'steps.cut': '… wycięto znaków: {count} …',
  'steps.gone': 'ℹ️ Szczegóły tej tury nie są już przechowywane',
  'steps.unreadable': 'ℹ️ Nie mogę pokazać szczegółów tej tury: zapisała je inna wersja',
  'steps.readFailed':
    '⚠️ Nie udało się teraz odczytać szczegółów: naciśnij przycisk jeszcze raz za chwilę',
  'steps.document': '🔍 Tura z {time} · kroków: {total}',
};
