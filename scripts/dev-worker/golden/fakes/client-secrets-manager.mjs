/** Fake @aws-sdk/client-secrets-manager (golden scenarios): every secret is $GOLDEN_ROOT/secrets.json. */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

export class GetSecretValueCommand {
  constructor(input) {
    this.input = input ?? {};
  }
}

export class SecretsManagerClient {
  async send() {
    return { SecretString: readFileSync(join(process.env.GOLDEN_ROOT, 'secrets.json'), 'utf8') };
  }
}
