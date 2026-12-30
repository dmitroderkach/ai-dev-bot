import { createReadStream, createWriteStream, statSync } from 'node:fs';
import { pipeline } from 'node:stream/promises';
import type { Readable } from 'node:stream';
import {
  DeleteObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
} from '@aws-sdk/client-s3';
import { inject, injectable } from '../../di/decorators';
import { AWS } from '../../constants/aws';
import { Config } from '../../core/Config';
import type { Logger } from '../../core/Logger';
import { LoggerFactory } from '../../core/LoggerFactory';
import { StateConflictError } from '../../errors/StateConflictError';
import { StateStoreError } from '../../errors/StateStoreError';
import type { ObjectChange, PutConditions, ReadOptions, StateObject } from '../../types/state';
import {
  awsAttempts,
  awsMessage,
  isAwsAccessDenied,
  isAwsConflict,
  isAwsMissing,
} from '../../utils/AwsErrors';
import { AwsClients } from './AwsClients';

/**
 * The state bucket (S3), the only place that reads or writes it: objects as text or JSON, conditional writes (ETag),
 * read-modify-write retried on a conflict (both lanes write the chat log, settings and meta.json at any time), lists,
 * deletes and file transfers (the session and workspace archives). A missing object is `null`, not a failure; every
 * other failure throws StateStoreError (a lost conditional write: StateConflictError) after the SDK's retries.
 *
 * Env: STATE_BUCKET.
 */
@injectable()
export class StateStore {
  private readonly logger: Logger;
  private readonly bucket: string;

  constructor(
    @inject(AwsClients) private readonly aws: AwsClients,
    @inject(Config) config: Config,
    @inject(LoggerFactory) loggerFactory: LoggerFactory
  ) {
    this.logger = loggerFactory.create('StateStore');
    this.bucket = config.required('STATE_BUCKET');
  }

  /** The bucket's name (an s3:// URI for a service that reads the object itself, e.g. AWS Transcribe). */
  public get bucketName(): string {
    return this.bucket;
  }

  /**
   * The object as text with its ETag, or null when it does not exist (with `accessDeniedIsMissing`, also when S3
   * refuses it: ReadOptions).
   */
  public async getObject(key: string, options: ReadOptions = {}): Promise<StateObject | null> {
    try {
      const out = await this.aws.s3().send(new GetObjectCommand({ Bucket: this.bucket, Key: key }));
      const text = (await out.Body?.transformToString()) ?? '';
      return { text, etag: out.ETag };
    } catch (error) {
      if (isAwsMissing(error) || (options.accessDeniedIsMissing && isAwsAccessDenied(error)))
        return null;
      throw this.wrap('getObject', key, error);
    }
  }

  /** Whether the object exists (a HEAD request: a big archive is not downloaded for it). */
  public async exists(key: string): Promise<boolean> {
    try {
      await this.aws.s3().send(new HeadObjectCommand({ Bucket: this.bucket, Key: key }));
      return true;
    } catch (error) {
      if (isAwsMissing(error)) return false;
      throw this.wrap('headObject', key, error);
    }
  }

  public async get(key: string): Promise<string | null> {
    return (await this.getObject(key))?.text ?? null;
  }

  /** The object's bytes, or null when it does not exist. */
  public async getBytes(key: string): Promise<Uint8Array | null> {
    try {
      const out = await this.aws.s3().send(new GetObjectCommand({ Bucket: this.bucket, Key: key }));
      return (await out.Body?.transformToByteArray()) ?? new Uint8Array();
    } catch (error) {
      if (isAwsMissing(error)) return null;
      throw this.wrap('getObject', key, error);
    }
  }

  /** The object parsed as JSON, or null when it does not exist (invalid JSON throws). */
  public async getJson<T>(key: string, options: ReadOptions = {}): Promise<T | null> {
    const object = await this.getObject(key, options);
    return object ? (JSON.parse(object.text) as T) : null;
  }

  /** Write an object; with `ifMatch` / `ifNoneMatch` a lost race throws StateConflictError. Returns the new ETag. */
  public async put(
    key: string,
    body: string | Uint8Array,
    conditions: PutConditions = {}
  ): Promise<string | undefined> {
    try {
      const out = await this.aws.s3().send(
        new PutObjectCommand({
          Bucket: this.bucket,
          Key: key,
          Body: body,
          ...(conditions.contentType ? { ContentType: conditions.contentType } : {}),
          ...(conditions.ifMatch ? { IfMatch: conditions.ifMatch } : {}),
          ...(conditions.ifNoneMatch ? { IfNoneMatch: conditions.ifNoneMatch } : {}),
        })
      );
      return out.ETag;
    } catch (error) {
      if (isAwsConflict(error)) throw new StateConflictError(key, error);
      throw this.wrap('putObject', key, error);
    }
  }

