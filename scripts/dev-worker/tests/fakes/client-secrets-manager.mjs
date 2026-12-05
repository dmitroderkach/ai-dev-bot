/** Fake @aws-sdk/client-secrets-manager (integration tests): every secret is $INTEGRATION_ROOT/secrets.json. */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

export class GetSecretValueCommand {
  constructor(input) {
    this.input = input ?? {};
  }
}

export class SecretsManagerClient {
  async send() {
    return {
      SecretString: readFileSync(join(process.env.INTEGRATION_ROOT, 'secrets.json'), 'utf8'),
    };
  }
}
