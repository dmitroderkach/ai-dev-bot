/** Google Cloud endpoints and auth (GoogleAuth, GeminiSpeechClient, TtsClient, PubSubClient). */
export const GOOGLE = {
  SCOPE: 'https://www.googleapis.com/auth/cloud-platform',
  TOKEN_LIFETIME_S: 3600,
  /** A cached token is renewed this long before it expires. */
  TOKEN_REFRESH_MARGIN_MS: 60_000,
  TTS_URL: 'https://texttospeech.googleapis.com/v1/text:synthesize',
  VERTEX_BASE: 'https://aiplatform.googleapis.com/v1',
  PUBSUB_BASE: 'https://pubsub.googleapis.com/v1',
  /** Text-to-Speech and Pub/Sub calls; a transcript sets its own timeout (from the audio's length). */
  TIMEOUT_MS: 30_000,
  /**
   * Gemini-TTS generates about real time (~15 characters of speech a second; before 1.0.0 the call had no timeout and
   * such syntheses succeeded): its synthesize timeout is this base plus TTS_GEMINI_MS_PER_CHAR per character (1,800
   * characters: 138 s), at most TTS_GEMINI_TIMEOUT_MAX_MS (and within the lane's voice deadline); Chirp 3 HD keeps
   * TIMEOUT_MS. A synthesize call is never retried after a timeout (the fallback comes sooner).
   */
  TTS_GEMINI_TIMEOUT_BASE_MS: 30_000,
  TTS_GEMINI_MS_PER_CHAR: 60,
  TTS_GEMINI_TIMEOUT_MAX_MS: 180_000,
  /**
   * The Pub/Sub pull subscription of the Gemini speech budget (an id in the service account's project) when
   * TTS_BUDGET_SUBSCRIPTION is unset, empty or not a valid id (module input dev_worker_tts_budget_subscription).
   */
  BUDGET_SUBSCRIPTION_DEFAULT: 'tts-budget-worker',
  /** Pub/Sub's rules for a subscription id: 3-255 characters, a letter first, not starting with "goog". */
  BUDGET_SUBSCRIPTION_PATTERN: /^(?!goog)[A-Za-z][A-Za-z0-9._~+%-]{2,254}$/,
} as const;
