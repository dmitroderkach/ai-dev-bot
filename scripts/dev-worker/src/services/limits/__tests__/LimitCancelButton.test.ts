import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mock, type MockProxy } from 'vitest-mock-extended';
import { AwsClients } from '../../../clients/aws/AwsClients';
import { StateStore } from '../../../clients/aws/StateStore';
import { BestEffort } from '../../../core/BestEffort';
import { Config } from '../../../core/Config';
import { LIMIT_CONTINUATION } from '../../../constants/limits';
import { Translator } from '../../../i18n/Translator';
import { createTestContainer, useRealTimers } from '../../../test-utils';
import { MemoryS3 } from '../../../test-utils/MemoryS3';
import type { LimitContinuation } from '../../../types/limits';
import { scheduledKey } from '../../../utils/schedule/ScheduledRecords';
import { Chat } from '../../chat/Chat';
import { ClaudeLimitText } from '../../chat/ClaudeLimitText';
import { OwnerTimeZone } from '../../chat/OwnerTimeZone';
import { ScheduledTaskStore } from '../../schedule/ScheduledTaskStore';
import { ClaudeTokenIdentity } from '../ClaudeTokenIdentity';
import { LimitCancelButton } from '../LimitCancelButton';
import { LimitContinuationStore } from '../LimitContinuationStore';

const MS_PER_SECOND = 1000;
const NOW = Date.parse('2026-12-07T11:34:46Z');
const NOW_SECONDS = NOW / MS_PER_SECOND;
const TASK_ID = '20261207T113430-14579';
const BUTTON_MESSAGE_ID = 77;
/** The owner's refused message the continuation began with (no task interrupted): its queue. */
const RECORD: LimitContinuation = {
  state: 'active',
  limitType: 'five_hour',
  resetsAt: NOW_SECONDS + 3 * 60,
  continueAt: NOW_SECONDS + 4 * 60,
  taskId: TASK_ID,
  steps: 0,
  queueOnly: true,
  createdAt: '2026-12-07T11:34:30.000Z',
  queue: [{ text: 'тест', date: NOW_SECONDS - 16, message_id: 5 }],
};
const BUTTON_RESET = String(RECORD.resetsAt);

