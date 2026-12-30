import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mock, type MockProxy } from 'vitest-mock-extended';
import { ClaudeSdk } from '../../../../clients/ClaudeSdk';
import { WORKER } from '../../../../constants/worker';
import { BestEffort } from '../../../../core/BestEffort';
import { Config } from '../../../../core/Config';
import { FailureReporter } from '../../../../core/FailureReporter';
import { Translator } from '../../../../i18n/Translator';
import { AnthropicTokenProxy } from '../../../../services/AnthropicTokenProxy';
import { VoiceTriggers } from '../../../../services/voice/VoiceTriggers';
import { ClaudeTokenIdentity } from '../../../../services/limits/ClaudeTokenIdentity';
import { Chat } from '../../../../services/chat/Chat';
import { Interactions } from '../../../../services/chat/Interactions';
import type { Container } from '../../../../di/container';
import { createTestContainer } from '../../../../test-utils';
import { ownerReason } from '../../../../utils/OwnerErrorText';
import { AgentsView } from '../../background/AgentsView';
import { BackgroundTasks } from '../../background/BackgroundTasks';
import { ClaudeInput } from '../ClaudeInput';
import { ClaudeSessionRunner } from '../ClaudeSessionRunner';
import { RateLimits } from '../../turns/RateLimits';
import { SavedPlans } from '../../chat/SavedPlans';
import { SideProjects } from '../SideProjects';
import { ToolPermissions } from '../../turns/ToolPermissions';
import { TurnTracker } from '../../turns/TurnTracker';
import { WorkerActivity } from '../../WorkerActivity';
import { WorkerSettings } from '../../settings/WorkerSettings';
import { WorkerState } from '../WorkerState';
import { SimulatedLimitState } from '../../../../services/limits/SimulatedLimitState';
import { LIMIT_SIMULATION } from '../../../../constants/limits';
import { bindWorkerPaths } from '../../__tests__/__mocks__/WorkerPaths.mock';

const SESSION_ID = 'session-1';
const SAVED_SESSION = 'saved-session';
const MODEL = 'opus';
const TOOL_ID = 'tool-1';
const PLAN_TOOL_ID = 'plan-1';
const TASK_ID = 'task-1';
const BLOCK_REASON = 'deletes the repository';
const CRASH = 'Claude Code process exited with code 1';
const TOKEN = 'oauth-token';
const PROJECTS_NOTE = '## Side projects of the test';
const PROXY_URL = 'http://127.0.0.1:9999';
const PLACEHOLDER = 'placeholder-token';
const SUCCESS = { type: 'result', subtype: 'success', result: 'done' };
/** A turn the plan limit refused, and the reset its synthetic message gives (2026-12-07 02:51:35 UTC). */
const REFUSED = { type: 'result', subtype: 'success', is_error: true, result: 'limit' };
const RESET_SECONDS = 1796611895;

/** One stream message of the Agent SDK as the worker reads it. */
type StreamMessage = Record<string, unknown>;

/** What a session's stream does: its messages, then an end (`stop`: the run is stopping) or an error. */
interface Run {
  messages: StreamMessage[];
  stop?: boolean;
  error?: string;
}