  public async putJson(
    key: string,
    value: unknown,
    conditions: PutConditions = {}
  ): Promise<string | undefined> {
    return this.put(key, JSON.stringify(value), conditions);
  }

  /**
   * Read-modify-write with a conditional write, retried on a conflict (AWS.UPDATE_ATTEMPTS): neither writer drops the
   * other's change. `change` returns the new body, or null for no write. Returns the body now stored (null: none).
   */
  public async update(
    key: string,
    change: ObjectChange,
    attempts: number = AWS.UPDATE_ATTEMPTS
  ): Promise<string | null> {
    for (let attempt = 1; ; attempt++) {
      const current = await this.getObject(key);
      const next = change(current?.text ?? null);
      if (next === null || next === undefined) return current?.text ?? null;
      try {
        await this.put(key, next, current ? { ifMatch: current.etag } : { ifNoneMatch: '*' });
        return next;
      } catch (error) {
        if (!(error instanceof StateConflictError) || attempt >= attempts) throw error;
        this.logger.debug('conflict, reading again', { key, attempt });
      }
    }
  }

  /**
   * A JSON object merged with `patch` (keys set to undefined are removed) or replaced by `patch(current)`, written
   * conditionally. An unreadable current object counts as {}. Returns the merged object.
   */
  public async updateJson<T extends Record<string, unknown>>(
    key: string,
    patch: Partial<T> | ((current: T) => T)
  ): Promise<T> {
    let merged = {} as T;
    await this.update(key, (text) => {
      let current = {} as T;
      try {
        current = text ? (JSON.parse(text) as T) : current;
      } catch {
        // An unreadable object is replaced (as the store before the refactor did)
        current = {} as T;
      }
      merged = typeof patch === 'function' ? patch(current) : ({ ...current, ...patch } as T);
      for (const [name, value] of Object.entries(merged))
        if (value === undefined) delete merged[name];
      return JSON.stringify(merged);
    });
    return merged;
  }

  /** Keys under a prefix (all pages). */
  public async list(prefix: string): Promise<string[]> {
    const keys: string[] = [];
    let token: string | undefined;
    try {
      do {
        const out = await this.aws.s3().send(
          new ListObjectsV2Command({
            Bucket: this.bucket,
            Prefix: prefix,
            ContinuationToken: token,
          })
        );
        for (const item of out.Contents ?? []) if (item.Key) keys.push(item.Key);
        token = out.IsTruncated ? out.NextContinuationToken : undefined;
      } while (token);
    } catch (error) {
      throw this.wrap('listObjects', prefix, error);
    }
    return keys;
  }

  /** Delete an object; one already gone is not a failure (S3 answers so anyway; a 404 is taken the same way). */
  public async delete(key: string): Promise<void> {
    try {
      await this.aws.s3().send(new DeleteObjectCommand({ Bucket: this.bucket, Key: key }));
    } catch (error) {
      if (isAwsMissing(error)) return;
      throw this.wrap('deleteObject', key, error);
    }
  }

  /** Upload a local file (streamed; e.g. a session archive). */
  public async upload(key: string, path: string): Promise<void> {
    try {
      await this.aws.s3().send(
        new PutObjectCommand({
          Bucket: this.bucket,
          Key: key,
          Body: createReadStream(path),
          ContentLength: statSync(path).size,
        })
      );
    } catch (error) {
      throw this.wrap('upload', key, error);
    }
  }

  /** Download an object to a local file; false when it does not exist. */
  public async download(key: string, path: string): Promise<boolean> {
    try {
      const out = await this.aws.s3().send(new GetObjectCommand({ Bucket: this.bucket, Key: key }));
      await pipeline(out.Body as Readable, createWriteStream(path));
      return true;
    } catch (error) {
      if (isAwsMissing(error)) return false;
      throw this.wrap('download', key, error);
    }
  }

  private wrap(operation: string, key: string, error: unknown): StateStoreError {
    return new StateStoreError(
      `state ${operation} ${key}: ${awsMessage(error)}`,
      operation,
      awsAttempts(error),
      error
    );
  }
}
