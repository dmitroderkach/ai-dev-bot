import { beforeEach, describe, expect, it } from 'vitest';
import { GetObjectCommand, ListObjectsV2Command, PutObjectCommand } from '@aws-sdk/client-s3';
import { StateStore } from '../StateStore';
import { AwsClients } from '../AwsClients';
import { Config } from '../../../core/Config';
import { AWS } from '../../../constants/aws';
import { StateConflictError } from '../../../errors/StateConflictError';
import { StateStoreError } from '../../../errors/StateStoreError';
import { createTestContainer } from '../../../test-utils';
import { awsError, createAwsClientsMock, type AwsSends } from './__mocks__/AwsClients.mock';

const BUCKET = 'state-bucket';
const FORBIDDEN = 403;
const NOT_FOUND = 404;
const PRECONDITION_FAILED = 412;
const SERVER_ERROR = 500;
const object = (text: string, etag: string) => ({
  Body: { transformToString: async () => text },
  ETag: etag,
});

describe('StateStore', () => {
  let store: StateStore;
  let sends: AwsSends;

  beforeEach(() => {
    const mocked = createAwsClientsMock();
    sends = mocked.sends;
    const container = createTestContainer();
    container.bind(AwsClients).toInstance(mocked.aws);
    container.bind(Config).toInstance(new Config({ STATE_BUCKET: BUCKET }));
    container.bind(StateStore).toSelf();
    store = container.get<StateStore>(StateStore);
  });

  it('reads an object with its ETag', async () => {
    sends.s3.mockResolvedValueOnce(object('{"a":1}', '"e1"'));
    await expect(store.getObject('k')).resolves.toEqual({ text: '{"a":1}', etag: '"e1"' });
    const command = sends.s3.mock.calls[0][0] as GetObjectCommand;
    expect(command.input).toEqual({ Bucket: BUCKET, Key: 'k' });
  });

  it('gives null for a missing object', async () => {
    sends.s3.mockRejectedValueOnce(awsError('NoSuchKey', NOT_FOUND));
    await expect(store.getJson('k')).resolves.toBeNull();
  });

  it('AccessDenied is a failure, or a missing object for a reader that may only GetObject the key', async () => {
    sends.s3.mockRejectedValueOnce(awsError('AccessDenied', FORBIDDEN));
    await expect(store.getJson('k')).rejects.toBeInstanceOf(StateStoreError);
    sends.s3.mockRejectedValueOnce(awsError('AccessDenied', FORBIDDEN));
    await expect(store.getJson('k', { accessDeniedIsMissing: true })).resolves.toBeNull();
    sends.s3.mockRejectedValueOnce(awsError('InternalError', SERVER_ERROR));
    await expect(store.getJson('k', { accessDeniedIsMissing: true })).rejects.toBeInstanceOf(
      StateStoreError
    );
  });

  it('throws StateStoreError for any other failure, with the SDK attempts', async () => {
    sends.s3.mockRejectedValueOnce(awsError('InternalError', SERVER_ERROR, AWS.MAX_ATTEMPTS));
    const error = await store.get('k').catch((e: unknown) => e);
    expect(error).toBeInstanceOf(StateStoreError);
    expect(error).toMatchObject({
      service: 'S3',
      operation: 'getObject',
      attempts: AWS.MAX_ATTEMPTS,
    });
  });

  it('delete: an object already gone is fine; another failure throws', async () => {
    sends.s3.mockRejectedValueOnce(awsError('NoSuchKey', NOT_FOUND));
    await expect(store.delete('k')).resolves.toBeUndefined();
    sends.s3.mockRejectedValueOnce(awsError('InternalError', SERVER_ERROR));
    await expect(store.delete('k')).rejects.toBeInstanceOf(StateStoreError);
  });

  it('writes conditionally and reports a lost race as StateConflictError', async () => {
    sends.s3.mockRejectedValueOnce(awsError('PreconditionFailed', PRECONDITION_FAILED));
    await expect(store.put('k', 'v', { ifMatch: '"e1"' })).rejects.toBeInstanceOf(
      StateConflictError
    );
    expect((sends.s3.mock.calls[0][0] as PutObjectCommand).input).toMatchObject({
      IfMatch: '"e1"',
    });
  });

  it('retries a read-modify-write after a conflict', async () => {
    sends.s3
      .mockResolvedValueOnce(object('1', '"e1"'))
      .mockRejectedValueOnce(awsError('PreconditionFailed', PRECONDITION_FAILED))
      .mockResolvedValueOnce(object('2', '"e2"'))
      .mockResolvedValueOnce({ ETag: '"e3"' });
    await expect(store.update('k', (text) => String(Number(text) + 1))).resolves.toBe('3');
    expect((sends.s3.mock.calls[3][0] as PutObjectCommand).input).toMatchObject({
      Body: '3',
      IfMatch: '"e2"',
    });
  });

  it('creates a missing object only if nobody else did', async () => {
    sends.s3
      .mockRejectedValueOnce(awsError('NoSuchKey', NOT_FOUND))
      .mockResolvedValueOnce({ ETag: '"e1"' });
    await store.update('k', () => 'new');
    expect((sends.s3.mock.calls[1][0] as PutObjectCommand).input).toMatchObject({
      IfNoneMatch: '*',
    });
  });

  it('gives up after the last conflicting attempt', async () => {
    const attempts = 2;
    sends.s3
      .mockResolvedValueOnce(object('1', '"e1"'))
      .mockRejectedValueOnce(awsError('PreconditionFailed', PRECONDITION_FAILED))
      .mockResolvedValueOnce(object('1', '"e2"'))
      .mockRejectedValueOnce(awsError('PreconditionFailed', PRECONDITION_FAILED));
    await expect(store.update('k', () => 'x', attempts)).rejects.toBeInstanceOf(StateConflictError);
  });

  it('writes nothing when the change returns null', async () => {
    sends.s3.mockResolvedValueOnce(object('same', '"e1"'));
    await expect(store.update('k', () => null)).resolves.toBe('same');
    expect(sends.s3).toHaveBeenCalledTimes(1);
  });

  it('merges JSON and removes keys set to undefined', async () => {
    sends.s3
      .mockResolvedValueOnce(object('{"a":1,"b":2}', '"e1"'))
      .mockResolvedValueOnce({ ETag: '"e2"' });
    await expect(store.updateJson('k', { b: undefined, c: 3 })).resolves.toEqual({ a: 1, c: 3 });
  });

  it('lists every page of a prefix', async () => {
    sends.s3
      .mockResolvedValueOnce({
        Contents: [{ Key: 'p/1' }],
        IsTruncated: true,
        NextContinuationToken: 't',
      })
      .mockResolvedValueOnce({ Contents: [{ Key: 'p/2' }], IsTruncated: false });
    await expect(store.list('p/')).resolves.toEqual(['p/1', 'p/2']);
    expect((sends.s3.mock.calls[1][0] as ListObjectsV2Command).input.ContinuationToken).toBe('t');
  });
});
