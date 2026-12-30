import { createHash } from 'node:crypto';

/** A command as the S3 SDK client sends it (its class name tells which). */
interface S3Command {
  constructor: { name: string };
  input?: Record<string, unknown>;
}

/** Another writer's step run before a command (MemoryS3.before). */
interface S3Hook {
  command: string;
  keyPrefix: string;
  action: () => Promise<unknown>;
}

const awsError = (name: string, status: number): Error =>
  Object.assign(new Error(name), { name, $metadata: { httpStatusCode: status } });

/**
 * An in-memory S3 bucket with the client interface StateStore uses (`send(command)` for Get / Put / List / Delete,
 * ETags and the conditional writes IfMatch / IfNoneMatch): tests and the fast lane smoke test, which have no AWS.
 */
export class MemoryS3 {
  public readonly objects = new Map<string, { text: string; etag: string }>();
  /** One-shot actions run just before a matching command is applied (`before`). */
  private readonly hooks: S3Hook[] = [];

  constructor(initial: Record<string, string> = {}) {
    for (const [key, text] of Object.entries(initial)) this.store(key, String(text));
  }

  /** The text of an object, or null (for assertions). */
  public read(key: string): string | null {
    return this.objects.get(key)?.text ?? null;
  }

  /**
   * A deterministic interleaving: `action` (another writer's step) runs once, just before the next `command` (e.g.
   * 'PutObjectCommand') on a key starting with `keyPrefix` is applied; the command then sees what it did.
   */
  public before(command: string, keyPrefix: string, action: () => Promise<unknown>): void {
    this.hooks.push({ command, keyPrefix, action });
  }

  public async send(command: S3Command): Promise<unknown> {
    const input = command.input ?? {};
    const key = String(input.Key ?? '');
    const hook = this.hooks.findIndex(
      (item) => item.command === command.constructor.name && key.startsWith(item.keyPrefix)
    );
    if (hook >= 0) await this.hooks.splice(hook, 1)[0].action();
    switch (command.constructor.name) {
      case 'GetObjectCommand': {
        const object = this.objects.get(key);
        if (!object) throw awsError('NoSuchKey', 404);
        return {
          Body: {
            transformToString: async () => object.text,
            transformToByteArray: async () => new Uint8Array(Buffer.from(object.text)),
          },
          ETag: object.etag,
        };
      }
      case 'PutObjectCommand': {
        const current = this.objects.get(key);
        if (input.IfNoneMatch === '*' && current) throw awsError('PreconditionFailed', 412);
        if (input.IfMatch && current?.etag !== input.IfMatch)
          throw awsError('PreconditionFailed', 412);
        const body = input.Body;
        this.store(
          key,
          typeof body === 'string' ? body : Buffer.from(body as Uint8Array).toString('utf8')
        );
        return { ETag: this.objects.get(key)?.etag };
      }
      case 'ListObjectsV2Command':
        return {
          Contents: [...this.objects.keys()]
            .filter((name) => name.startsWith(String(input.Prefix ?? '')))
            .sort()
            .map((Key) => ({ Key })),
        };
      case 'DeleteObjectCommand':
        this.objects.delete(key);
        return {};
      default:
        throw new Error(`memory S3: ${command.constructor.name} is not supported`);
    }
  }

  private store(key: string, text: string): void {
    this.objects.set(key, { text, etag: `"${createHash('md5').update(text).digest('hex')}"` });
  }
}
