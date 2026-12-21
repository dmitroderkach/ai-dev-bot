/**
 * The Gemini speech budget (docs/DEV_WORKER.md, "Voice"): Google's budget notifications pulled from Pub/Sub, the newest
 * figure, the record both lanes save (state/voice-usage.json) and how far the budget is spent.
 */
import type { BudgetPullError, BudgetQuiet, SpeechUsage } from '../../types/progress';

/** Name of the Cloud Billing budget whose Pub/Sub notifications give the Gemini speech spend (docs/DEV_WORKER.md). */
export const SPEECH_BUDGET_NAME = 'tts-voice-monthly';

/** A pulled Pub/Sub message (subscriptions.pull `receivedMessages`). */
export interface ReceivedMessage {
  ackId?: string;
  message?: { data?: string; attributes?: Record<string, string>; publishTime?: string };
}

/**
 * Budget states from pulled Pub/Sub messages: only real budget notifications (attributes `budgetId` and
 * `billingAccountId`, `budgetDisplayName` = SPEECH_BUDGET_NAME), anything else (a test message published by hand) is
 * skipped. Each: { period, usd, budget, currency, updatedAt } with Google's figures.
 */
export function budgetStates(
  received: ReceivedMessage[] | null | undefined,
  name: string = SPEECH_BUDGET_NAME
): SpeechUsage[] {
  const states: SpeechUsage[] = [];
  for (const item of received ?? []) {
    const message = item?.message ?? {};
    const attributes = message.attributes ?? {};
    if (!attributes.budgetId || !attributes.billingAccountId) continue;
    let data: Record<string, unknown>;
    try {
      data = JSON.parse(Buffer.from(message.data ?? '', 'base64').toString('utf8')) as Record<
        string,
        unknown
      >;
    } catch {
      continue;
    }
    if (data?.budgetDisplayName !== name) continue;
    const usd = Number(data.costAmount);
    const budget = Number(data.budgetAmount);
    if (!Number.isFinite(usd) || !Number.isFinite(budget) || !data.costIntervalStart) continue;
    states.push({
      period: String(data.costIntervalStart),
      usd,
      budget,
      currency: typeof data.currencyCode === 'string' ? data.currencyCode : 'USD',
      updatedAt: message.publishTime ?? null,
    });
  }
  return states;
}

/** The newest budget state: a later period wins, then a later publish time (`current` may be null). */
export function latestBudgetState(
  current: SpeechUsage | null | undefined,
  states: SpeechUsage[] | null | undefined
): SpeechUsage | null {
  let best: SpeechUsage | null = current?.period ? current : null;
  for (const state of states ?? []) {
    const newer =
      !best ||
      Date.parse(String(state.period)) > Date.parse(String(best.period)) ||
      (state.period === best.period &&
        Date.parse(String(state.updatedAt ?? 0)) > Date.parse(String(best.updatedAt ?? 0)));
    if (newer) best = { ...(best?.period === state.period ? best : {}), ...state };
  }
  return best;
}

/** What the record's age is counted from: Google's publish time of the figure, or the wait for the first one. */
const figureOf = (usage: SpeechUsage): string | null =>
  usage.updatedAt ?? usage.waitingSince ?? null;

/** Pulls further apart than this do not add up: nobody listened in between (the worker asleep, a quiet chat). */
const QUIET_GAP_MS = 24 * 60 * 60 * 1000;
/** No figure from Google over this long of regular pulls: the topic, the subscription or the role may be missing. */
const BUDGET_STALE_MS = 48 * 60 * 60 * 1000;

/**
 * The record's `quiet` after a pull: since when regular pulls find nothing newer than the figure. A new figure and a
 * pull after a long pause start it again. An old figure alone says nothing: without a pull nobody takes the figures,
 * and the first pull after a pause may come back empty although messages wait (youtube-pip, 2026-12-20: a figure
 * published 37 minutes before came only with the next pull, 50 s later).
 */
export function quietAfterPull(usage: SpeechUsage, now: number): BudgetQuiet | undefined {
  const figure = figureOf(usage);
  if (!figure) return undefined;
  const { quiet } = usage;
  const at = new Date(now).toISOString();
  const goesOn =
    quiet?.figure === figure && now - Date.parse(String(quiet.lastPullAt)) <= QUIET_GAP_MS;
  return { figure, since: goesOn ? quiet.since : at, lastPullAt: at };
}

