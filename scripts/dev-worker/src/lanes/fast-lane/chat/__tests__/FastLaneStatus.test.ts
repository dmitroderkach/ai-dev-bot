import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mock, type MockProxy } from 'vitest-mock-extended';
import { AwsClients } from '../../../../clients/aws/AwsClients';
import { StateStore } from '../../../../clients/aws/StateStore';
import { BestEffort } from '../../../../core/BestEffort';
import { Config } from '../../../../core/Config';
import type { Container } from '../../../../di/container';
import { ScheduledTaskStore } from '../../../../services/schedule/ScheduledTaskStore';
import { GeminiSpeechBudget } from '../../../../services/voice/GeminiSpeechBudget';
import { VoiceService } from '../../../../services/VoiceService';
import { createTestContainer, useRealTimers } from '../../../../test-utils';
import { MemoryS3 } from '../../../../test-utils/MemoryS3';
import { STATUS_KEY, type StatusRecord } from '../../../../utils/state/StatusView';
import { FastLaneSession } from '../../session/FastLaneSession';
import { FastLaneState } from '../../session/FastLaneState';
import { FastLaneStatus } from '../FastLaneStatus';

const NOW = new Date('2026-12-07T10:00:00.000Z');
const TEST_BUCKET = 'bucket';
/** The candidate function's own variable (modules/stack/candidate.tf): only the template's own stack has it. */
const CANDIDATE_LANE_ENV = { CANDIDATE_LANE: '1' };
const CANDIDATE_MARK = '🧪';

/**
 * The fast lane's pinned status and candidate mode: only the candidate function (the template's own stack,
 * modules/stack/candidate.tf) carries CANDIDATE_LANE and shows 🧪; the fast lane of a project on the template has no
 * candidate environment at all and never shows it.
 */
describe('FastLaneStatus', () => {
  let container: Container;
  let bucket: MemoryS3;
  let voice: MockProxy<VoiceService>;
  let speechBudget: MockProxy<GeminiSpeechBudget>;
  let scheduled: MockProxy<ScheduledTaskStore>;
  let session: MockProxy<FastLaneSession>;

  beforeEach(() => {
    vi.useFakeTimers({ now: NOW });
    container = createTestContainer();
    bucket = new MemoryS3();
    const aws = mock<AwsClients>();
    aws.s3.mockReturnValue(bucket as never);
    const bestEffort = mock<BestEffort>();
    bestEffort.run.mockImplementation((_call, action) => action());
    voice = mock<VoiceService>();
    speechBudget = mock<GeminiSpeechBudget>();
    scheduled = mock<ScheduledTaskStore>();
    session = mock<FastLaneSession>();
    container.bind(AwsClients).toInstance(aws);
    container.bind(BestEffort).toInstance(bestEffort);
    container.bind(StateStore).toSelf();
    container.bind(VoiceService).toInstance(voice);
    container.bind(GeminiSpeechBudget).toInstance(speechBudget);
    container.bind(ScheduledTaskStore).toInstance(scheduled);
    container.bind(FastLaneSession).toInstance(session);
    container.bind(FastLaneState).toInstance(new FastLaneState());
    container.bind(FastLaneStatus).toSelf();
  });

  afterEach(useRealTimers);

  /** The status of a fast lane with `env` (STATE_BUCKET set). */
  const statusWith = (env: Record<string, string>): FastLaneStatus => {
    container.bind(Config).toInstance(new Config({ STATE_BUCKET: TEST_BUCKET, ...env }));
    session.contextUsage.mockResolvedValue(null);
    speechBudget.speechUsage.mockResolvedValue(null);
    scheduled.readAll.mockResolvedValue([]);
    return container.get(FastLaneStatus);
  };
  const record = (): StatusRecord => JSON.parse(bucket.read(STATUS_KEY) ?? '{}') as StatusRecord;

  it('the fast lane of a project on the template (no candidate environment) never shows candidate mode', async () => {
    const body = await statusWith({}).body();

    expect(record().fastLane).not.toHaveProperty('candidate');
    // Neither the worker's nor this lane's mark (status.candidate: ' · 🧪 candidate')
    expect(body).not.toContain(CANDIDATE_MARK);
  });

  it("the template's candidate function shows it", async () => {
    const body = await statusWith(CANDIDATE_LANE_ENV).body();

    expect(record().fastLane).toMatchObject({ candidate: true });
    expect(body).toContain(CANDIDATE_MARK);
  });
});
