import { beforeEach, describe, expect, it } from 'vitest';
import { mock, type MockProxy } from 'vitest-mock-extended';
import { ClaudeSdk } from '../../../../clients/ClaudeSdk';
import { Config } from '../../../../core/Config';
import { TaintGate } from '../../../../services/TaintGate';
import { createTestContainer } from '../../../../test-utils';
import { AssistantTools } from '../../AssistantTools';
import { GitHubTools } from '../GitHubTools';
import { ScheduleTools } from '../ScheduleTools';
import { FastLaneState } from '../../session/FastLaneState';
import { GATED_TOOLS, FastLaneTools, type ToolDefinition, type ToolResult } from '../FastLaneTools';
import { HandOverService } from '../HandOverService';
import { Analyst } from '../../session/Analyst';
import { IsolatedSessions } from '../../session/IsolatedSessions';

const REFUSED = 'Not done: the owner did not confirm.';
const GATED = [
  'schedule_cancel',
  'schedule_skip',
  'schedule_unskip',
  'schedule_pause',
  'schedule_resume',
  'web',
  'memory_write',
  'plan_write',
];

/** The text of a tool result. */
const text = (result: ToolResult) => (result.content[0] as { text: string }).text;

describe('FastLaneTools', () => {
  let gate: MockProxy<TaintGate>;
  let state: FastLaneState;
  let ran: string[];
  let handlers: Record<string, ToolDefinition['handler']>;

  beforeEach(() => {
    gate = mock<TaintGate>();
    state = new FastLaneState();
    const container = createTestContainer();
    container.bind(ClaudeSdk).toInstance(mock<ClaudeSdk>());
    container.bind(AssistantTools).toInstance(mock<AssistantTools>());
    container.bind(GitHubTools).toInstance(mock<GitHubTools>());
    container.bind(ScheduleTools).toInstance(mock<ScheduleTools>());
    container.bind(TaintGate).toInstance(gate);
    container.bind(IsolatedSessions).toInstance(mock<IsolatedSessions>());
    container.bind(Analyst).toInstance(mock<Analyst>());
    container.bind(HandOverService).toInstance(mock<HandOverService>());
    container.bind(FastLaneState).toInstance(state);
    container.bind(Config).toInstance(new Config({}));
    container.bind(FastLaneTools).toSelf();
    const tools = container.get<FastLaneTools>(FastLaneTools);
    ran = [];
    const definitions: ToolDefinition[] = [...GATED_TOOLS, 'chat_log'].map((name) => ({
      name,
      handler: async (): Promise<ToolResult> => {
        ran.push(name);
        return { content: [{ type: 'text', text: `${name} done` }] };
      },
    }));
    handlers = Object.fromEntries(tools.gateTools(definitions).map((d) => [d.name, d.handler]));
  });

  it('gates schedule_cancel / skip / unskip / pause / resume, web, memory_write and plan_write', () => {
    // schedule_update is not gated by name: a series change waits for the owner's ✅ under its confirmation anyway
    expect(GATED_TOOLS).toEqual(GATED);
  });

  it('runs them directly in a clean turn, asks after untrusted text, runs only on the yes', async () => {
    gate.tainted.mockReturnValue(false);
    gate.guard.mockImplementation((_description, run) => run());
    expect(text(await handlers.web({ question: 'x' }, {}))).toMatch(/web done/);

    gate.tainted.mockReturnValue(true);
    gate.guard.mockResolvedValue(REFUSED);
    for (const name of GATED_TOOLS)
      expect(text(await handlers[name]({ id: '1' }, {}))).toMatch(/Not done/);
    expect(gate.guard).toHaveBeenCalledTimes(GATED_TOOLS.length + 1);
    expect(ran).toEqual(['web']);
    expect(state.turnHandovers.gateAsked).toBe(true);
    // chat_log is not gated
    expect(text(await handlers.chat_log({}, {}))).toMatch(/chat_log done/);

    gate.guard.mockImplementation((_description, run) => run());
    expect(text(await handlers.plan_write({ name: 'p.md' }, {}))).toMatch(/plan_write done/);
  });
});
