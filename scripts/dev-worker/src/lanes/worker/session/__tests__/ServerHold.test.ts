import { describe, expect, it } from 'vitest';
import { WORKER } from '../../../../constants/worker';
import { Config } from '../../../../core/Config';
import { createTestContainer } from '../../../../test-utils';
import { ServerHold } from '../ServerHold';

const SINCE_S = 1_800_000_000;
const SINCE_MS = SINCE_S * 1000;
const MINUTE_MS = 60_000;
const TEN_MINUTES_MS = 10 * MINUTE_MS;
const HOUR_MS = WORKER.BILLING_HOUR_SECONDS * 1000;
const LEAD_MS = WORKER.PARK_LEAD_SECONDS * 1000;
const HOURS_UP = 7;

const holdFor = (env: Record<string, string>): ServerHold => {
  const container = createTestContainer();
  container.bind(Config).toInstance(new Config(env));
  container.bind(ServerHold).toSelf();
  return container.get<ServerHold>(ServerHold);
};

describe('ServerHold', () => {
  it('on ECS nothing is held', () => {
    expect(holdFor({}).until(SINCE_MS + MINUTE_MS)).toBeNull();
  });

  it('a stop at minute 0 of a fresh server holds it to the first hour', () => {
    expect(holdFor({ BILLED_SINCE: String(SINCE_S) }).until(SINCE_MS)).toBe(
      SINCE_MS + HOUR_MS - LEAD_MS
    );
  });

  it('a stop at hour 7 holds it to the end of the eighth hour', () => {
    const hold = holdFor({ BILLED_SINCE: String(SINCE_S) });
    const now = SINCE_MS + HOURS_UP * HOUR_MS + TEN_MINUTES_MS;
    expect(hold.until(now)).toBe(SINCE_MS + (HOURS_UP + 1) * HOUR_MS - LEAD_MS);
  });

  it('a stop in the last minutes of an hour holds nothing (never into the next billed hour)', () => {
    const hold = holdFor({ BILLED_SINCE: String(SINCE_S) });
    expect(hold.until(SINCE_MS + HOUR_MS - LEAD_MS)).toBeNull();
    expect(hold.until(SINCE_MS + HOUR_MS - MINUTE_MS)).toBeNull();
  });
});
