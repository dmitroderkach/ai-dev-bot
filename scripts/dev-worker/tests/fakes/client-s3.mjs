// .mjs, not TypeScript: loader.mjs resolves the SDK to it in the lane process under test (plain node, no TS loader).
/**
 * Fake @aws-sdk/client-s3 (integration tests): the commands the dev worker sends, against the directory bucket
 * (s3-dir.cjs), with the conditional writes (IfMatch / IfNoneMatch → 412) and NoSuchKey errors of the real API. A
 * scenario may script the failure of a key's reads: $INTEGRATION_ROOT/s3-failures.json, { "<key>": { name, status } }
 * (e.g. the AccessDenied S3 gives a role without s3:ListBucket for a missing key), or of the writes of a key prefix
 * ({ "put <key prefix>": … }); and hold a key's writes until it
 * says so: $INTEGRATION_ROOT/s3-pauses.json (scriptedPause).
 */
import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { record } from './record.mjs';

const require = createRequire(import.meta.url);
const bucket = require('./s3-dir.cjs');

const failure = (name, status) =>
  Object.assign(new Error(name), { name, $metadata: { httpStatusCode: status } });

const scriptedFailures = () => {
  const path = join(process.env.INTEGRATION_ROOT, 's3-failures.json');
  return existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : {};
};

/** The scripted read failure of a key, if any. */
function scriptedFailure(key) {
  const scripted = scriptedFailures()[key];
  return scripted ? failure(scripted.name, scripted.status) : null;
}

/** The scripted write failure of a key (by its prefix), if any. */
function scriptedPutFailure(key) {
  const found = Object.entries(scriptedFailures()).find(
    ([name]) => name.startsWith('put ') && key.startsWith(name.slice('put '.length))
  );
  return found ? failure(found[1].name, found[1].status) : null;
}

const PAUSE_POLL_MS = 20;
const PAUSE_MAX_MS = 20_000;

/**
 * A scripted pause, to order two lanes' writes: $INTEGRATION_ROOT/s3-pauses.json, { "<key prefix>": "<release file>" }.
 * A put of a key with that prefix is recorded as `put-paused` and held until the scenario writes the release file
 * ($INTEGRATION_ROOT/<release file>), then applied; once the file exists, puts go through at once. Returns the wait,
 * or null (checked synchronously: a put with no pause takes no extra tick, so the other scenarios' order stays).
 */
function scriptedPause(key) {
  const root = process.env.INTEGRATION_ROOT;
  const path = join(root, 's3-pauses.json');
  if (!existsSync(path)) return null;
  const pauses = JSON.parse(readFileSync(path, 'utf8'));
  const prefix = Object.keys(pauses).find((item) => key.startsWith(item));
  if (prefix === undefined) return null;
  const release = join(root, pauses[prefix]);
  if (existsSync(release)) return null;
  record('s3', { op: 'put-paused', key });
  const deadline = Date.now() + PAUSE_MAX_MS;
  return (async () => {
    while (!existsSync(release) && Date.now() < deadline)
      await new Promise((resolve) => setTimeout(resolve, PAUSE_POLL_MS));
  })();
}

class Command {
  constructor(input) {
    this.input = input ?? {};
  }
}
export class GetObjectCommand extends Command {}
export class PutObjectCommand extends Command {}
export class DeleteObjectCommand extends Command {}
export class DeleteObjectsCommand extends Command {}
export class ListObjectsV2Command extends Command {}
export class HeadObjectCommand extends Command {}
export class CopyObjectCommand extends Command {}

async function bodyBuffer(body) {
  if (body === undefined || body === null) return Buffer.alloc(0);
  if (typeof body === 'string' || body instanceof Uint8Array) return Buffer.from(body);
  if (typeof body[Symbol.asyncIterator] === 'function') {
    const chunks = [];
    for await (const chunk of body) chunks.push(Buffer.from(chunk));
    return Buffer.concat(chunks);
  }
  return Buffer.from(String(body));
}

function streamBody(buffer) {
  return {
    transformToString: async (encoding = 'utf8') => buffer.toString(encoding),
    transformToByteArray: async () => new Uint8Array(buffer),
    async *[Symbol.asyncIterator]() {
      yield buffer;
    },
  };
}

export class S3Client {
  constructor(config = {}) {
    this.config = config;
  }

  async send(command) {
    const input = command.input;
    if (command instanceof GetObjectCommand || command instanceof HeadObjectCommand) {
      const scripted = scriptedFailure(input.Key);
      if (scripted) throw scripted;
      const object = bucket.get(input.Key);
      if (!object)
        throw failure(command instanceof GetObjectCommand ? 'NoSuchKey' : 'NotFound', 404);
      return command instanceof GetObjectCommand
        ? { Body: streamBody(object.body), ETag: object.etag, ContentLength: object.body.length }
        : { ETag: object.etag, ContentLength: object.body.length };
    }
    if (command instanceof PutObjectCommand) {
      const refused = scriptedPutFailure(input.Key);
      if (refused) {
        record('s3', { op: 'put-failed', key: input.Key });
        throw refused;
      }
      const paused = scriptedPause(input.Key);
      if (paused) await paused;
      const current = bucket.get(input.Key);
      if (input.IfNoneMatch === '*' && current) {
        record('s3', { op: 'put-conflict', key: input.Key });
        throw failure('PreconditionFailed', 412);
      }
      if (input.IfMatch && current?.etag !== input.IfMatch) {
        record('s3', { op: 'put-conflict', key: input.Key });
        throw failure('PreconditionFailed', 412);
      }
      const etag = bucket.put(input.Key, await bodyBuffer(input.Body));
      record('s3', { op: 'put', key: input.Key });
      return { ETag: etag };
    }
    if (command instanceof DeleteObjectCommand) {
      bucket.remove(input.Key);
      record('s3', { op: 'delete', key: input.Key });
      return {};
    }
    if (command instanceof DeleteObjectsCommand) {
      for (const { Key } of input.Delete?.Objects ?? []) {
        bucket.remove(Key);
        record('s3', { op: 'delete', key: Key });
      }
      return { Deleted: input.Delete?.Objects ?? [] };
    }
    if (command instanceof ListObjectsV2Command) {
      const keys = bucket.list(input.Prefix ?? '');
      return {
        Contents: keys.map((Key) => ({ Key, Size: bucket.get(Key)?.body.length ?? 0 })),
        KeyCount: keys.length,
        IsTruncated: false,
      };
    }
    throw new Error(`integration S3 fake: ${command.constructor.name} is not supported`);
  }

  destroy() {}
}
