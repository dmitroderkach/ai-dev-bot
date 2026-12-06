/** The JSON key of a Google Cloud service account (GOOGLE_TTS_API_KEY when it is JSON). */
export interface ServiceAccountKey {
  client_email: string;
  private_key: string;
  token_uri: string;
  project_id: string;
}

/** An OAuth access token of the service account, with its project. */
export interface GoogleAccessToken {
  token: string;
  project: string;
  expiresAt: number;
}

/** One part of a Gemini request. */
export type GeminiPart = { text: string } | { inlineData: { mimeType: string; data: string } };

/** A Gemini generateContent request. */
export interface GeminiRequest {
  model: string;
  parts: GeminiPart[];
  generationConfig?: Record<string, unknown>;
  timeoutMs: number;
  /** Attempts in all (the caller decides how often an overloaded model is asked again). */
  attempts: number;
}

/** The text of the first candidate and why it ended. */
export interface GeminiResult {
  text: string;
  finishReason?: string;
}

/** A Text-to-Speech request (Chirp 3 HD, or Gemini-TTS with a model name and a style prompt). */
export interface TtsRequest {
  text: string;
  languageCode: string;
  voiceName: string;
  modelName?: string;
  prompt?: string;
  /** Gemini-TTS: the longest timeout the lane allows (its voice deadline); never below GOOGLE.TIMEOUT_MS. */
  maxTimeoutMs?: number;
}

/** A message pulled from a Pub/Sub subscription. */
export interface PubSubMessage {
  ackId: string;
  message: { data?: string; attributes?: Record<string, string>; publishTime?: string };
}
