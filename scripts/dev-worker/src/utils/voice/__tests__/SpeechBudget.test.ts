/** Cases of the Gemini speech budget (ported from session-state.test.mjs, expectations unchanged). */
import assert from 'node:assert/strict';
import { test } from 'vitest';
import { must } from '../../../test-utils';
import { budgetLevel, budgetStates, latestBudgetState, mergeSpeechUsage } from '../SpeechBudget';

test('Gemini speech budget: Google budget notifications only', () => {
  const pubsub = (
    data: unknown,
    attributes: Record<string, string> = { budgetId: 'b', billingAccountId: 'a' },
    publishTime?: string
  ) => ({
    ackId: 'x',
    message: {
      data: Buffer.from(typeof data === 'string' ? data : JSON.stringify(data)).toString('base64'),
      attributes,
      publishTime,
    },
  });
  const note = (usd: number, publishTime: string, period = '2026-11-01T07:00:00Z') =>
    pubsub(
      {
        budgetDisplayName: 'tts-voice-monthly',
        costAmount: usd,
        costIntervalStart: period,
        budgetAmount: 10,
        currencyCode: 'USD',
      },
      undefined,
      publishTime
    );
  const states = budgetStates([
    note(0.93, '2026-11-11T10:00:00Z'),
    note(1.2, '2026-11-11T12:00:00Z'),
    pubsub('test', {}),
    pubsub({ budgetDisplayName: 'other', costAmount: 5, costIntervalStart: 'x', budgetAmount: 1 }),
    pubsub('{not json'),
  ]);
  assert.equal(states.length, 2);
  assert.deepEqual(states[0], {
    period: '2026-11-01T07:00:00Z',
    usd: 0.93,
    budget: 10,
    currency: 'USD',
    updatedAt: '2026-11-11T10:00:00Z',
  });
  // The newest of the period wins, whatever the order; flags of the same period are kept
  const latest = must(
    latestBudgetState({ ...states[1], warned: '2026-11-01T07:00:00Z' }, [states[0]])
  );
  assert.equal(latest.usd, 1.2);
  assert.equal(latest.warned, '2026-11-01T07:00:00Z');
  assert.equal(must(latestBudgetState(null, states.slice().reverse())).usd, 1.2);
  // A new period replaces the old one (and its flags)
  const [december] = budgetStates([note(0.1, '2026-12-01T09:00:00Z', '2026-12-01T08:00:00Z')]);
  assert.deepEqual(latestBudgetState(latest, [december]), december);
  assert.equal(latestBudgetState(december, [states[1]]), december);

  const now = Date.parse('2026-11-11T12:00:00Z');
  assert.equal(budgetLevel(null, now), 'none');
  assert.equal(budgetLevel(latest, now), 'ok');
  assert.equal(budgetLevel({ ...latest, usd: 8 }, now), 'warn');
  assert.equal(budgetLevel({ ...latest, usd: 10 }, now), 'exhausted');
  // A figure of the previous month says nothing about this one
  assert.equal(budgetLevel({ ...latest, usd: 10 }, Date.parse('2026-12-02T00:00:00Z')), 'none');
});

test('the merged budget record keeps the quiet pulls of its own figure, from the lane that pulled last', () => {
  const period = '2026-12-01T00:00:00Z';
  const older = '2026-12-10T10:00:00Z';
  const newer = '2026-12-10T12:00:00Z';
  const quiet = (figure: string, lastPullAt: string) => ({ figure, since: figure, lastPullAt });
  const record = (updatedAt: string, lastPullAt: string) => ({
    period,
    usd: 1,
    budget: 10,
    updatedAt,
    quiet: quiet(updatedAt, lastPullAt),
  });

  const early = record(newer, '2026-12-10T13:00:00Z');
  const late = record(newer, '2026-12-10T14:00:00Z');
  assert.deepEqual(mergeSpeechUsage(late, early)?.quiet, late.quiet);
  assert.deepEqual(mergeSpeechUsage(early, late)?.quiet, late.quiet);

  // The other lane found nothing while this one took a new figure: its quiet is of the old figure
  const outdated = record(older, '2026-12-10T15:00:00Z');
  assert.deepEqual(mergeSpeechUsage(outdated, late)?.quiet, late.quiet);
  assert.equal(mergeSpeechUsage(outdated, { ...late, quiet: undefined })?.quiet, undefined);
});
