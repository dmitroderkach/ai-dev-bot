import { inject, injectable } from '../../di/decorators';
import { Config } from '../../core/Config';
import { ExternalServiceError } from '../../errors/ExternalServiceError';
import type { DevOpsAction } from '../../types/github';
import { LambdaInvoker } from './LambdaInvoker';

/** The dev-ops Lambda's answer: the fields of the action (request_id, sha, build_id…) or `error` (refused). */
export interface DevOpsAnswer {
  ok?: boolean;
  message?: string;
  error?: string;
  [field: string]: unknown;
}

/**
 * Requests to the dev-ops gate Lambda (docs/DEV_WORKER.md, "Infrastructure and images"): plan, build, publish,
 * telegram, merge, release. The Lambda only sends the owner a request with a button; nothing here changes anything by
 * itself. A refused request (the Lambda's `error`) and a failed call both throw ExternalServiceError (service DevOps).
 *
 * Env: DEV_OPS_FUNCTION.
 */
@injectable()
export class DevOpsGateClient {
  private readonly functionName: string;

  constructor(
    @inject(LambdaInvoker) private readonly lambda: LambdaInvoker,
    @inject(Config) config: Config
  ) {
    this.functionName = config.string('DEV_OPS_FUNCTION', '');
  }

  public async request(action: DevOpsAction): Promise<DevOpsAnswer> {
    if (!this.functionName) {
      throw new ExternalServiceError(
        'dev-ops: DEV_OPS_FUNCTION is not set',
        'DevOps',
        action.action,
        1
      );
    }
    const answer = (await this.lambda.invoke<DevOpsAnswer>(this.functionName, action)) ?? {};
    if (answer.error) {
      throw new ExternalServiceError(
        `dev-ops ${action.action}: ${answer.error}`,
        'DevOps',
        action.action,
        1
      );
    }
    return answer;
  }
}
