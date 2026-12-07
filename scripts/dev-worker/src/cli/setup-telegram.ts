/**
 * Dev worker (docs/DEV_WORKER.md): one-time Telegram setup after `terraform apply` (services/TelegramSetup): the
 * webhook secret in `<project>-dev-worker` (generated when missing, never printed), the on-call bot's webhook to the
 * dev-bot Lambda URL with that secret, the bot's old default command menu removed, and the fast lane asked to set the
 * owner chat's menu when it changed (the chat language's; FAST_LANE_FUNCTION). Safe to re-run.
 *
 * Usage: from the dev worker, `dev-ops telegram` (the owner approves; CodeBuild telegram-setup runs the committed bundle
 * of this CLI of a main commit, modules/stack/dev_worker_ops.tf), or locally with AWS credentials of the account, from
 * the repository root (the bundle needs no npm install; after a change here, `npm --prefix scripts/dev-worker run
 * build:setup` and commit release/setup-telegram.mjs: CI fails when it is not the build of src/):
 *   node scripts/dev-worker/release/setup-telegram.mjs "$(terraform -chdir=terraform output -raw dev_bot_webhook_url)"
 * Env: ONCALL_SECRET_NAME / DEV_WORKER_SECRET_NAME (default <project>-oncall / <project>-dev-worker, the project from
 * PROJECT_NAME, else the name prefix without its environment suffix, else `project` outside a stack: utils/Project;
 * set PROJECT_NAME or the two secret names when running it by hand), FAST_LANE_FUNCTION (the fast lane asked to refresh
 * the chat menu; telegram-setup's project sets it; unset: none asked, the fast lane sets it at its next cold start),
 * AWS_REGION (default AWS.DEFAULT_REGION).
 */
import { AwsClients } from '../clients/aws/AwsClients';
import { LambdaInvoker } from '../clients/aws/LambdaInvoker';
import { SecretsProvider } from '../clients/aws/SecretsProvider';
import { TelegramClient } from '../clients/telegram/TelegramClient';
import { AWS } from '../constants/aws';
import type { Environment } from '../types/environment';
import { createCoreContainer } from '../di/container-config';
import { TelegramSetup } from '../services/TelegramSetup';
import { projectConfig } from '../utils/Project';
import { runCli } from './runCli';

const env: Environment = {
  ...process.env,
  AWS_REGION: process.env.AWS_REGION || AWS.DEFAULT_REGION,
};
const { projectName } = projectConfig(env);
const oncallSecret = env.ONCALL_SECRET_NAME || `${projectName}-oncall`;
const devSecret = env.DEV_WORKER_SECRET_NAME || `${projectName}-dev-worker`;

// The bot token is in the on-call secret: read first, then the Telegram client is built with it (never in process.env)
const bootstrap = createCoreContainer(env);
bootstrap.bind(AwsClients).toSelf();
bootstrap.bind(SecretsProvider).toSelf();
await runCli('setup-telegram', bootstrap, async () => {
  const webhookUrl = process.argv[2];
  if (!webhookUrl?.startsWith('https://'))
    throw new Error('usage: setup-telegram <dev_bot_webhook_url>');
  const secrets = bootstrap.get<SecretsProvider>(SecretsProvider);
  const botToken = await secrets.field(oncallSecret, 'telegram_bot_token');
  const container = createCoreContainer({ ...env, TELEGRAM_BOT_TOKEN: botToken });
  container.bind(SecretsProvider).toInstance(secrets);
  container.bind(AwsClients).toInstance(bootstrap.get<AwsClients>(AwsClients));
  container.bind(LambdaInvoker).toSelf();
  container.bind(TelegramClient).toSelf();
  container.bind(TelegramSetup).toSelf();
  await container
    .get<TelegramSetup>(TelegramSetup)
    .run({ webhookUrl, devSecret, fastLaneFunction: env.FAST_LANE_FUNCTION }, (line) =>
      console.log(line)
    );
});
