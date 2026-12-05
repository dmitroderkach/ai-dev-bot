/** Weekday codes of a weekly rule (Monday first). */
export type Weekday = 'MO' | 'TU' | 'WE' | 'TH' | 'FR' | 'SA' | 'SU';

/** How often a series repeats (daily at most often). */
export type Frequency = 'daily' | 'weekly' | 'monthly' | 'yearly';

/**
 * A normalized rule of a recurring series (`repeat` of a record in state/scheduled/): dates and the time are the
 * owner's wall clock in the owner's current working zone.
 */
export interface RepeatRule {
  freq: Frequency;
  interval: number;
  time: string;
  start: string;
  byWeekday?: Weekday[];
  byMonthDay?: number;
  until?: string;
  count?: number;
}

/** A rule as given (by the model, a CLI, a stored record): checked by normalizeRule. */
export type RepeatInput = Partial<Record<keyof RepeatRule, unknown>>;

/** normalizeRule's answer: the rule, or why it is not one. */
export type NormalizedRule =
  | { rule: RepeatRule; error?: undefined }
  | { error: string; rule?: undefined };

/** One occurrence: the local date and its UTC instant. */
export interface Occurrence {
  date: string;
  at: string;
}

/** Series states: a draft waits for the owner's ✅; only active series fire. */
export type SeriesState = 'draft' | 'active' | 'paused';

/** A change of a series waiting for the owner's ✅ (or the part of a record a confirmation shows). */
export interface PendingChange {
  text?: string;
  repeat?: RepeatRule;
  at?: string;
  announcedAt?: string;
  untrusted?: boolean;
}

/**
 * A scheduled task record (state/scheduled/<id>.json): a one-off task = { id, dueAt (UTC ISO), timeZone, text,
 * createdAt }; a recurring series = { id, text, createdAt, state, repeat, exceptions, fired, dueAt / dueDate / dueZone
 * (the next occurrence), anchorAt, lastFiredDate, pending, announcedAt, untrusted }.
 */
export interface ScheduledRecord {
  id: string;
  text: string;
  createdAt?: string;
  dueAt?: string;
  timeZone?: string;
  repeat?: RepeatRule;
  state?: SeriesState;
  dueDate?: string;
  dueZone?: string;
  anchorAt?: string;
  lastFiredDate?: string;
  lastFiredAt?: string;
  fired?: number;
  exceptions?: string[];
  pending?: PendingChange;
  announcedAt?: string;
  untrusted?: boolean;
}

/** fireSeries' answer for one series at one minute tick. */
export interface FireDecision {
  fire: boolean;
  changed: boolean;
  record: ScheduledRecord;
  missed?: number;
  finished?: boolean;
}

/** The answer of a series operation: the record to write, a delete, or why nothing is done. */
export interface SeriesChange {
  record?: ScheduledRecord;
  delete?: boolean;
  error?: string;
  finished?: boolean;
  skipped?: string;
  restored?: string;
  expired?: boolean;
  stale?: boolean;
}

/** changeSeries' answer: the operation's answer, what was read, and whether it was written / deleted. */
export interface SeriesChangeResult extends SeriesChange {
  before?: ScheduledRecord;
  deleted?: boolean;
  conflict?: boolean;
}
