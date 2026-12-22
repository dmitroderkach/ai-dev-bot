import type { voice as en } from '../en/voice';
import type { SectionOf } from '../types';

/** Polish: voice: services/VoiceService (speech budget, /voice changes, samples). */
export const voice: SectionOf<typeof en> = {
  'voice.sampleText':
    'Cześć! To głos dev-workera. PR zmergowany, sprawdzenia zielone, można wydawać.',
  'voice.nowModel': 'Teraz mówię modelem {label}.',
  'voice.nowVoice': 'Teraz mówię głosem {name}.',
  'voice.unclear': '[niewyraźnie]',
  'voice.budgetWarning': '🟡 Głos Gemini: według Google w tym miesiącu wydano {spent} z {budget}.',
  'voice.budgetStale':
    '🟡 Google nie przysyła kwoty budżetu {budgetName} od ponad 48 godz.{last}: sprawdź, czy budżet jest podłączony do tematu tts-budget, subskrypcję {subscription} i rolę Pub/Sub Subscriber dla konta usługi.',
  'voice.budgetPullFailed':
    '🟡 Nie mogę odczytać kwoty budżetu {budgetName} z Google{last}: {reason}. Sprawdź subskrypcję {subscription}, rolę Pub/Sub Subscriber i klucz konta usługi. Do tego czasu limit głosu Gemini nie widzi nowych wydatków.',
  'voice.budgetStaleLast': ' (ostatnia: {spent}, {time})',
  'voice.geminiOff': 'Głos Gemini wyłączony (TTS_MONTHLY_BUDGET_USD = 0)',
  'voice.usageNone': 'Gemini: Google jeszcze nie przysłał kwoty budżetu {budgetName}',
  'voice.usage': 'Gemini w tym miesiącu: {spent} z {budget} (Google, {hours} godz. temu)',
  'voice.budgetExhausted':
    '🔇 Limit głosu Gemini wyczerpany: według Google {spent} z {budget}. Do końca miesiąca odpowiadam głosem Chirp 3 HD.',
  'voice.budgetExhaustedReason': 'limit głosu Gemini na ten miesiąc wyczerpany',
  'voice.fallback': 'ℹ️ {model} nie nagrał ({error}), nagrano Chirp 3 HD',
  'voice.sampleFailed': '⚠️ {name}: {error}',
  'voice.modelFailed': '⚠️ Model {label} nie działa: {error}',
  'voice.voiceFailed': '⚠️ Głos {name} nie działa: {error}',
  'voice.commandUsage': 'ℹ️ /voice auto | on | off | samples | <nazwa głosu>',
};
