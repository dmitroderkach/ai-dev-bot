import type { chat as en } from '../en/chat';
import type { SectionOf } from '../types';

/**
 * Polish: the shared chat services and formatting (services/chat/Chat, Interactions, IncomingAssembler, TaintGate,
 * VoiceReplies; clients/telegram/TelegramClient; utils/telegram/TelegramFormat, OwnerErrorText, ClaudeMessages).
 */
export const chat: SectionOf<typeof en> = {
  'chat.emptyAnswer': '(pusta odpowiedź)',
  'chat.giveUpCancelled': '⌛ Anulowano',
  'chat.giveUpTimeout': '⌛ Brak odpowiedzi przez {minutes} min',
  'chat.writeAnswer': '✏️ <i>Napisz odpowiedź tekstem</i>',
  'chat.allowedForSession': '♾ <b>Dozwolone do końca sesji</b>',
  'chat.allowed': '✅ <b>Dozwolone</b>',
  'chat.declinedWith': '❌ <b>Odrzucono:</b> {answer}',
  'chat.declined': '❌ <b>Odrzucono</b>',
  'chat.questionStale': 'ℹ️ To pytanie jest już nieaktualne',
  'chat.taintQuestion':
    'W tej turze przeczytano niezweryfikowany tekst ({sources}). Wykonać akcję: {action}?',
  'chat.taintHeader': 'Potwierdzenie',
  'chat.taintYes': 'Tak',
  'chat.taintYesAbout': 'Wykonaj',
  'chat.taintNo': 'Nie',
  'chat.taintNoAbout': 'Nie wykonuj',
  'chat.voiceReplyFailed': '⚠️ Nie udało się nagrać odpowiedzi głosowej: {error}',
  'chat.transcribing': '🎙 Rozpoznaję nagranie…',
  'chat.photoDownloadFailed':
    '⚠️ Nie udało się pobrać zdjęcia z Telegrama ({reason}): wyślij je jeszcze raz',
  'chat.fileDownloadFailed':
    '⚠️ Nie udało się pobrać pliku z Telegrama ({reason}): wyślij go jeszcze raz',
  'chat.transcribed': '🎙 Rozpoznałem: „{text}”',
  'chat.noSpeech': '🎙 W nagraniu nie znalazłem mowy',
  'chat.fileNotPlain': '⚠️ {name}: to nie zwykły plik (link lub urządzenie), nie wysyłam',
  'chat.fileTooBig': '⚠️ {name}: {size} MB, więcej niż limit Telegrama (50 MB)',
  'chat.fileSendFailed': '⚠️ Nie udało się wysłać {name}: {error}',
  'chat.telegramError': 'błąd Telegrama',
  'chat.apiOverloaded': '🌩 Claude jest teraz przeciążony (529). Spróbuj za kilka minut.',
  'chat.apiAuthentication':
    '🔑 Claude nie przyjmuje tokenu (błąd uwierzytelniania). Być może wygasł claude_code_oauth_token w sekrecie {project}-oncall: odnów go przez claude setup-token.',
  'chat.apiContextFull': '📚 Kontekst jest pełny: skompresuj go przez /compact i powtórz.',
  'chat.apiRateLimited': '⏳ Za dużo zapytań do Claude w krótkim czasie. Spróbuj za minutę.',
  'chat.apiServerError': '🌩 Awaria po stronie Anthropic (5xx). Zwykle mija w ciągu kilku minut.',
  'chat.apiNetwork': '📡 Zerwane połączenie z Claude lub przekroczony czas.',
  'chat.reasonTimeout': 'nie odpowiedziało na czas',
  'chat.reasonNetwork': 'zerwane połączenie',
  'chat.reasonRateLimit': 'za dużo zapytań, limit',
  'chat.reasonOverloaded': 'usługa przeciążona',
  'chat.reasonUnavailable': 'usługa chwilowo niedostępna',
  'chat.reasonAccessDenied': 'brak dostępu',
  'chat.reasonNotFound': 'nie znaleziono',
  'chat.reasonDiskFull': 'skończyło się miejsce na dysku',
  'chat.reasonContextFull': 'kontekst jest pełny: skompresuj go przez /compact',
  'chat.reasonUnknown': 'błąd wewnętrzny',
  'chat.reasonWithDetails': '{reason} (szczegóły w logach)',
  'chat.planTitle': 'Plan',
};
