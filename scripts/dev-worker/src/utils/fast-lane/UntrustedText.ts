import { characterStart, wholeNumber, type PageRequest, type TextRange } from './TextPages';

/** A range of an untrusted text in the handler's own words: what it is and how to ask for exactly it. */
export interface RangePlace {
  what: string;
  how: string;
}

/** What goes with an untrusted text. */
export interface UntrustedTextOptions {
  /** The part to read (default: all of it). */
  range?: TextRange;
  /** The end matters most (logs): when not all of it can be read, the start is left out. */
  newest?: boolean;
  /** The first line of what the analyst gets, in front of every part (what the text is). */
  intro?: string;
  /** What the owner's session may know about the text besides the analysis: counts, times, sizes; never its content. */
  note?: string;
  /** A range as the tool's caller can ask for it (default: characters and `offset` / `limit`). */
  place?: (range: TextRange, total: number) => RangePlace;
}

/** Characters of the text, and the `offset` (with `limit` when the text goes on after them) that reads them. */
export const charactersPlace = ({ start, end }: TextRange, total: number): RangePlace => ({
  what: `characters ${start}-${end} of ${total}`,
  how: `offset ${start}${end < total ? `, limit ${end - start}` : ''}`,
});

/** The part of `range` a request asks for: from its `offset`, `limit` characters or (without one) up to the end. */
export function requestedPart(text: string, range: TextRange, request: PageRequest): TextRange {
  const bounds = { min: range.start, max: range.end };
  const start = characterStart(
    text,
    wholeNumber(request.offset, { fallback: range.start, ...bounds })
  );
  const size = wholeNumber(request.limit, { fallback: Infinity, min: 1, max: Infinity });
  return { start, end: Math.min(start + size, range.end) };
}

/**
 * Text of anyone but the project itself (logs, CI output, on-call reports, files of other refs, outside pull requests),
 * on its way to the isolated analyst (session/Analyst.ts), the only place that may read it. Turned into a string by any
 * other code it says only that it is withheld, so a tool that forgets the analyst leaks nothing (fail closed).
 */
export class UntrustedText {
  readonly #text: string;
  public readonly range: TextRange;
  public readonly newest: boolean;
  public readonly intro: string;
  public readonly note: string;
  public readonly place: (range: TextRange) => RangePlace;

  /** `source` names the text in the handler's own words (a log group, a run's id, a path): it is shown to the session. */
  constructor(
    public readonly source: string,
    text: string,
    { range, newest = false, intro = '', note = '', place }: UntrustedTextOptions = {}
  ) {
    this.#text = text;
    this.range = range ?? { start: 0, end: text.length };
    this.newest = newest;
    this.intro = intro;
    this.note = note;
    this.place = (part) => (place ?? charactersPlace)(part, text.length);
  }

  /** The raw text: only for the isolated analyst's prompt. */
  public raw(): string {
    return this.#text;
  }

  public toString(): string {
    return `[${this.source}: untrusted text, withheld]`;
  }

  public toJSON(): string {
    return this.toString();
  }
}
