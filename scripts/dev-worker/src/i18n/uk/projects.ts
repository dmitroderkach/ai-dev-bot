import type { projects as en } from '../en/projects';
import type { SectionOf } from '../types';

/** Ukrainian: the owner's side projects. */
export const projects: SectionOf<typeof en> = {
  'projects.none':
    '📦 Окремих проєктів ще немає. Попроси воркера зробити щось поза цим репозиторієм, і він сам збереже це тут.',
  'projects.header': '📦 <b>Окремі проєкти</b>',
  'projects.deletedHeader': '🗑 Видалені, ще можна повернути:',
  'projects.more': 'Ще не показано: {count}',
  'projects.stateDraft': '📝 чернетка до {date}',
  'projects.stateKept': '📌 збережено назавжди',
  'projects.stateDeleted': '🗑 видалено, можна повернути до {date}',
  'projects.changed': 'змінено {date}',
  'projects.unitKb': 'КБ',
  'projects.unitMb': 'МБ',
  'projects.unitGb': 'ГБ',
  'projects.files': {
    one: '{count} файл, {size}',
    few: '{count} файли, {size}',
    many: '{count} файлів, {size}',
    other: '{count} файлу, {size}',
  },
  'projects.heldBack': '⚠️ Не збережено, понад {limit}: {list}',
  'projects.secretsLeftOut': '🔒 Не збережено, схоже на секрети: {list}',
  'projects.keep': '📌 Зберегти назавжди',
  'projects.archive': '📦 Надіслати архівом',
  'projects.continue': '▶️ Продовжити роботу',
  'projects.delete': '🗑 Видалити',
  'projects.deleteYes': '🗑 Так, видалити',
  'projects.cancel': '✖️ Скасувати',
  'projects.restore': '↩️ Повернути',
  'projects.back': '◀️ Усі проєкти',
  'projects.saveLarge': '💾 Зберегти й великі файли',
  'projects.leaveLarge': '✖️ Не зберігати їх',
  'projects.deleteAsk': 'Видалити цей проєкт? Його можна буде повернути ще {days} днів.',
  'projects.gone': 'ℹ️ Цього проєкту вже немає: /projects',
  'projects.readFailed': '⚠️ Не вдалося дістатися до проєктів: натисни ще раз трохи згодом',
  'projects.archiveTooBig':
    '📦 {title} займає {size}, це забагато для архіву в чаті (до {limit}). Попроси воркера надіслати потрібні файли.',
  'projects.archiveEmpty': '📦 У {title} ще немає збережених файлів',
  'projects.archiveFailed': '⚠️ Не вдалося зробити архів {title}',
  'projects.continueText':
    'Продовжуємо окремий проєкт «{title}» (project open {name}). Відкрий його, прочитай PROJECT.md і коротко скажи, на чому ми зупинилися.',
  'projects.created':
    '📝 Окремий проєкт «{title}» збережено як чернетку до {date} (кожна зміна відсуває дату). Зберегти назавжди: /projects',
  'projects.createdRenamed':
    '📝 Новий окремий проєкт збережено як «{name}»: «{wanted}» це інший проєкт. Чернетка до {date} (кожна зміна відсуває дату). Зберегти назавжди: /projects',
  'projects.expired': {
    one: '🗑 Минув термін {count} чернетки: {list}. Її можна повернути ще {days} днів: /projects',
    few: '🗑 Минув термін {count} чернеток: {list}. Їх можна повернути ще {days} днів: /projects',
    many: '🗑 Минув термін {count} чернеток: {list}. Їх можна повернути ще {days} днів: /projects',
    other: '🗑 Минув термін {count} чернетки: {list}. Їх можна повернути ще {days} днів: /projects',
  },
  'projects.askLimit':
    '📦 Окремий проєкт «{name}» більший за {limit}. Код і дрібні файли збережено, а це ні: {list}. Зберегти і їх?',
  'projects.limitLifted':
    '💾 Великі файли «{title}» підуть із наступним збереженням, доки вони ще є у воркера.',
  'projects.limitKept':
    'ℹ️ Великі файли «{title}» не зберігаємо. Змінити можна будь-коли: /projects',
  'projects.secrets':
    '🔒 Окремий проєкт «{name}»: ці файли схожі на секрети, тому не збережені: {list}',
  'projects.failed':
    '⚠️ Окремий проєкт «{name}» не збережено: {reason}. Наступне збереження спробує ще раз.',
  'projects.noneSaved':
    '⚠️ Окремі проєкти цього запуску не збережено: саме збереження не спрацювало. Наступне спробує ще раз.',
  'projects.notFinished':
    '⚠️ Останні зміни окремих проєктів могли не зберегтися: вивантаження не встигло до зупинки.',
  'projects.reasonContinue': 'Продовжити окремий проєкт {name}',
};
