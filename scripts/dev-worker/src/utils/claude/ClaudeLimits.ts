/**
 * Claude's plan limits as the SDK reports them: the window and the reset of a refusal, from the `rate_limit_event` or
 * the synthetic message of the refused request (`rateLimitType`, `resetsAt`) or, when only the text is there, from
 * Claude Code's refusal text ("You've hit your
 * 5-hour limit · resets 1am (UTC)", "You've hit your weekly limit · resets Dec 8, 1am (UTC)", the older
 * "Claude AI usage limit reached|<unix seconds>").
 */
import { CLAUDE_LIMITS } from '../../constants/limits';
import { dateOf, dayNumber, isZone, wallToUtc } from '../Recurrence';

/**
 * A plan limit that refused a request: its window (the SDK's `rateLimitType`) and its reset (unix seconds);
 * `approximate` when the reset comes from Claude Code's text, which cuts it down to the minute.
 */
export interface ClaudeLimit {
  type: string | null;
  resetsAt: number | null;
  approximate?: boolean;
}

/** The SDK's `rate_limit_info` (of a `rate_limit_event`, or of the synthetic message of a refused request). */
export interface RateLimitInfo {
  status?: string;
  rateLimitType?: string;
  resetsAt?: number;
  utilization?: number;
  unifiedWindows?: Record<string, { utilization?: number; resetsAt?: number }>;
}

/** The parts of an `assistant` stream message that tell a refusal by the plan limit. */
interface SyntheticMessage {
  type?: string;
  error?: unknown;
  api_error?: unknown;
  api_error_params?: unknown;
  message?: unknown;
}

/** Text of a turn refused by the plan limit (Claude Code's wordings, old and new). */
export const LIMIT_TEXT_RE = /usage limit reached|hit your (?:[\w-]+ ){0,3}limit/i;

/** "hit your <window> limit": the window's words. */
const WINDOW_RE = /hit your ((?:[\w-]+ ){0,3})limit/i;
/** The older wording: the reset as unix seconds after a pipe. */
const EPOCH_RE = /usage limit reached\|(\d{9,11})/i;
/** "resets 1am", "resets 3:30pm (Europe/Warsaw)", "resets Dec 8, 1am (UTC)", "resets Dec 8, 2027 at 1 AM". */
const RESET_RE =
  /\bresets\s+(?:([A-Z][a-z]{2})[a-z]*\.?\s+(\d{1,2}),?\s+(?:(\d{4}),?\s+)?(?:at\s+)?)?(\d{1,2})(?::(\d{2}))?\s*([ap])\.?m\.?(?:\s*\(([^)]+)\))?/i;
const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
const HOURS_HALF_DAY = 12;
const MS_PER_SECOND = 1000;
const MS_PER_MINUTE = 60_000;
const MINUTES_PER_HOUR = 60;
const TEXT_MARGIN_MS = CLAUDE_LIMITS.TEXT_RESET_MARGIN_SECONDS * MS_PER_SECOND;

/** "2h15m" / "40m" until a unix-seconds time. */
export function untilText(resetsAt: number, now = Date.now()): string {
  const minutes = Math.max(0, Math.round((resetsAt * MS_PER_SECOND - now) / MS_PER_MINUTE));
  const hours = Math.floor(minutes / MINUTES_PER_HOUR);
  return hours ? `${hours}h${String(minutes % MINUTES_PER_HOUR).padStart(2, '0')}m` : `${minutes}m`;
}

/** 'YYYY-MM-DD' of an instant in `zone`. */
function localDate(ms: number, zone: string): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: zone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date(ms));
}

function pad(value: number): string {
  return String(value).padStart(2, '0');
}

