import type { Options, Query } from '@anthropic-ai/claude-agent-sdk';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mock, type MockProxy } from 'vitest-mock-extended';
import { ClaudeSdk } from '../../clients/ClaudeSdk';
import { createTestContainer, useRealTimers } from '../../test-utils';
import { ClaudeModels } from '../ClaudeModels';

const MODEL = 'claude-opus-5-5';
const PROCESS: Options = { cwd: '/work', env: { ANTHROPIC_BASE_URL: 'http://127.0.0.1:1' } };

/** A typed model id, checked by a throwaway Claude Code session (the refusals as Claude Code 2.1.354 words them). */
describe('ClaudeModels', () => {
  let sdk: MockProxy<ClaudeSdk>;
  let session: MockProxy<Query>;
  let models: ClaudeModels;

  beforeEach(() => {
    vi.useFakeTimers();
    const container = createTestContainer();
    sdk = mock<ClaudeSdk>();
    session = mock<Query>();
    sdk.query.mockReturnValue(session);
    container.bind(ClaudeSdk).toInstance(sdk);
    container.bind(ClaudeModels).toSelf();
    models = container.get(ClaudeModels);
  });

  afterEach(useRealTimers);

  it('accepted: a session of its own with the lane’s process, no tools and no turn, closed after it', async () => {
    session.setModel.mockResolvedValue(undefined);

    expect(await models.check(MODEL, PROCESS)).toBe('accepted');

    expect(sdk.query.mock.calls[0][0].options).toMatchObject({
      ...PROCESS,
      tools: [],
      persistSession: false,
    });
    expect(session.setModel).toHaveBeenCalledExactlyOnceWith(MODEL);
    expect(session.close).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([
    "Model 'claude-nosuch' not found",
    "'claude-opus-5-5' isn't included in your plan.",
    'API error: 403 no access to model · model not changed',
    'API error: 400 model: invalid · model not changed',
  ])('refused: %s', async (message) => {
    session.setModel.mockRejectedValue(new Error(message));
    expect(await models.check(MODEL, PROCESS)).toBe('refused');
    expect(session.close).toHaveBeenCalled();
  });

  it.each([
    'API error: 429 limited · model not changed',
    'API error: 529 Overloaded · model not changed',
    'Authentication failed. Please check your API credentials.',
    'Network error. Please check your internet connection · model not changed',
    'Unable to validate model: unexpected answer',
    'Claude Code process exited with code 1',
  ])('unchecked: %s', async (message) => {
    session.setModel.mockRejectedValue(new Error(message));
    expect(await models.check(MODEL, PROCESS)).toBe('unchecked');
  });

  it('resolved: what the aliases stand for, asked once per process; a failure is asked again', async () => {
    session.supportedModels.mockRejectedValueOnce(new Error('Claude Code process exited'));
    expect(await models.resolved(PROCESS)).toEqual({});
    session.supportedModels.mockResolvedValue([
      { value: 'opus', resolvedModel: 'claude-opus-5-6', displayName: 'Opus', description: '' },
      { value: 'custom', displayName: 'Custom', description: '' },
    ]);
    expect(await models.resolved(PROCESS)).toEqual({ opus: 'claude-opus-5-6' });
    expect(await models.resolved(PROCESS)).toEqual({ opus: 'claude-opus-5-6' });
    expect(sdk.query).toHaveBeenCalledTimes(2);
    expect(session.close).toHaveBeenCalledTimes(2);
  });

  it('no answer in time: unchecked, the session closed', async () => {
    session.setModel.mockReturnValue(new Promise(() => undefined));
    const verdict = models.check(MODEL, PROCESS);
    await vi.runAllTimersAsync();
    expect(await verdict).toBe('unchecked');
    expect(session.close).toHaveBeenCalledTimes(1);
  });
});
