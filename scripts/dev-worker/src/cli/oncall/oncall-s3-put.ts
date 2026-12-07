/**
 * On-call (docs/ONCALL.md, "Agent isolation"): upload a file to the dev worker's private state bucket (STATE_BUCKET:
 * agent-run.yml's input state-bucket) under oncall/; the stack's ci role may only put objects there. Used for the agent's
 * transcript, which holds tool results (bundles, logs) and stays out of the public artifacts.
 * Usage: node scripts/dev-worker/dist/cli/oncall-s3-put.js <file> <key under oncall/>
 * Env: STATE_BUCKET, AWS_REGION (default AWS.DEFAULT_REGION).
 */
import { readFileSync } from 'node:fs';
import { AwsClients } from '../../clients/aws/AwsClients';
import { StateStore } from '../../clients/aws/StateStore';
import { AWS } from '../../constants/aws';
import { createCoreContainer } from '../../di/container-config';
import { runCli } from '../runCli';

const container = createCoreContainer({
  ...process.env,
  AWS_REGION: process.env.AWS_REGION || AWS.DEFAULT_REGION,
});
container.bind(AwsClients).toSelf();
container.bind(StateStore).toSelf();
await runCli('oncall-s3-put', container, async () => {
  const [file, key] = process.argv.slice(2);
  if (!file || !key) throw new Error('usage: oncall-s3-put <file> <key under oncall/>');
  if (!process.env.STATE_BUCKET)
    throw new Error('STATE_BUCKET is not set (agent-run.yml input state-bucket)');
  await container
    .get<StateStore>(StateStore)
    .put(`oncall/${key}`, readFileSync(file), { contentType: 'application/x-ndjson' });
  // The bucket's name (with the account id) stays out of the public job log
  console.log(`s3-put: ${file} -> state bucket, oncall/${key}`);
});