/** "✖️ Don't continue", the same whichever lane takes the press: the shared record cancelled, the answer once. */
describe('LimitCancelButton', () => {
  let bucket: MemoryS3;
  let chat: MockProxy<Chat>;
  let workerBusy: ReturnType<typeof vi.fn<() => Promise<boolean>>>;
  let button: LimitCancelButton;
  let i18n: Translator;

  function build(objects: Record<string, unknown>): void {
    const container = createTestContainer();
    bucket = new MemoryS3(
      Object.fromEntries(
        Object.entries(objects).map(([key, value]) => [key, JSON.stringify(value)])
      )
    );
    const aws = mock<AwsClients>();
    aws.s3.mockReturnValue(bucket as never);
    chat = mock<Chat>();
    const bestEffort = mock<BestEffort>();
    bestEffort.run.mockImplementation((_call, action) => action());
    container.bind(BestEffort).toInstance(bestEffort);
    container.bind(AwsClients).toInstance(aws);
    container.bind(Config).toInstance(new Config({ STATE_BUCKET: 'bucket' }));
    container.bind(Chat).toInstance(chat);
    for (const service of [
      StateStore,
      ScheduledTaskStore,
      ClaudeTokenIdentity,
      LimitContinuationStore,
      OwnerTimeZone,
      ClaudeLimitText,
      LimitCancelButton,
    ])
      container.bind(service).toSelf();
    button = container.get(LimitCancelButton);
    i18n = container.get(Translator);
  }

  beforeEach(() => {
    vi.useFakeTimers({ now: NOW });
    workerBusy = vi.fn<() => Promise<boolean>>().mockResolvedValue(false);
    build({ [LIMIT_CONTINUATION.KEY]: RECORD, [scheduledKey(TASK_ID)]: { id: TASK_ID } });
  });

  afterEach(useRealTimers);

  const record = (): LimitContinuation =>
    JSON.parse(String(bucket.read(LIMIT_CONTINUATION.KEY))) as LimitContinuation;

  it('the continuation cancelled: the queue dropped, its scheduled task removed, the button removed, said once', async () => {
    await button.press(BUTTON_MESSAGE_ID, BUTTON_RESET, workerBusy);

    expect(record()).toMatchObject({ state: 'cancelled', queue: [], taskId: TASK_ID });
    expect(bucket.read(scheduledKey(TASK_ID))).toBeNull();
    expect(chat.editButtons).toHaveBeenCalledWith(BUTTON_MESSAGE_ID);
    expect(chat.say).toHaveBeenCalledTimes(1);
    expect(chat.say).toHaveBeenCalledWith(i18n.plural('worker.limitCancelledMessages', 1));
    // Whether the worker is in a turn does not matter for a cancel
    expect(workerBusy).not.toHaveBeenCalled();
  });

  it('in Ukrainian, never the stale-question line', async () => {
    i18n.setLanguage('uk');
    await button.press(BUTTON_MESSAGE_ID, BUTTON_RESET, workerBusy);

    expect(chat.say).toHaveBeenCalledWith(i18n.plural('worker.limitCancelledMessages', 1));
    expect(chat.say).not.toHaveBeenCalledWith(i18n.t('chat.questionStale'));
  });

  it('pressed again (or Telegram retries): only the button removed', async () => {
    await button.press(BUTTON_MESSAGE_ID, BUTTON_RESET, workerBusy);
    await button.press(BUTTON_MESSAGE_ID, BUTTON_RESET, workerBusy);

    expect(chat.say).toHaveBeenCalledTimes(1);
    expect(chat.editButtons).toHaveBeenCalledTimes(2);
  });

  it('the continuation has run: "too late" while the worker is in a turn, "nothing to cancel" otherwise', async () => {
    build({ [LIMIT_CONTINUATION.KEY]: { ...RECORD, state: 'done', taskId: null, queue: [] } });

    workerBusy.mockResolvedValueOnce(true);
    await button.press(BUTTON_MESSAGE_ID, BUTTON_RESET, workerBusy);
    await button.press(BUTTON_MESSAGE_ID, BUTTON_RESET, workerBusy);

    expect(chat.say).toHaveBeenNthCalledWith(1, i18n.t('worker.limitCancelStarted'));
    expect(chat.say).toHaveBeenNthCalledWith(2, i18n.t('worker.limitCancelStale'));
    expect(record().state).toBe('done');
  });

  describe("/scheduled's cancel", () => {
    it("the continuation's task: the continuation cancelled, its queue dropped, said (the caller removes the task)", async () => {
      expect(await button.cancelFromScheduled(TASK_ID)).toBe(true);

      expect(record()).toMatchObject({ state: 'cancelled', queue: [] });
      expect(chat.say).toHaveBeenCalledWith(i18n.plural('worker.limitCancelledMessages', 1));
    });

    it('another task, a continuation no longer active, or none: nothing cancelled, nothing said', async () => {
      expect(await button.cancelFromScheduled('20261207T090000-1')).toBe(false);
      expect(record().state).toBe('active');

      build({ [LIMIT_CONTINUATION.KEY]: { ...RECORD, state: 'cancelled', queue: [] } });
      expect(await button.cancelFromScheduled(TASK_ID)).toBe(false);
      build({});
      expect(await button.cancelFromScheduled(TASK_ID)).toBe(false);

      expect(chat.say).not.toHaveBeenCalled();
    });
  });

  it('no record, or the button without a reset: nothing to cancel (no record) / the active one (no reset)', async () => {
    build({});
    await button.press(BUTTON_MESSAGE_ID, BUTTON_RESET, workerBusy);
    expect(chat.say).toHaveBeenCalledWith(i18n.t('worker.limitCancelStale'));

    build({ [LIMIT_CONTINUATION.KEY]: RECORD });
    await button.press(BUTTON_MESSAGE_ID, undefined, workerBusy);
    expect(record().state).toBe('cancelled');
  });
});
