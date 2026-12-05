import { randomBytes } from 'node:crypto';
import type { ContextUsage } from '../types/settings';
import { ownerReason } from './OwnerErrorText';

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

/** The one-line result of a compaction: `🗜 Контекст стиснуто: 61% (120k) → 9% (18k)` (worker and fast lane). */
export function compactResultText(
  result: CompactResult | null | undefined,
  before: ContextUsage | null | undefined,
  after: ContextUsage | null | undefined,
  prefix = ''
): string {
  const usage = (c: ContextUsage | null | undefined) =>
    c ? `${Math.round(c.percentage)}% (${Math.round(Number(c.totalTokens) / THOUSAND)}k)` : '?';
  if (result?.subtype !== 'success' || result?.is_error) {
    return `⚠️ ${prefix}/compact не вдався: ${ownerReason(result?.errors?.length ? result.errors : (result?.result ?? result?.subtype))}`;
  }
  return `🗜 ${prefix}Контекст стиснуто: ${usage(before)} → ${usage(after)}`;
}
