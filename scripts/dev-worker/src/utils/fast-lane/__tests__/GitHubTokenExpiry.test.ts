import { describe, expect, it } from 'vitest';
import { TOKEN_WARN_DAYS, tokenExpiryWarning, tokenWarningKey } from '../GitHubTokenExpiry';

describe('GitHubTokenExpiry', () => {
  const NOW = new Date('2026-11-17T16:09:00Z');

  const DAY_MS = 86_400_000;

  describe('read-only GitHub token', () => {
    const now = NOW.getTime();
    const soon = new Date(now + 3 * DAY_MS)
      .toISOString()
      .replace('T', ' ')
      .replace(/\.\d+Z$/, ' UTC');
    const later = new Date(now + (TOKEN_WARN_DAYS + 3) * DAY_MS)
      .toISOString()
      .replace('T', ' ')
      .replace(/\.\d+Z$/, ' UTC');

    it('warns when it expires within the warning days, or no longer works', () => {
      expect(tokenExpiryWarning({ status: 401, now })).toEqual({
        reason: 'expired',
        daysLeft: 0,
        expiresAt: null,
      });
      expect(tokenExpiryWarning({ status: 200, expiration: soon, now })).toMatchObject({
        reason: 'expiring',
        daysLeft: 3,
      });
      expect(tokenExpiryWarning({ status: 200, expiration: later, now })).toBeNull();
      expect(tokenExpiryWarning({ status: 200, expiration: null, now })).toBeNull();
      expect(
        tokenExpiryWarning({ status: 200, expiration: '2026-01-01 00:00:00 +0000', now })
      ).toMatchObject({
        reason: 'expired',
      });
    });

    it('keeps one marker per local day and reason', () => {
      expect(tokenWarningKey('2026-11-17', 'expiring')).toBe(
        'fast-lane/token-warning-2026-11-17-expiring.json'
      );
    });
  });
});
