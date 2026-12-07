/**
 * Ported from shared-state-writes.test.mjs (expectations unchanged). Objects both lanes write: voice transcripts and the
 * speech budget record, written with conditional read-modify-writes so neither lane drops the other's change.
 */
import { describe, expect, it } from 'vitest';
import { mock } from 'vitest-mock-extended';
import { AwsClients } from '../../../clients/aws/AwsClients';
import { StateStore } from '../../../clients/aws/StateStore';
import { BestEffort } from '../../../core/BestEffort';
import { Config } from '../../../core/Config';
import { Chat } from '../Chat';
import { IncomingAssembler } from '../IncomingAssembler';
import { VoiceService } from '../../VoiceService';
import { createTestContainer } from '../../../test-utils';
import { MemoryS3 } from '../../../test-utils/MemoryS3';
import type { SpeechUsage } from '../../../types/progress';
import { mergeSpeechUsage } from '../../../utils/voice/SpeechBudget';

interface S3Command {
  constructor: { name: string };
  input?: { Key?: string };
}

/** An in-memory bucket where another writer changes `key` right before our first write to it (the race). */
function racingBucket(
  initial: Record<string, string>,
  key: string,
  otherWrite: (text: string | null) => string
): MemoryS3 {
  const bucket = new MemoryS3(initial);
  const send = bucket.send.bind(bucket);
  let raced = false;
  bucket.send = async (command: S3Command) => {
    if (!raced && command.constructor.name === 'PutObjectCommand' && command.input?.Key === key) {
      raced = true;
      bucket.objects.set(key, { text: otherWrite(bucket.read(key)), etag: '"other-writer"' });
    }
    return send(command);
  };
  return bucket;
}

function storeOver(bucket: MemoryS3) {
  const aws = mock<AwsClients>();
  aws.s3.mockReturnValue(bucket as never);
  const bestEffort = mock<BestEffort>();
  bestEffort.run.mockImplementation((_call, action) => action());
  const container = createTestContainer();
  container.bind(Config).toInstance(new Config({ STATE_BUCKET: 'b' }));
  container.bind(AwsClients).toInstance(aws);
  container.bind(BestEffort).toInstance(bestEffort);
  container.bind(StateStore).toSelf();
  container.bind(Chat).toInstance(mock<Chat>());
  container.bind(VoiceService).toInstance(mock<VoiceService>());
  container.bind(IncomingAssembler).toSelf();
  return {
    store: container.get<StateStore>(StateStore),
    incoming: container.get<IncomingAssembler>(IncomingAssembler),
  };
}

describe('shared state writes', () => {
  it('voice transcripts: the other lane writes between our read and write, both transcripts are kept', async () => {
    const key = 'state/voice-transcripts.json';
    const bucket = racingBucket({ [key]: JSON.stringify({ 10: 'old' }) }, key, (text) =>
      JSON.stringify({ ...JSON.parse(String(text)), 11: 'from the fast lane' })
    );
    const { incoming } = storeOver(bucket);
    await incoming.keepVoiceTranscript(12, 'from the worker');
    expect(JSON.parse(String(bucket.read(key)))).toEqual({
      10: 'old',
      11: 'from the fast lane',
      12: 'from the worker',
    });
  });

  it('speech budget: a racing save keeps the newest figure and the flags of both writers', async () => {
    const key = 'state/voice-usage.json';
    const period = '2026-11-01T00:00:00Z';
    const older = { period, usd: 2, budget: 10, updatedAt: '2026-11-16T10:00:00Z' };
    const newer = { period, usd: 8.5, budget: 10, updatedAt: '2026-11-16T12:00:00Z' };
    // The other lane saved a newer figure and its 80% warning while we saved our older figure marked exhausted
    const bucket = racingBucket({ [key]: JSON.stringify(older) }, key, () =>
      JSON.stringify({ ...newer, warned: period })
    );
    const { store } = storeOver(bucket);
    await store.updateJson<SpeechUsage & Record<string, unknown>>(
      key,
      (current: SpeechUsage & Record<string, unknown>) =>
        mergeSpeechUsage(current, { ...older, exhausted: period }) as SpeechUsage &
          Record<string, unknown>
    );
    expect(JSON.parse(String(bucket.read(key)))).toEqual({
      ...newer,
      warned: period,
      exhausted: period,
    });
  });

  it('mergeSpeechUsage: newest figure, flags of either record, no figure going back in time', () => {
    const p1 = '2026-10-01T00:00:00Z';
    const p2 = '2026-11-01T00:00:00Z';
    const oct = { period: p1, usd: 9, budget: 10, updatedAt: '2026-10-31T20:00:00Z', warned: p1 };
    const nov = { period: p2, usd: 1, budget: 10, updatedAt: '2026-11-16T09:00:00Z' };
    // A new period wins; last month's warning does not carry over
    expect(mergeSpeechUsage(oct, nov)).toEqual(nov);
    // An older record saved after a newer one does not replace it
    expect(mergeSpeechUsage(nov, oct)).toEqual(nov);
    // The same figure: the flags of both
    expect(mergeSpeechUsage({ ...nov, warned: p2 }, { ...nov, exhausted: p2 })).toEqual({
      ...nov,
      warned: p2,
      exhausted: p2,
    });
    // staleNoted only for the figure kept
    expect(mergeSpeechUsage({ ...nov, staleNoted: nov.updatedAt }, nov)?.staleNoted).toBe(
      nov.updatedAt
    );
    // No figure yet: the earliest waitingSince
    expect(
      mergeSpeechUsage(
        { waitingSince: '2026-11-10T00:00:00Z' },
        { waitingSince: '2026-11-16T00:00:00Z' }
      )
    ).toEqual({ waitingSince: '2026-11-10T00:00:00Z' });
    // A missing object reads as {} in updateJson
    expect(mergeSpeechUsage({}, nov)).toEqual(nov);
    expect(mergeSpeechUsage(nov, null)).toBe(nov);
  });
});
