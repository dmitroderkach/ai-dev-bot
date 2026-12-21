/** English: voice: services/VoiceService (speech budget, /voice changes, samples). Keys `voice.<name>`. */
export const voice = {
  'voice.sampleText':
    'Hi! This is the dev worker speaking. The PR is merged, the checks are green, ready to release.',
  'voice.nowModel': 'Now I speak with the model {label}.',
  'voice.nowVoice': 'Now I speak with the voice {name}.',
  'voice.unclear': '[inaudible]',
  'voice.budgetWarning': '🟡 Gemini speech: Google reports {spent} of {budget} spent this month.',
  'voice.budgetStale':
    '🟡 Google has not sent the {budgetName} budget figure for over 48 h{last}: check that the budget is connected to the tts-budget topic, the {subscription} subscription and the Pub/Sub Subscriber role of the service account.',
  'voice.budgetPullFailed':
    '🟡 I cannot read the {budgetName} budget figure from Google{last}: {reason}. Check the {subscription} subscription, the Pub/Sub Subscriber role and the key of the service account. Until then the Gemini speech limit does not see new spending.',
  'voice.budgetStaleLast': ' (last: {spent}, {time})',
  'voice.geminiOff': 'Gemini speech is off (TTS_MONTHLY_BUDGET_USD = 0)',
  'voice.usageNone': 'Gemini: Google has not sent the {budgetName} budget figure yet',
  'voice.usage': 'Gemini this month: {spent} of {budget} (Google, {hours} h ago)',
  'voice.budgetExhausted':
    '🔇 The Gemini speech limit is used up: Google reports {spent} of {budget}. Until the end of the month I answer with the Chirp 3 HD voice.',
  'voice.budgetExhaustedReason': 'the Gemini speech limit for this month is used up',
  'voice.fallback': 'ℹ️ {model} did not speak ({error}), spoken with Chirp 3 HD',
  'voice.sampleFailed': '⚠️ {name}: {error}',
  'voice.modelFailed': '⚠️ The model {label} does not work: {error}',
  'voice.voiceFailed': '⚠️ The voice {name} does not work: {error}',
  'voice.commandUsage': 'ℹ️ /voice auto | on | off | samples | <voice name>',
} as const;
