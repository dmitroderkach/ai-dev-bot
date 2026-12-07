/**
 * The fast lane of the dev chat (docs/DEV_WORKER.md "Fast lane"): a Lambda (the worker's image, this entry point) that
 * answers the owner in seconds while the long-running worker sleeps or works, and hands real work over to it. One
 * invocation at a time (reserved concurrency 1). This file is the composition root only: the secrets are read once per
 * sandbox (Secrets Manager, kept in memory, never env vars), the container is built from them, and FastLane handles
 * each invocation.
 */
import { join } from 'node:path';
import { SecretsProvider } from '../../clients/aws/SecretsProvider';
import { FAST_LANE } from '../../constants/fastLane';
import { LoggerFactory } from '../../core/LoggerFactory';
import { bindClients } from '../../di/client-bindings';
import type { Container } from '../../di/container';
import { createCoreContainer } from '../../di/container-config';
import { createFastLaneContainer, fastLaneEnvironment } from './container';
import { FastLane, type FastLaneEvent, type InvocationContext } from './FastLane';
import { FastLaneSecrets } from './session/FastLaneSecrets';
import { runtimeLoop } from './LambdaRuntime';

let container: Container | null = null;

/** The sandbox's container, built on the first invocation (the secrets read once). */
async function lane(): Promise<FastLane> {
  if (!container) {
    const bootstrap = bindClients(createCoreContainer(process.env));
    const secretId = process.env.ONCALL_SECRET_ARN ?? '';
    const secrets = FastLaneSecrets.fromJson(
      await bootstrap.get<SecretsProvider>(SecretsProvider).get(secretId)
    );
    const home = process.env.FAST_LANE_HOME ?? FAST_LANE.HOME;
    container = createFastLaneContainer(
      fastLaneEnvironment(process.env, secrets, join(home, 'inbox')),
      secrets
    );
  }
  return container.get<FastLane>(FastLane);
}

/** One invocation of the Lambda. */
export async function handler(
  event: FastLaneEvent | null | undefined,
  context: InvocationContext = {}
): Promise<unknown> {
  return (await lane()).handle(event, context);
}

if (process.env.AWS_LAMBDA_RUNTIME_API) {
  const logger = createCoreContainer(process.env)
    .get<LoggerFactory>(LoggerFactory)
    .create('LambdaRuntime');
  await runtimeLoop((event, context) => handler(event as FastLaneEvent, context), {
    api: process.env.AWS_LAMBDA_RUNTIME_API,
    logger,
  });
} else if (process.argv.includes('--once')) {
  // Local run (tests): one invocation
  console.log(JSON.stringify(await handler({ wake: true })));
  process.exit(0);
}
