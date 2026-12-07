/** The fast lane's read-only GitHub token: whether its expiry needs the owner's attention, and the once-a-day marker. */

const DAY_MS = 86_400_000;
const HTTP_UNAUTHORIZED = 401;

/** Days before the read-only GitHub token expires when the owner starts being told (once a day). */
export const TOKEN_WARN_DAYS = 7;

/** A warning about the read-only GitHub token. */
export interface TokenWarning {
  reason: 'expired' | 'expiring';
  daysLeft: number;
  expiresAt: string | null;
}

/**
 * Whether the read-only GitHub token needs the owner's attention, from one API response: GitHub sends the expiry of a
 * fine-grained token in `github-authentication-token-expiration`; a 401 means it no longer works.
 */
export function tokenExpiryWarning({
  status,
  expiration,
  now = Date.now(),
  warnDays = TOKEN_WARN_DAYS,
}: {
  status: number;
  expiration?: string | null;
  now?: number;
  warnDays?: number;
}): TokenWarning | null {
  if (status === HTTP_UNAUTHORIZED) return { reason: 'expired', daysLeft: 0, expiresAt: null };
  if (!expiration) return null;
  const iso = String(expiration)
    .trim()
    .replace(' ', 'T')
    .replace(/ UTC$/, 'Z')
    .replace(/ ([+-]\d{2})(\d{2})$/, '$1:$2');
  const at = Date.parse(iso);
  if (Number.isNaN(at)) return null;
  const daysLeft = Math.floor((at - now) / DAY_MS);
  if (at <= now) return { reason: 'expired', daysLeft: 0, expiresAt: new Date(at).toISOString() };
  return daysLeft < warnDays
    ? { reason: 'expiring', daysLeft, expiresAt: new Date(at).toISOString() }
    : null;
}

/** The once-a-day marker of a token warning: one object per local day and reason (created at most once). */
export const tokenWarningKey = (day: string, reason: string): string =>
  `fast-lane/token-warning-${day}-${reason}.json`;
