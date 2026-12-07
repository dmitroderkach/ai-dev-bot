/**
 * The Gemini speech budget (docs/DEV_WORKER.md, "Voice"): Google's budget notifications pulled from Pub/Sub, the newest
 * figure, the record both lanes save (state/voice-usage.json) and how far the budget is spent.
 */
import type { SpeechUsage } from '../../types/progress';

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

/**
 * The speech budget record after a lane saves `next` while the other may have saved `current` meanwhile: the newest
 * figure with the flags of either (warned / exhausted for that period, staleNoted for that figure).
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
    return { ...(current ?? {}), ...next, ...(since ? { waitingSince: since } : {}) };
  }
  const best: SpeechUsage = { ...latestBudgetState(null, figures) };
  for (const flag of ['warned', 'exhausted'] as const) {
    if (records.some((record) => record[flag] === best.period)) best[flag] = best.period;
  }
  const since = best.updatedAt ?? best.waitingSince;
  if (since && records.some((record) => record.staleNoted === since)) best.staleNoted = since;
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
