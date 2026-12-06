// .mjs, not TypeScript: loader.mjs resolves the SDK to it in the lane process under test (plain node, no TS loader).
/**
 * Fake @aws-sdk/client-sqs (integration tests): a queue is the directory $INTEGRATION_ROOT/sqs/<queue name>, one JSON file
 * per message (the body), received in name order. An empty receive waits briefly, like a short long poll.
 */
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { record } from './record.mjs';

/** An empty receive waits this long (short: a message enqueued by the harness is picked up soon). */
const EMPTY_RECEIVE_WAIT_MS = 50;

const queueDir = (url) => join(process.env.INTEGRATION_ROOT, 'sqs', String(url).split('/').pop());

class Command {
  constructor(input) {
    this.input = input ?? {};
  }
}
export class ReceiveMessageCommand extends Command {}
export class DeleteMessageCommand extends Command {}
export class SendMessageCommand extends Command {}

export class SQSClient {
  constructor(config = {}) {
    this.config = config;
  }

  async send(command) {
    const dir = queueDir(command.input.QueueUrl);
    if (command instanceof ReceiveMessageCommand) {
      const files = existsSync(dir)
        ? readdirSync(dir)
            .filter((f) => f.endsWith('.json'))
            .sort()
        : [];
      if (!files.length) {
        await new Promise((resolve) => setTimeout(resolve, EMPTY_RECEIVE_WAIT_MS));
        return { Messages: [] };
      }
      const max = command.input.MaxNumberOfMessages ?? 1;
      return {
        Messages: files.slice(0, max).map((name) => ({
          MessageId: name,
          ReceiptHandle: name,
          Body: readFileSync(join(dir, name), 'utf8'),
          Attributes: { MessageGroupId: 'chat' },
        })),
      };
    }
    if (command instanceof DeleteMessageCommand) {
      rmSync(join(dir, command.input.ReceiptHandle), { force: true });
      return {};
    }
    if (command instanceof SendMessageCommand) {
      mkdirSync(dir, { recursive: true });
      const name = `${Date.now()}-${Math.random().toString(16).slice(2, 8)}.json`;
      // Written aside, then renamed: a receive in another process lists *.json and never reads a half-written message
      writeFileSync(join(dir, `${name}.tmp`), command.input.MessageBody);
      renameSync(join(dir, `${name}.tmp`), join(dir, name));
      record('sqs-send', {
        queue: String(command.input.QueueUrl).split('/').pop(),
        body: command.input.MessageBody,
      });
      return { MessageId: name };
    }
    throw new Error(`integration SQS fake: ${command.constructor.name} is not supported`);
  }
}
