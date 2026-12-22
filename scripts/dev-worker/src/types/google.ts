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
  /** false: no second attempt after a timeout (the caller has its backups running by then). */
  retryOnTimeout?: boolean;
}

/** The text of the first candidate and why it ended. */
export interface GeminiResult {
  text: string;
  finishReason?: string;
}

/** A Cloud Text-to-Speech request: a Chirp 3 HD voice (`<language code>-Chirp3-HD-<name>`). */
export interface TtsRequest {
  text: string;
  languageCode: string;
  voiceName: string;
}

/** A Gemini TTS request on Vertex AI (generateContent with an audio answer). */
export interface GeminiSpeechRequest {
  /** The model id, e.g. gemini-3.8-flash-tts. */
  model: string;
  /** The transcript, spoken word for word. */
  text: string;
  /** How it is spoken (`speechMetadata.style`). */
  style: string;
  languageCode: string;
  /** A prebuilt voice name (Aoede, Kore, …). */
  voice: string;
  /** The longest timeout the lane allows (its voice deadline); never below GOOGLE.TIMEOUT_MS. */
  maxTimeoutMs?: number;
}

/** The audio of a Gemini TTS answer: the bytes and their MIME type (`audio/wav` by default). */
export interface GeminiAudio {
  data: Buffer;
  mimeType: string;
}

/** A message pulled from a Pub/Sub subscription. */
export interface PubSubMessage {
  ackId: string;
  message: { data?: string; attributes?: Record<string, string>; publishTime?: string };
}
