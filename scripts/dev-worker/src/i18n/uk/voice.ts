import type { voice as en } from '../en/voice';
import type { SectionOf } from '../types';

/** Ukrainian: voice: services/VoiceService (speech budget, /voice changes, samples). */
export const voice: SectionOf<typeof en> = {
  'voice.sampleText':
    'Привіт! Це голос дев-воркера. PR змерджено, перевірки зелені, можна релізити.',
  'voice.nowModel': 'Тепер я говорю моделлю {label}.',
  'voice.nowVoice': 'Тепер я говорю голосом {name}.',
  'voice.unclear': '[нерозбірливо]',
  'voice.budgetWarning':
    '🟡 Gemini-озвучка: за даними Google витрачено {spent} з {budget} цього місяця.',
  'voice.budgetStale':
    '🟡 Google не надсилає суму бюджету {budgetName} понад 48 год{last}: перевір, що бюджет підключено до топіка tts-budget, підписку {subscription} і роль Pub/Sub Subscriber для сервісного акаунта.{error}',
  'voice.budgetStaleLast': ' (остання: {spent}, {time})',
  'voice.geminiOff': 'Gemini-озвучку вимкнено (TTS_MONTHLY_BUDGET_USD = 0)',
  'voice.usageNone': 'Gemini: Google ще не надіслав суму бюджету {budgetName}',
  'voice.usage': 'Gemini цього місяця: {spent} з {budget} (Google, {hours} год тому)',
  'voice.budgetExhausted':
    '🔇 Ліміт Gemini-озвучки вичерпано: за даними Google {spent} з {budget}. До кінця місяця відповідаю голосом Chirp 3 HD.',
  'voice.budgetExhaustedReason': 'ліміт Gemini-озвучки на цей місяць вичерпано',
  'voice.fallback': 'ℹ️ {model} не озвучив ({error}), озвучено Chirp 3 HD',
  'voice.sampleFailed': '⚠️ {name}: {error}',
  'voice.modelFailed': '⚠️ Модель {label} не працює: {error}',
  'voice.voiceFailed': '⚠️ Голос {name} не працює: {error}',
  'voice.commandUsage': 'ℹ️ /voice auto | on | off | samples | <імʼя голосу>',
};