/** The worker's ONE Claude session: its stream turned into turns, steps, modes, limits; resumed after an end. */
describe('ClaudeSessionRunner', () => {
  let container: Container;
  let runner: ClaudeSessionRunner;
  let state: WorkerState;
  let sdk: MockProxy<ClaudeSdk>;
  let proxy: MockProxy<AnthropicTokenProxy>;
  let settings: MockProxy<WorkerSettings>;
  let turns: MockProxy<TurnTracker>;
  let limits: MockProxy<RateLimits>;
  let agents: MockProxy<AgentsView>;
  let background: MockProxy<BackgroundTasks>;
  let interactions: MockProxy<Interactions>;
  let activity: MockProxy<WorkerActivity>;
  let chat: MockProxy<Chat>;
  let failures: MockProxy<FailureReporter>;
  let simulated: MockProxy<SimulatedLimitState>;
  let projects: MockProxy<SideProjects>;
  let i18n: Translator;
  let runs: Run[];

  /** A session over the runs given, in order (each sdk.query call takes the next one). */
  function stream(run: Run): AsyncGenerator<StreamMessage> {
    return (async function* () {
      for (const message of run.messages) yield message;
      if (run.stop) state.requestStop('idle');
      if (run.error) throw new Error(run.error);
    })();
  }

  beforeEach(() => {
    container = createTestContainer();
    bindWorkerPaths(container);
    state = new WorkerState();
    sdk = mock<ClaudeSdk>();
    proxy = mock<AnthropicTokenProxy>();
    settings = mock<WorkerSettings>();
    turns = mock<TurnTracker>();
    limits = mock<RateLimits>();
    agents = mock<AgentsView>();
    background = mock<BackgroundTasks>();
    interactions = mock<Interactions>();
    activity = mock<WorkerActivity>();
    chat = mock<Chat>();
    failures = mock<FailureReporter>();
    const plans = mock<SavedPlans>();
    plans.promptNote.mockReturnValue('');
    projects = mock<SideProjects>();
    projects.promptNote.mockReturnValue('');
    const bestEffort = mock<BestEffort>();
    bestEffort.run.mockImplementation((_call, action) => action());
    settings.currentMode.mockReturnValue('bypass');
    settings.workerAutoCompact.mockReturnValue(null);
    runs = [];
    sdk.query.mockImplementation(
      () => stream(runs.shift() ?? { messages: [], stop: true }) as never
    );
    container.bind(WorkerState).toInstance(state);
    container.bind(ClaudeSdk).toInstance(sdk);
    container.bind(ClaudeInput).toSelf();
    container.bind(VoiceTriggers).toSelf();
    container.bind(AnthropicTokenProxy).toInstance(proxy);
    container.bind(ClaudeTokenIdentity).toSelf();
    container.bind(WorkerSettings).toInstance(settings);
    container.bind(ToolPermissions).toInstance(mock<ToolPermissions>());
    container.bind(TurnTracker).toInstance(turns);
    container.bind(RateLimits).toInstance(limits);
    container.bind(AgentsView).toInstance(agents);
    container.bind(BackgroundTasks).toInstance(background);
    container.bind(SavedPlans).toInstance(plans);
    container.bind(SideProjects).toInstance(projects);
    container.bind(WorkerActivity).toInstance(activity);
    container.bind(Interactions).toInstance(interactions);
    container.bind(Chat).toInstance(chat);
    container.bind(BestEffort).toInstance(bestEffort);
    container.bind(FailureReporter).toInstance(failures);
    simulated = mock<SimulatedLimitState>({ enabled: false });
    container.bind(SimulatedLimitState).toInstance(simulated);
    container.bind(ClaudeSessionRunner).toSelf();
    runner = container.get(ClaudeSessionRunner);
    i18n = container.get(Translator);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  /** The options of the n-th sdk.query call. */
  const options = (call = 0) => sdk.query.mock.calls[call][0].options as Record<string, unknown>;

  describe('the session', () => {
    it("starts with the worker's model, mode and the saved session, and ends with the run", async () => {
      state.meta = { sessionId: SAVED_SESSION, model: MODEL };
      runs.push({ messages: [], stop: true });

      await runner.keepSession();

      expect(sdk.query).toHaveBeenCalledTimes(1);
      expect(options()).toMatchObject({
        model: MODEL,
        resume: SAVED_SESSION,
        permissionMode: 'default',
        forwardSubagentText: true,
      });
    });

    it('a resumed session gets the prompt and the tools of this version, not the recorded ones', async () => {
      state.meta = { sessionId: SAVED_SESSION };
      runs.push({ messages: [], stop: true });
      projects.promptNote.mockReturnValue(PROJECTS_NOTE);
      await runner.keepSession();
      expect(options().systemPrompt).toMatchObject({
        preset: 'claude_code',
        snapshot: false,
        append: expect.stringContaining(PROJECTS_NOTE),
      });
    });

    it('through the token proxy when it runs: its URL and the placeholder, never the token', async () => {
      Object.assign(proxy, { started: true, url: PROXY_URL, placeholder: PLACEHOLDER });
      runs.push({ messages: [], stop: true });
      await runner.keepSession();
      expect(options().env).toMatchObject({
        ANTHROPIC_BASE_URL: PROXY_URL,
        CLAUDE_CODE_OAUTH_TOKEN: PLACEHOLDER,
      });
    });

    it('an unexpected end: said, the turn and the questions dropped, resumed from the session id', async () => {
      runs.push({
        messages: [{ type: 'system', subtype: 'init', session_id: SESSION_ID }],
        error: CRASH,
      });
      runs.push({ messages: [], stop: true });

      await runner.keepSession();

      expect(chat.say).toHaveBeenCalledWith(
        i18n.t('worker.sessionRestarting', { reason: ownerReason(i18n, new Error(CRASH)) })
      );
      expect(turns.onSessionLost).toHaveBeenCalledTimes(1);
      expect(background.onSessionLost).toHaveBeenCalled();
      expect(interactions.abortAll).toHaveBeenCalled();
      expect(activity.publishActivity).toHaveBeenCalledWith(false);
      expect(options(1)).toMatchObject({ resume: SESSION_ID });
    });

    it('an unexpected end: the voice of a message it had read ends with it, an unread one keeps its own', async () => {
      const input = container.get<ClaudeInput>(ClaudeInput);
      const triggers = container.get<VoiceTriggers>(VoiceTriggers);
      const read = input.send('read by the lost session');
      triggers.sent(read, 'voice');
      sdk.query.mockImplementationOnce(
        ({ prompt }) =>
          (async function* (): AsyncGenerator<StreamMessage> {
            await (prompt as AsyncGenerator).next();
            yield { type: 'system', subtype: 'init', session_id: SESSION_ID };
            triggers.sent(input.send('unread'), 'voice');
            throw new Error(CRASH);
          })() as never
      );
      runs.push({ messages: [], stop: true });

      await runner.keepSession();

      expect(triggers.take([read])).toBeNull();
      expect(triggers.take(input.unread())).toBe('voice');
    });

    it('the saved session is gone: a new one, said', async () => {
      state.meta = { sessionId: SAVED_SESSION };
      runs.push({ messages: [], error: 'No conversation found with session ID' });
      runs.push({ messages: [], stop: true });

      await runner.keepSession();

      expect(chat.say).toHaveBeenCalledWith(i18n.t('worker.sessionNotFound'));
      expect(options(1)).not.toHaveProperty('resume');
    });

    it('failing again and again: said once more and the worker stops', async () => {
      for (let i = 0; i <= WORKER.MAX_SESSION_RESTARTS; i++)
        runs.push({ messages: [], error: CRASH });

      await runner.keepSession();

      expect(chat.say).toHaveBeenLastCalledWith(
        i18n.t('worker.sessionCrashLoop', { reason: ownerReason(i18n, new Error(CRASH)) })
      );
      expect(state.stopReason).toBe('crash');
    });

    it('a message that fails is reported and the session goes on', async () => {
      turns.finishTurn.mockRejectedValueOnce(new Error('Telegram refused'));
      runs.push({ messages: [SUCCESS, SUCCESS], stop: true });

      await runner.keepSession();

      expect(failures.critical).toHaveBeenCalledWith(
        expect.objectContaining({ what: 'failure.sessionMessage' })
      );
      expect(turns.finishTurn).toHaveBeenCalledTimes(2);
    });
  });

  describe('the stream', () => {
    /** One session over these messages. */
    async function play(...messages: StreamMessage[]): Promise<void> {
      runs.push({ messages, stop: true });
      await runner.keepSession();
    }

    it('a tool call: a turn step, kept as a foreground call; its result ends it', async () => {
      await play(
        {
          type: 'assistant',
          session_id: SESSION_ID,
          message: {
            content: [{ type: 'tool_use', id: TOOL_ID, name: 'Bash', input: { command: 'ls' } }],
          },
        },
        {
          type: 'user',
          message: {
            content: [
              { type: 'tool_result', tool_use_id: TOOL_ID, content: 'a.ts', is_error: true },
            ],
          },
        }
      );
      expect(state.meta?.sessionId).toBe(SESSION_ID);
      expect(turns.ensureTurn).toHaveBeenCalled();
      expect(turns.onToolUse).toHaveBeenCalledExactlyOnceWith('Bash: ls', {
        id: TOOL_ID,
        name: 'Bash',
        input: { command: 'ls' },
      });
      expect(turns.onToolResult).toHaveBeenCalledExactlyOnceWith(TOOL_ID, 'a.ts', true);
      expect(state.toolCalls.get(TOOL_ID)?.name).toBe('Bash');
      expect(state.foregroundToolIds.has(TOOL_ID)).toBe(false);
      expect(agents.onAgentToolResult).toHaveBeenCalledWith(TOOL_ID);
    });

    it("Claude Code's refusal by the plan limit (synthetic): its exact reset kept, no turn step, no ⏳", async () => {
      const info = { status: 'rejected', resetsAt: RESET_SECONDS, rateLimitType: 'five_hour' };
      await play(
        {
          type: 'assistant',
          message: {
            model: '<synthetic>',
            content: [{ type: 'text', text: "You've hit your 5-hour limit · resets 2:51am (UTC)" }],
          } as never,
          error: 'rate_limit',
          api_error: 'usage_limit_reached',
          api_error_params: { rate_limit_info: info },
        },
        REFUSED
      );
      expect(limits.onRateLimit).toHaveBeenCalledWith(info);
      expect(turns.ensureTurn).not.toHaveBeenCalled();
      expect(turns.finishTurn).toHaveBeenCalledWith(REFUSED);
    });

    it("a subagent's messages, its tool results too, go to its view only", async () => {
      await play(
        { type: 'assistant', agent_id: TASK_ID, message: { content: [] } },
        {
          type: 'user',
          agent_id: TASK_ID,
          message: { content: [{ type: 'tool_result', tool_use_id: TOOL_ID, content: 'x' }] },
        }
      );
      expect(agents.onSubagentMessage.mock.calls.map(([{ type }]) => type)).toEqual([
        'assistant',
        'user',
      ]);
      expect(turns.ensureTurn).not.toHaveBeenCalled();
      expect(turns.onToolResult).not.toHaveBeenCalled();
    });

    it('a background launch is not the end of the subagent', async () => {
      await play({
        type: 'user',
        tool_use_result: { status: 'async_launched' },
        message: { content: [{ type: 'tool_result', tool_use_id: TOOL_ID }] },
      });
      expect(agents.onAgentToolResult).not.toHaveBeenCalled();
    });

    it('a call the auto mode classifier refused is shown with its reason', async () => {
      await play(
        {
          type: 'assistant',
          message: { content: [{ type: 'tool_use', id: TOOL_ID, name: 'Bash', input: {} }] },
        },
        {
          type: 'user',
          message: {
            content: [
              {
                type: 'tool_result',
                tool_use_id: TOOL_ID,
                is_error: true,
                content: `Denied by the Claude Code auto mode classifier. Reason: ${BLOCK_REASON}`,
              },
            ],
          },
        }
      );
      expect(chat.say).toHaveBeenCalledWith(
        expect.stringContaining(i18n.t('worker.classifierReason', { reason: BLOCK_REASON })),
        { silent: true }
      );
    });

    it("Claude entering plan mode itself: the owner's mode follows after the tool's result", async () => {
      await play(
        {
          type: 'assistant',
          message: { content: [{ type: 'tool_use', id: PLAN_TOOL_ID, name: 'EnterPlanMode' }] },
        },
        { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: PLAN_TOOL_ID }] } }
      );
      expect(settings.setMode).toHaveBeenCalledWith('plan', {
        quiet: true,
        apply: false,
        announce: 'self',
      });
      expect(state.modeAfterTool.size).toBe(0);
    });

    it('a mode the owner chose for a tool is set after its result', async () => {
      state.modeAfterTool.set(TOOL_ID, 'manual');
      await play({
        type: 'user',
        message: { content: [{ type: 'tool_result', tool_use_id: TOOL_ID }] },
      });
      expect(settings.setMode).toHaveBeenCalledWith('manual', { quiet: true });
    });

    it('status, limits, tasks, init and the result go to their owners', async () => {
      const tasks = [{ task_id: TASK_ID }];
      await play(
        { type: 'system', subtype: 'status', permissionMode: 'plan' },
        { type: 'rate_limit_event', rate_limit_info: { status: 'allowed' } },
        { type: 'system', subtype: 'task_started', task_id: TASK_ID },
        { type: 'system', subtype: 'task_notification', task_id: TASK_ID },
        { type: 'system', subtype: 'init', model: MODEL },
        { type: 'system', subtype: 'background_tasks_changed', tasks },
        SUCCESS
      );
      expect(settings.syncSdkMode).toHaveBeenCalledWith('plan');
      expect(limits.onRateLimit).toHaveBeenCalledWith({ status: 'allowed' });
      expect(state.taskStarts.has(TASK_ID)).toBe(true);
      // What a turn Claude starts by itself is for (a plan limit that refuses it sends it again)
      expect(state.turnNotifications).toEqual([`[Background task ${TASK_ID} finished]`]);
      expect(agents.onTaskEvent).toHaveBeenCalledTimes(2);
      expect(state.sessionModel).toBe(MODEL);
      expect(background.onTasksChanged).toHaveBeenCalledWith(tasks);
      expect(agents.onLiveTasks).toHaveBeenCalledWith(tasks);
      expect(turns.finishTurn).toHaveBeenCalledWith(SUCCESS);
    });
  });

  describe('startProxy', () => {
    it('no token, or the proxy turned off: not started', async () => {
      await runner.startProxy();
      expect(proxy.start).not.toHaveBeenCalled();
    });

    it('with the subscription token: started with it; the plan limits are known as that token’s', async () => {
      container.bind(Config).toInstance(new Config({ CLAUDE_CODE_OAUTH_TOKEN: TOKEN }));
      container.bind(ClaudeSessionRunner).toSelf();
      runner = container.get(ClaudeSessionRunner);
      await runner.startProxy();
      expect(proxy.start).toHaveBeenCalledWith(TOKEN);
      const identity = container.get<ClaudeTokenIdentity>(ClaudeTokenIdentity);
      expect(identity.current).toMatch(/^[0-9a-f]+$/);
      expect(TOKEN).not.toContain(String(identity.current));
      // Not the template's own stack: no simulated limit is read
      expect(simulated.load).not.toHaveBeenCalled();
    });

    it("the template's own stack: a simulated limit that still lasts is read for this run's proxy", async () => {
      container.bind(Config).toInstance(new Config({ CLAUDE_CODE_OAUTH_TOKEN: TOKEN }));
      container.bind(SimulatedLimitState).toInstance(mock<SimulatedLimitState>({ enabled: true }));
      container.bind(ClaudeSessionRunner).toSelf();
      runner = container.get(ClaudeSessionRunner);
      await runner.startProxy();
      const own = container.get<MockProxy<SimulatedLimitState>>(SimulatedLimitState);
      expect(own.load).toHaveBeenCalledExactlyOnceWith(LIMIT_SIMULATION.WORKER_KEY);
    });
  });
});
