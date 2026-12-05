// .mjs, not TypeScript: loader.mjs resolves the SDK to it in the lane process under test (plain node, no TS loader).
/**
 * Fake @aws-sdk/client-lambda (integration tests): every invoke is recorded with its parsed payload; the answer comes
 * from $INTEGRATION_ROOT/lambda.json (function name → payload) or is {}.
 */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { record } from './record.mjs';

export class InvokeCommand {
  constructor(input) {
    this.input = input ?? {};
  }
}

export class LambdaClient {
  constructor(config = {}) {
    this.config = config;
  }

  async send(command) {
    const { FunctionName, Payload, InvocationType } = command.input;
    let payload = null;
    try {
      payload = JSON.parse(Buffer.from(Payload ?? '').toString('utf8') || 'null');
    } catch {
      payload = { raw: String(Payload) };
    }
    record('lambda', {
      function: FunctionName,
      invocationType: InvocationType ?? 'RequestResponse',
      payload,
    });
    const file = join(process.env.INTEGRATION_ROOT, 'lambda.json');
    const canned = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : {};
    const answer = canned[FunctionName] ?? {};
    return {
      StatusCode: InvocationType === 'Event' ? 202 : 200,
      Payload: Buffer.from(JSON.stringify(answer)),
    };
  }
}