/** The regular pulls have found nothing newer than the figure for BUDGET_STALE_MS, and it was not said for it yet. */
export function budgetFigureStale(usage: SpeechUsage, now: number): boolean {
  const { quiet } = usage;
  if (!quiet || quiet.figure !== figureOf(usage) || usage.staleNoted === quiet.figure) return false;
  return now - Date.parse(quiet.since) > BUDGET_STALE_MS;
}

/** A refused pull (a missing role, subscription or key) is told once a later pull is refused too. */
const REFUSED_CONFIRM_MS = 10 * 60 * 1000;
/** Google's 4xx that pass by themselves. */
const PASSING_STATUSES = [408, 429];

/**
 * The record's `pullError` after a failed pull (`status`: Google's HTTP status, undefined without an answer): `noted`
 * once the owner is to be told. A refusal does not pass by itself: told at the next refused pull. A network error or a
 * 5xx passes: told only after BUDGET_STALE_MS of failing pulls, as a missing figure is.
 */
export function pullErrorAfter(
  previous: BudgetPullError | undefined,
  status: number | undefined,
  now: number
): BudgetPullError {
  const since = previous?.since ?? new Date(now).toISOString();
  const refused =
    status !== undefined && status >= 400 && status < 500 && !PASSING_STATUSES.includes(status);
  const due = now - Date.parse(since) >= (refused ? REFUSED_CONFIRM_MS : BUDGET_STALE_MS);
  return { since, ...(previous?.noted || due ? { noted: true } : {}) };
}

/**
 * The speech budget record after a lane saves `next` while the other may have saved `current` meanwhile: the newest
 * figure with the flags of either (warned / exhausted for that period, staleNoted for that figure, quiet for that figure
 * from the lane that pulled last); `pullError` as `next` has it.
 */
export function mergeSpeechUsage(
  current: SpeechUsage | null | undefined,
  next: SpeechUsage | null | undefined
): SpeechUsage | null {
  if (!next) return current ?? null;
  const records = [current, next].filter(
    (record): record is SpeechUsage => Boolean(record) && typeof record === 'object'
  );
  const figures = records.filter((record) => record.period);
  if (!figures.length) {
    const since = records
      .map((record) => record.waitingSince)
      .filter(Boolean)
      .sort()[0];
    return {
      ...(current ?? {}),
      ...next,
      pullError: next.pullError,
      ...(since ? { waitingSince: since } : {}),
    };
  }
  const best: SpeechUsage = { ...latestBudgetState(null, figures) };
  for (const flag of ['warned', 'exhausted'] as const) {
    if (records.some((record) => record[flag] === best.period)) best[flag] = best.period;
  }
  const figure = figureOf(best);
  if (figure && records.some((record) => record.staleNoted === figure)) best.staleNoted = figure;
  delete best.quiet;
  delete best.pullError;
  if (next.pullError) best.pullError = next.pullError;
  const [quiet] = records
    .flatMap((record) => (record.quiet?.figure === figure ? [record.quiet] : []))
    .sort((a, b) => Date.parse(b.lastPullAt) - Date.parse(a.lastPullAt));
  if (quiet) best.quiet = quiet;
  return best;
}

const WARN_SHARE = 0.8;

/**
 * How far the budget is spent: 'none' (no figure for the current period yet), 'ok', 'warn' (80%) or 'exhausted'
 * (100%).
 */
export function budgetLevel(
  state: SpeechUsage | null | undefined,
  now: number = Date.now()
): 'none' | 'ok' | 'warn' | 'exhausted' {
  if (!state?.period || !((state.budget ?? 0) > 0)) return 'none';
  const end = new Date(state.period);
  end.setUTCMonth(end.getUTCMonth() + 1);
  if (now >= end.getTime()) return 'none';
  const usd = state.usd ?? 0;
  const budget = state.budget ?? 0;
  if (usd >= budget) return 'exhausted';
  return usd >= budget * WARN_SHARE ? 'warn' : 'ok';
}