/** The reset of "resets …" (unix seconds), read in the zone the text names (Claude Code's, UTC without one). */
function parseReset(text: string, now: number): number | null {
  const match = RESET_RE.exec(text);
  if (!match) return null;
  const [, monthName, day, year, hour, minute, half, zoneName] = match;
  const zone =
    zoneName && isZone(zoneName.trim()) ? zoneName.trim() : CLAUDE_LIMITS.TEXT_DEFAULT_ZONE;
  const hours = (Number(hour) % HOURS_HALF_DAY) + (half.toLowerCase() === 'p' ? HOURS_HALF_DAY : 0);
  const time = `${pad(hours)}:${pad(Number(minute ?? 0))}`;
  let resetMs: number | null;
  if (monthName) {
    const month = MONTHS.indexOf(monthName.toLowerCase()) + 1;
    if (!month) return null;
    const baseYear = year ? Number(year) : Number(localDate(now, zone).slice(0, 4));
    const at = (y: number) => wallToUtc(`${y}-${pad(month)}-${pad(Number(day))}`, time, zone);
    resetMs = at(baseYear);
    // "Dec 31" read on Jan 1 is long past: the text means the next one
    if (!year && resetMs !== null && resetMs < now - CLAUDE_LIMITS.PAST_TOLERANCE_MS)
      resetMs = at(baseYear + 1);
  } else {
    // A time alone is within the next 24 hours: today's, or tomorrow's once today's has passed
    const today = dayNumber(localDate(now, zone)) as number;
    resetMs = wallToUtc(dateOf(today), time, zone);
    // (the text's minute is cut down: within the minute after it the reset is still today's)
    if (resetMs !== null && resetMs + TEXT_MARGIN_MS <= now)
      resetMs = wallToUtc(dateOf(today + 1), time, zone);
  }
  return resetMs === null ? null : Math.round(resetMs / MS_PER_SECOND);
}

/**
 * The limit a refusal text names: its window (null when the text names none or one not known) and its reset (null
 * when the text has none or it cannot be read). Null when the text is no plan-limit refusal.
 */
export function parseLimitText(text: string, now = Date.now()): ClaudeLimit | null {
  if (!LIMIT_TEXT_RE.test(text)) return null;
  const words = WINDOW_RE.exec(text)?.[1]?.trim().toLowerCase() ?? '';
  const type = CLAUDE_LIMITS.TEXT_WINDOWS[words] ?? null;
  const epoch = EPOCH_RE.exec(text)?.[1];
  if (epoch) return { type, resetsAt: Number(epoch) };
  const resetsAt = parseReset(text, now);
  return resetsAt === null ? { type, resetsAt } : { type, resetsAt, approximate: true };
}

/** `primary` (the rate-limit event's) with what it lacks taken from `fallback` (the text's). */
export function mergeLimits(
  primary: ClaudeLimit | null | undefined,
  fallback: ClaudeLimit | null | undefined
): ClaudeLimit {
  const exact = typeof primary?.resetsAt === 'number';
  const merged: ClaudeLimit = {
    type: primary?.type ?? fallback?.type ?? null,
    resetsAt: exact ? (primary?.resetsAt ?? null) : (fallback?.resetsAt ?? null),
  };
  const approximate = exact ? primary?.approximate : fallback?.approximate;
  return approximate && merged.resetsAt !== null ? { ...merged, approximate } : merged;
}

/**
 * When the limit is surely over (unix seconds): its reset, with TEXT_RESET_MARGIN_SECONDS more for a reset read from
 * Claude Code's minute-cut text; null when it is not known.
 */
export function effectiveReset(limit: ClaudeLimit | null | undefined): number | null {
  if (typeof limit?.resetsAt !== 'number') return null;
  return limit.resetsAt + (limit.approximate ? CLAUDE_LIMITS.TEXT_RESET_MARGIN_SECONDS : 0);
}

/**
 * The plan limit of a synthetic `assistant` message (model "<synthetic>", `error: "rate_limit"`, `api_error:
 * "usage_limit_reached"`): Claude Code's refusal of a request, with the exact reset in
 * `api_error_params.rate_limit_info`. Null for any other message (an answer of the model, another API error).
 */
export function syntheticLimitInfo(message: SyntheticMessage): RateLimitInfo | null {
  if (message.type !== 'assistant') return null;
  const info = (message.api_error_params as { rate_limit_info?: RateLimitInfo } | null | undefined)
    ?.rate_limit_info;
  // An API 429 of another kind (the organisation's rate limit) is no plan limit: Claude Code retries it
  const planLimit =
    message.api_error === 'usage_limit_reached' ||
    (message.error === 'rate_limit' && info?.status === 'rejected');
  if (!planLimit) return null;
  return { ...info, status: info?.status ?? 'rejected' };
}
