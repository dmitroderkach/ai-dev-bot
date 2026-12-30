import type { projects as en } from '../en/projects';
import type { SectionOf } from '../types';

/** Polish: the owner's side projects. */
export const projects: SectionOf<typeof en> = {
  'projects.none':
    '📦 Nie ma jeszcze osobnych projektów. Poproś workera o coś poza tym repozytorium, a sam to tutaj zapisze.',
  'projects.header': '📦 <b>Osobne projekty</b>',
  'projects.deletedHeader': '🗑 Usunięte, można jeszcze przywrócić:',
  'projects.more': 'Nie pokazano jeszcze: {count}',
  'projects.stateDraft': '📝 szkic do {date}',
  'projects.stateKept': '📌 zapisany na stałe',
  'projects.stateDeleted': '🗑 usunięty, można przywrócić do {date}',
  'projects.changed': 'zmieniony {date}',
  'projects.unitKb': 'KB',
  'projects.unitMb': 'MB',
  'projects.unitGb': 'GB',
  'projects.files': {
    one: '{count} plik, {size}',
    few: '{count} pliki, {size}',
    many: '{count} plików, {size}',
    other: '{count} pliku, {size}',
  },
  'projects.heldBack': '⚠️ Niezapisane, ponad {limit}: {list}',
  'projects.secretsLeftOut': '🔒 Niezapisane, wyglądają na sekrety: {list}',
  'projects.keep': '📌 Zapisz na stałe',
  'projects.archive': '📦 Wyślij jako archiwum',
  'projects.continue': '▶️ Kontynuuj pracę',
  'projects.delete': '🗑 Usuń',
  'projects.deleteYes': '🗑 Tak, usuń',
  'projects.cancel': '✖️ Anuluj',
  'projects.restore': '↩️ Przywróć',
  'projects.back': '◀️ Wszystkie projekty',
  'projects.saveLarge': '💾 Zapisz też duże pliki',
  'projects.leaveLarge': '✖️ Nie zapisuj ich',
  'projects.deleteAsk': 'Usunąć ten projekt? Będzie można go przywrócić jeszcze przez {days} dni.',
  'projects.gone': 'ℹ️ Tego projektu już nie ma: /projects',
  'projects.readFailed': '⚠️ Nie udało się odczytać projektów: naciśnij ponownie za chwilę',
  'projects.archiveTooBig':
    '📦 {title} ma {size}, to za dużo na archiwum na czacie (do {limit}). Poproś workera o potrzebne pliki.',
  'projects.archiveEmpty': '📦 {title} nie ma jeszcze zapisanych plików',
  'projects.archiveFailed': '⚠️ Nie udało się utworzyć archiwum {title}',
  'projects.continueText':
    'Kontynuujemy osobny projekt „{title}” (project open {name}). Otwórz go, przeczytaj PROJECT.md i powiedz krótko, na czym stanęliśmy.',
  'projects.created':
    '📝 Osobny projekt „{title}” zapisano jako szkic do {date} (każda zmiana przesuwa datę). Zapisz na stałe: /projects',
  'projects.createdRenamed':
    '📝 Nowy osobny projekt zapisano jako „{name}”: „{wanted}” to inny projekt. Szkic do {date} (każda zmiana przesuwa datę). Zapisz na stałe: /projects',
  'projects.expired': {
    one: '🗑 Minął termin {count} szkicu: {list}. Można go przywrócić jeszcze przez {days} dni: /projects',
    few: '🗑 Minął termin {count} szkiców: {list}. Można je przywrócić jeszcze przez {days} dni: /projects',
    many: '🗑 Minął termin {count} szkiców: {list}. Można je przywrócić jeszcze przez {days} dni: /projects',
    other:
      '🗑 Minął termin {count} szkicu: {list}. Można je przywrócić jeszcze przez {days} dni: /projects',
  },
  'projects.askLimit':
    '📦 Osobny projekt „{name}” przekracza {limit}. Kod i małe pliki są zapisane, to nie: {list}. Zapisać także to?',
  'projects.limitLifted':
    '💾 Duże pliki „{title}” trafią do następnego zapisu, dopóki worker je jeszcze ma.',
  'projects.limitKept':
    'ℹ️ Duże pliki „{title}” zostają poza zapisem. Możesz to zmienić w każdej chwili: /projects',
  'projects.secrets':
    '🔒 Osobny projekt „{name}”: te pliki wyglądają na sekrety i nie są zapisane: {list}',
  'projects.failed':
    '⚠️ Osobny projekt „{name}” nie został zapisany: {reason}. Następny zapis spróbuje ponownie.',
  'projects.noneSaved':
    '⚠️ Osobne projekty z tego uruchomienia nie są zapisane: sam zapis się nie udał. Następny spróbuje ponownie.',
  'projects.notFinished':
    '⚠️ Ostatnie zmiany osobnych projektów mogły się nie zapisać: wysyłanie nie skończyło się przed zatrzymaniem.',
  'projects.reasonContinue': 'Kontynuuj osobny projekt {name}',
};
