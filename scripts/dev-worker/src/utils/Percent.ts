/** The percents the owner sees (Claude's plan windows, a session's context): one format in every message. */

const FULL = 100;
/** After 100%: the source reports more than all of it (Claude's API counts use past a plan limit on). */
const OVER_MARK = '❗';

/** A percent (0-100) as text: never below 0 or above 100, "100%❗" for more than all of it, "?" for a missing value. */
export function percentText(percent: unknown): string {
  if (typeof percent !== 'number' || Number.isNaN(percent)) return '?';
  if (percent > FULL) return `${FULL}%${OVER_MARK}`;
  return `${Math.max(0, Math.round(percent))}%`;
}

/** The same for a share of the whole (0-1), as the plan windows have it. */
export function shareText(share: unknown): string {
  return percentText(typeof share === 'number' ? share * FULL : share);
}
