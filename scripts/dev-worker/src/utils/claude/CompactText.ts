import { randomBytes } from 'node:crypto';
import type { LaneCode } from '../../constants/chat';
import type { Translator } from '../../i18n/Translator';
import type { ContextUsage } from '../../types/settings';
import { ownerReason } from '../OwnerErrorText';
import { percentText } from '../Percent';

/** Questions whose instructions are kept (the oldest are dropped). */
const PENDING_MAX = 20;
const TOKEN_BYTES = 6;
const THOUSAND = 1000;

/** A short random token that stands for kept instructions in a button. */
export const instructionsToken = (): string => randomBytes(TOKEN_BYTES).toString('hex');

/** Keep `value` under a new token (the oldest dropped past PENDING_MAX); returns the token. */
export function keepPending(map: Map<string, string>, value: string): string {
  const token = instructionsToken();
  map.set(token, value);
  while (map.size > PENDING_MAX) map.delete(map.keys().next().value as string);
  return token;
}

/** The part of the SDK's result message a compaction reports. */
export interface CompactResult {
  subtype?: string;
  is_error?: boolean;
  errors?: string[];
  result?: string;
}

/**
 * The one-line result of a compaction: `🗜 Context compacted: 61% (120k) → 9% (18k)` (worker and fast lane; the fast
 * lane's (`lane` 'f') starts with its name).
 */
export function compactResultText(
  i18n: Translator,
  result: CompactResult | null | undefined,
  before: ContextUsage | null | undefined,
  after: ContextUsage | null | undefined,
  lane: LaneCode = 'w'
): string {
  const usage = (c: ContextUsage | null | undefined) =>
    c ? `${percentText(c.percentage)} (${Math.round(Number(c.totalTokens) / THOUSAND)}k)` : '?';
  const prefix = lane === 'f' ? i18n.t('settings.compactPrefixFastLane') : '';
  if (result?.subtype !== 'success' || result?.is_error) {
    return i18n.t('settings.compactFailed', {
      prefix,
      reason: ownerReason(
        i18n,
        result?.errors?.length ? result.errors : (result?.result ?? result?.subtype)
      ),
    });
  }
  return i18n.t('settings.compactDone', { prefix, before: usage(before), after: usage(after) });
}
