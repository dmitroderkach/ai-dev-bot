// .mjs, not TypeScript: loader.mjs resolves the SDK to it in the lane process under test (plain node, no TS loader).
/** Fake @aws-sdk/client-secrets-manager (integration tests): every secret is $INTEGRATION_ROOT/secrets.json. */
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export class GetSecretValueCommand {
  constructor(input) {
    this.input = input ?? {};
  }
}

/** Exported because the shared SecretsProvider imports it (cli/setup-telegram writes a secret); no lane sends it. */
export class PutSecretValueCommand {
  constructor(input) {
    this.input = input ?? {};
  }
}

export class SecretsManagerClient {
  async send(command) {
    const file = join(process.env.INTEGRATION_ROOT, 'secrets.json');
    if (command instanceof PutSecretValueCommand) {
      writeFileSync(file, command.input.SecretString ?? '');
      return {};
    }
    return { SecretString: readFileSync(file, 'utf8') };
  }
}
