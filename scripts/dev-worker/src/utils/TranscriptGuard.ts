/**
 * Guards for speech-to-text output (Gemini): a bound on the output tokens from the audio's length, and a check for a
 * runaway transcript (the model looping on one phrase or writing its own reasoning instead of the words), which the
 * voice service treats as a failure so the AWS Transcribe fallback runs instead.
 */

/** Output token bound: 10 per second of audio + 256, at most the model's own output limit. */
const TOKENS_PER_SECOND = 10;
const TOKENS_BASE = 256;
export const MODEL_OUTPUT_TOKENS_MAX = 65536;

/** Request timeout: 20 s + 1 s for every 10 s of audio, at most TIMEOUT_MAX_MS. */
const TIMEOUT_BASE_MS = 20000;
const TIMEOUT_MS_PER_10_SECONDS = 1000;
const TEN_SECONDS = 10;
export const TIMEOUT_MAX_MS = 120000;

/** Telegram voice messages are OGG/Opus at roughly 2–4 KB per second; a low guess gives generous bounds. */
const BYTES_PER_SECOND_LOW = 1500;

/** The audio's length as known: Telegram's duration, or the file size. */
export interface AudioLength {
  seconds?: number | null;
  bytes?: number | null;
}

/** Seconds of audio: Telegram's duration when known, else estimated from the file size; null when neither is. */
export function audioSeconds({ seconds, bytes }: AudioLength = {}): number | null {
  if (Number(seconds) > 0) return Number(seconds);
  if (Number(bytes) > 0) return Number(bytes) / BYTES_PER_SECOND_LOW;
  return null;
}

/** maxOutputTokens for a transcript of this audio. */
export function transcriptTokenBudget(audio: AudioLength = {}): number {
  const length = audioSeconds(audio);
  if (length === null) return MODEL_OUTPUT_TOKENS_MAX;
  return Math.min(MODEL_OUTPUT_TOKENS_MAX, Math.ceil(length * TOKENS_PER_SECOND) + TOKENS_BASE);
}

/** The Gemini request's timeout (ms) for this audio. */
export function transcriptTimeoutMs(audio: AudioLength = {}): number {
  const length = audioSeconds(audio);
  if (length === null) return TIMEOUT_MAX_MS;
  return Math.min(
    TIMEOUT_MAX_MS,
    TIMEOUT_BASE_MS + Math.ceil(length / TEN_SECONDS) * TIMEOUT_MS_PER_10_SECONDS
  );
}

/** English meta-text a transcript of the owner's speech never contains (the model talking about the audio). */
const META_TEXT = [
  /\bwait,\s*let'?s\b/i,
  /\blet'?s listen\b/i,
  /\b(?:listen|listening) (?:to|again)\b.*\b(?:beginning|audio|recording)\b/i,
  /\bthe (?:speaker|audio|recording) (?:says|said|is saying)\b/i,
  /\bor "[^"]{1,80}"\?/i,
];

/**
 * Consecutive Latin-script words that make a run of English prose (terms such as "PR" stay short): checked only for a
 * chat language not written in Latin script (in English such a run is ordinary speech).
 */
const LATIN_RUN = 10;
/** n-gram size, how often one n-gram may repeat, and the share of the words repeated n-grams may cover. */
const NGRAM = 3;
const NGRAM_MAX_REPEATS = 12;
const NGRAM_MAX_SHARE = 0.4;
/** Below this many words repetition is left alone (a short "yes, yes, yes" is real speech). */
const MIN_WORDS_FOR_REPEATS = 60;

/**
 * Why a transcript looks degenerate (a short reason for the log), or null when it looks like speech. `finishReason` is
 * Gemini's (`MAX_TOKENS`: it ran into the bound, so the end is a loop or cut off); `latinScript`: the chat language is
 * written in Latin script (no check for runs of English words).
 */
export function degenerateTranscript(
  text: unknown,
  finishReason?: string,
  { latinScript = false }: { latinScript?: boolean } = {}
): string | null {
  if (finishReason === 'MAX_TOKENS') return 'hit the output token bound';
  const value = String(text ?? '');
  for (const pattern of META_TEXT) {
    if (pattern.test(value)) return `meta-text (${pattern.source})`;
  }
  const words = value.toLowerCase().match(/[\p{L}\p{N}'’-]+/gu) ?? [];
  let latinRun = 0;
  for (const word of words) {
    latinRun = !latinScript && /^[a-z'’-]+$/.test(word) ? latinRun + 1 : 0;
    if (latinRun >= LATIN_RUN) return `a run of ${LATIN_RUN}+ English words`;
  }
  if (words.length < MIN_WORDS_FOR_REPEATS) return null;
  const counts = new Map<string, number>();
  for (let i = 0; i + NGRAM <= words.length; i++) {
    const gram = words.slice(i, i + NGRAM).join(' ');
    counts.set(gram, (counts.get(gram) ?? 0) + 1);
  }
  let top = 0;
  let topGram = '';
  for (const [gram, count] of counts) {
    if (count > top) [top, topGram] = [count, gram];
  }
  if (top > NGRAM_MAX_REPEATS && (top * NGRAM) / words.length > NGRAM_MAX_SHARE)
    return `"${topGram}" repeated ${top} times`;
  return null;
}
