/**
 * Invoke one of this project's Lambdas from a workflow (the stack's ci role may invoke the oncall-schedule and dev-ops
 * Lambdas) and print its JSON answer on stdout (logs go to stderr).
 * Usage: node scripts/dev-worker/dist/cli/aws-invoke.js <function name> '<json payload>'
 * Env: AWS_REGION (default AWS.DEFAULT_REGION).
 */
import { AwsClients } from '../clients/aws/AwsClients';
import { LambdaInvoker } from '../clients/aws/LambdaInvoker';
import { AWS } from '../constants/aws';
import { LogSink } from '../core/LogSink';
import { StderrLogSink } from '../core/StderrLogSink';
import { createCoreContainer } from '../di/container-config';
import { runCli } from './runCli';

const container = createCoreContainer({
  ...process.env,
  AWS_REGION: process.env.AWS_REGION || AWS.DEFAULT_REGION,
});
container.bind(LogSink).to(StderrLogSink);
container.bind(AwsClients).toSelf();
container.bind(LambdaInvoker).toSelf();
await runCli('aws-invoke', container, async () => {
  const [name, payload] = process.argv.slice(2);
  if (!name) throw new Error("usage: aws-invoke <function name> '<json payload>'");
  const answer = await container
    .get<LambdaInvoker>(LambdaInvoker)
    .invoke<unknown>(name, JSON.parse(payload ?? '{}'));
  console.log(JSON.stringify(answer));
});
