/** The logs of a workflow run's failed jobs as one text for the analyst. */
import { charactersPlace, requestedPart, type RangePlace } from './UntrustedText';
import { characterStart, type PageRequest, type TextRange } from './TextPages';

const LINE_SEARCH_CHARS = 2000;

/** A failed job's log: its number among the failed jobs (from 1), a header line and the text. */
export interface JobLog {
  number: number;
  header: string;
  text: string;
}

/** `total` divided over texts of these lengths: a short one takes what it needs, the others share the rest. */
export function fairShares(lengths: number[], total: number): number[] {
  const shares = new Array<number>(lengths.length).fill(0);
  let left = total;
  const byLength = lengths.map((length, index) => ({ length, index }));
  byLength.sort((a, b) => a.length - b.length);
  for (const [done, { length, index }] of byLength.entries()) {
    shares[index] = Math.min(length, Math.floor(left / (lengths.length - done)));
    left -= shares[index];
  }
  return shares;
}

/** Where the last `size` characters of a log start: at a line when one starts near there, never within a character. */
function tailStart(text: string, size: number): number {
  const cut = text.length - size;
  if (cut <= 0) return 0;
  const lineEnd = text.indexOf('\n', cut);
  return lineEnd >= 0 && lineEnd - cut < LINE_SEARCH_CHARS
    ? lineEnd + 1
    : characterStart(text, cut);
}

/** The ends of the jobs' logs (each at most `perJob`, together at most `total` characters), joined. */
export class JobLogTails {
  public readonly text: string;
  /** What was left out of which job's log, and how to read it (numbers only). */
  public readonly note: string;
  /** Where each job's text starts in `text` and in its own log. */
  private readonly parts: { job: JobLog; at: number; from: number; end: number }[] = [];

  constructor(jobs: JobLog[], { perJob, total }: { perJob: number; total: number }) {
    const shares = fairShares(
      jobs.map((job) => Math.min(job.text.length, perJob)),
      total
    );
    const left: string[] = [];
    let text = '';
    for (const [index, job] of jobs.entries()) {
      // The end of the log is where a step fails
      const from = tailStart(job.text, shares[index]);
      if (from)
        left.push(
          `failed job ${job.number}: its first ${from} of ${job.text.length} characters (job ${job.number}, offset 0)`
        );
      text += `${job.header}\n`;
      this.parts.push({ job, at: text.length, from, end: text.length + job.text.length - from });
      text += `${job.text.slice(from)}\n`;
    }
    this.text = text;
    this.note = left.length ? `Not read: ${left.join('; ')}.` : '';
  }

  /** The part of the first job's log a request asks for (`offset` counts in its own log), within the joined text. */
  public jobPart(request: PageRequest): TextRange {
    const [{ job, at }] = this.parts;
    const part = requestedPart(job.text, { start: 0, end: job.text.length }, request);
    return { start: at + part.start, end: at + part.end };
  }

  /** A range of the joined text as the jobs in it. */
  public place({ start, end }: TextRange): RangePlace {
    const places = this.parts
      .filter((part) => part.end > start && part.at < end)
      .map(({ job, at, from, end: jobEnd }) => {
        const inJob = {
          start: from + Math.max(start - at, 0),
          end: from + Math.min(end, jobEnd) - at,
        };
        return { number: job.number, ...charactersPlace(inJob, job.text.length) };
      });
    return {
      what: places.map(({ number, what }) => `failed job ${number}: ${what}`).join(', '),
      how: places.map(({ number, how }) => `job ${number}, ${how}`).join('; then '),
    };
  }
}
