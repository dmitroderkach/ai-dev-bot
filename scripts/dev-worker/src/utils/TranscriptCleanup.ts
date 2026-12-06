/**
 * Clean-up of a Gemini transcript before anything else sees it: time codes and filler sounds the model writes despite
 * the prompt. Seen 2026-12-06 (42 s of Ukrainian): one segment every ~2–3 s, each ended by a time code glued to its
 * last character and a line break, the next segment starting with its own space, or with none when the cut fell inside
 * a word ("…робили0:02\n мультимовність…", "пере0:18\nмкнув"). Dropping the code with its line break restores both.
 */

/** A time code: m:ss, mm:ss or h:mm:ss, not part of a longer number. */
const CODE = String.raw`(?<!\d)\d{1,2}:\d{2}(?::\d{2})?(?!\d)`;
/** `[00:01]`, `[0:01 - 0:03]`: never speech. */
const BRACKETED_CODE = new RegExp(String.raw`\[${CODE}(?:\s*[-–]\s*${CODE})?\]`, 'gu');
/**
 * A code glued to the end of a segment: right after a letter, or after punctuation that ends a segment (".0:26"), with
 * the line break after it. A time said in a sentence ("о 16:30", "(16:30)") has a space or a bracket before it.
 */
const GLUED_CODE = new RegExp(String.raw`(?<=[\p{L}\p{M}.,!?;…»"')])${CODE}(?:\r?\n)?`, 'gu');
/** A code opening a line ("0:02 text" per line): only when at least SEGMENT_LINES_MIN lines open so. */
const LINE_CODE = new RegExp(
  String.raw`^[ \t]*${CODE}(?:[ \t]*[-–][ \t]*${CODE})?[ \t]*:?[ \t]*`,
  'gmu'
);
const SEGMENT_LINES_MIN = 3;

/**
 * Filler sounds standing alone ("е-е", "е-", "м-м", "uh", "um", "hmm", "yyy"), with a comma right after them. Only
 * sounds that are no word in a supported language ("а", "ну", "no" are words and stay; "мм" / "mm" are millimetres).
 * One glued to a word ("е-щось") stays as transcribed (it could be an e-word, "е-пошта"): the prompt asks for none.
 */
const FILLER = new RegExp(
  String.raw`(?<![\p{L}\p{N}-])(?:[еЕэЭ](?:-?[еэ])*-?|[мМ]-м(?:-?м)*|[мМ]м{2,}|[uU]h+m*|[uU]m+|[eE]rm|[hH]mm+|[mM](?:-m)+|[mM]m{2,}|[eE]{3,}|[yY]{3,}|[eE]hm)(?![\p{L}\p{N}-]),?`,
  'gu'
);
/** A space a removal left before a punctuation mark. */
const SPACE_BEFORE_PUNCTUATION = /[ ]+(?=[,.!?;](?:\s|$))/gu;

/**
 * The transcript without time-code artefacts (a word split by a code is joined again) and filler sounds, in one line
 * with single spaces. A time said in a sentence stays ("о 16:30", "from 9:00 to 13:00"). Pure; the same in every chat
 * language.
 */
export function cleanTranscript(text: string): string {
  let value = text.replace(BRACKETED_CODE, '').replace(GLUED_CODE, '');
  if ((value.match(LINE_CODE) ?? []).length >= SEGMENT_LINES_MIN)
    value = value.replace(LINE_CODE, '');
  return value
    .replace(FILLER, '')
    .replace(/\s+/gu, ' ')
    .replace(SPACE_BEFORE_PUNCTUATION, '')
    .trim();
}
