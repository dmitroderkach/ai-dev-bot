import { beforeEach, describe, expect, it } from 'vitest';
import { mock, type MockProxy } from 'vitest-mock-extended';
import { BestEffort } from '../BestEffort.js';
import { FailureReporter } from '../FailureReporter.js';
import { createTestContainer } from '../../test-utils/index.js';

const CALL = {
  reason: 'typing indicator',
  service: 'Telegram',
  operation: 'sendChatAction',
} as const;

describe('BestEffort', () => {
  let failures: MockProxy<FailureReporter>;
  let bestEffort: BestEffort;

  beforeEach(() => {
    failures = mock<FailureReporter>();
    const container = createTestContainer();
    container.bind(FailureReporter).toInstance(failures);
    container.bind(BestEffort).toSelf();
    bestEffort = container.get<BestEffort>(BestEffort);
  });

  it('returns the result of a successful call', async () => {
    await expect(bestEffort.run(CALL, async () => 'ok')).resolves.toBe('ok');
    expect(failures.bestEffortFailed).not.toHaveBeenCalled();
  });

  it('reports a failure and resolves undefined', async () => {
    const error = new Error('429');
    await expect(bestEffort.run(CALL, async () => Promise.reject(error))).resolves.toBeUndefined();
    expect(failures.bestEffortFailed).toHaveBeenCalledWith({ ...CALL, error });
  });
});
