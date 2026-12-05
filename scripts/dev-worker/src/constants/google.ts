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
} as const;
