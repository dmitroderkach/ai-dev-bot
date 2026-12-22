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

/**
 * How long Gemini has a transcript to itself before the backups start next to it: over 8 days (55 voice messages,
 * 2026-12-22) 90% were answered within 3.8 s, the slowest good one after 6.7 s, and 4 hung to their timeout.
 */
const HEDGE_BASE_MS = 4000;
const HEDGE_MS_PER_SECOND = 25;
const HEDGE_MAX_MS = 15_000;

/** The wait (ms) before the backups of a transcript of this audio start. */
export function transcriptHedgeMs(audio: AudioLength = {}): number {
  const length = audioSeconds(audio) ?? Infinity;
  return Math.min(HEDGE_MAX_MS, HEDGE_BASE_MS + Math.ceil(length * HEDGE_MS_PER_SECOND));
}

/**
 * English meta-text a transcript of the owner's speech never contains (the model talking about the audio or reasoning
 * about it). Specific phrases only: the owner may speak English in any chat language, so English prose as such is
 * speech (a rule that took 10+ English words in a row for a runaway threw correct English transcripts away).
 */
/**
 * The most text a second of speech can hold (fast speech is ~15-20 characters a second) and a slack for short
 * messages: a transcript longer than that is not the audio (the model answered or continued it).
 */
const CHARS_PER_SECOND_MAX = 30;
const CHARS_SLACK = 60;

const META_TEXT = [
  /\bwait,\s*let'?s\b/i,
  /\blet'?s listen\b/i,
  /\blet me (?:re-?listen|listen (?:to|again)|transcribe)\b/i,
  /\b(?:listen|listening) (?:to|again)\b.*\b(?:beginning|audio|recording)\b/i,
  /\bthe (?:speaker|audio|recording) (?:says|said|is saying|means|meant)\b/i,
  /\bhmm+,?\s+(?:I need to|let me)\b/i,
  /\bwhat (?:was|is) actually (?:meant|said)\b/i,
  /\bhere(?: is|'s) the (?:transcript|transcription)\b/i,
  /^\s*transcri(?:pt|ption)\s*:/i,
  /\bor "[^"]{1,80}"\?/i,
];

/** n-gram size, how often one n-gram may repeat, and the share of the words repeated n-grams may cover. */
const NGRAM = 3;
const NGRAM_MAX_REPEATS = 12;
const NGRAM_MAX_SHARE = 0.4;
/** Below this many words repetition is left alone (a short "yes, yes, yes" is real speech). */
const MIN_WORDS_FOR_REPEATS = 60;

/**
 * Time codes the clean-up (TranscriptCleanup.ts) left in: a segment layout it did not recognise when at least
 * SEGMENT_CODES_MIN of them run up from the start of the audio (the first within SEGMENT_GAP_MAX_SECONDS, each next one
 * later by at most that). Times said in a sentence ("from 9:00 to 13:00") do not start at the audio's start.
 */
const LEFT_CODE = /(?<!\d)(\d{1,2}):(\d{2})(?::(\d{2}))?(?!\d)/gu;
const SEGMENT_CODES_MIN = 3;
const SEGMENT_GAP_MAX_SECONDS = 30;
const SECONDS_PER_MINUTE = 60;

/** The time codes left in a transcript read as a segment layout (seconds from the start, ascending in small steps). */
function segmentCodesLeft(text: string): number {
  const seconds = [...text.matchAll(LEFT_CODE)].map(([, first, second, third]) =>
    third === undefined
      ? Number(first) * SECONDS_PER_MINUTE + Number(second)
      : (Number(first) * SECONDS_PER_MINUTE + Number(second)) * SECONDS_PER_MINUTE + Number(third)
  );
  if (seconds.length < SEGMENT_CODES_MIN) return 0;
  const steps = seconds.every((value, i) => {
    const previous = i === 0 ? 0 : seconds[i - 1];
    return value >= previous && value - previous <= SEGMENT_GAP_MAX_SECONDS;
  });
  return steps ? seconds.length : 0;
}

/**
 * Why a transcript looks degenerate (a short reason for the log), or null when it looks like speech. `finishReason` is
 * Gemini's (`MAX_TOKENS`: it ran into the bound, so the end is a loop or cut off). Run on the cleaned transcript
 * (cleanTranscript): time codes it could not remove make the transcript degenerate. The same in every chat language.
 */
export function degenerateTranscript(
  text: unknown,
  finishReason?: string,
  seconds?: number | null
): string | null {
  if (finishReason === 'MAX_TOKENS') return 'hit the output token bound';
  const value = String(text ?? '');
  // An answer to what was said (a spoken instruction followed, owner 2026-12-06: 6 s of speech, 370 characters)
  if (seconds && value.length > seconds * CHARS_PER_SECOND_MAX + CHARS_SLACK)
    return `${value.length} characters for ${seconds} s of audio`;
  for (const pattern of META_TEXT) {
    if (pattern.test(value)) return `meta-text (${pattern.source})`;
  }
  const codes = segmentCodesLeft(value);
  if (codes) return `${codes} time codes left after the clean-up`;
  const words = value.toLowerCase().match(/[\p{L}\p{N}'’-]+/gu) ?? [];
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
