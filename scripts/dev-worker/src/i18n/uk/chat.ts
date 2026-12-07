import type { chat as en } from '../en/chat';
import type { SectionOf } from '../types';

/**
 * Ukrainian: the shared chat services and formatting (services/chat/Chat, Interactions, IncomingAssembler, TaintGate,
 * VoiceReplies; clients/telegram/TelegramClient; utils/telegram/TelegramFormat, OwnerErrorText, ClaudeMessages).
 */
export const chat: SectionOf<typeof en> = {
  'chat.emptyAnswer': '(порожня відповідь)',
  'chat.giveUpCancelled': '⌛ Скасовано',
  'chat.giveUpTimeout': '⌛ Без відповіді {minutes} хв',
  'chat.writeAnswer': '✏️ <i>Напиши відповідь текстом</i>',
  'chat.allowedForSession': '♾ <b>Дозволено до кінця сесії</b>',
  'chat.allowed': '✅ <b>Дозволено</b>',
  'chat.declinedWith': '❌ <b>Відхилено:</b> {answer}',
  'chat.declined': '❌ <b>Відхилено</b>',
  'chat.questionStale': 'ℹ️ Це питання вже неактуальне',
  'chat.taintQuestion': 'Цей хід прочитав неперевірений текст ({sources}). Виконати дію: {action}?',
  'chat.taintHeader': 'Підтвердження',
  'chat.taintYes': 'Так',
  'chat.taintYesAbout': 'Виконати',
  'chat.taintNo': 'Ні',
  'chat.taintNoAbout': 'Не виконувати',
  'chat.voiceReplyFailed': '⚠️ Голосову відповідь не вдалося озвучити: {error}',
  'chat.transcribing': '🎙 Розпізнаю аудіо…',
  'chat.photoDownloadFailed':
    '⚠️ Не вдалося завантажити фото з Telegram ({reason}): надішли його ще раз',
  'chat.fileDownloadFailed':
    '⚠️ Не вдалося завантажити файл з Telegram ({reason}): надішли його ще раз',
  'chat.transcribed': '🎙 Розпізнав: «{text}»',
  'chat.noSpeech': '🎙 У аудіо не знайшов мови',
  'chat.fileNotPlain': '⚠️ {name}: не звичайний файл (посилання чи пристрій), не надсилаю',
  'chat.fileTooBig': '⚠️ {name}: {size} МБ, більше ліміту Telegram (50 МБ)',
  'chat.fileSendFailed': '⚠️ Не вдалося надіслати {name}: {error}',
  'chat.telegramError': 'помилка Telegram',
  'chat.apiOverloaded': '🌩 Claude зараз перевантажений (529). Спробуй за кілька хвилин.',
  'chat.apiAuthentication':
    '🔑 Claude не приймає токен (помилка автентифікації). Можливо, протермінований claude_code_oauth_token у секреті {project}-oncall: онови його через claude setup-token.',
  'chat.apiContextFull': '📚 Контекст переповнений: стисни його через /compact і повтори.',
  'chat.apiRateLimited': '⏳ Забагато запитів до Claude за короткий час. Спробуй за хвилину.',
  'chat.apiServerError': '🌩 Збій на боці Anthropic (5xx). Зазвичай минає за кілька хвилин.',
  'chat.apiNetwork': "📡 Обрив зв'язку з Claude або таймаут.",
  'chat.reasonTimeout': 'не відповіло вчасно',
  'chat.reasonNetwork': "обрив зв'язку",
  'chat.reasonRateLimit': 'забагато запитів, ліміт',
  'chat.reasonOverloaded': 'сервіс перевантажений',
  'chat.reasonUnavailable': 'сервіс тимчасово недоступний',
  'chat.reasonAccessDenied': 'немає доступу',
  'chat.reasonNotFound': 'не знайдено',
  'chat.reasonDiskFull': 'закінчилось місце на диску',
  'chat.reasonContextFull': 'контекст переповнений: стисни його через /compact',
  'chat.reasonUnknown': 'внутрішня помилка',
  'chat.reasonWithDetails': '{reason} (деталі в логах)',
  'chat.planTitle': 'План',
};
