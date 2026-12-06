/**
 * Green Claude Code update: wait for the PR's checks, then ask dev-ops for the merge request
 * (services/ClaudeUpdateMergeRequest). The GitHub token is the workflow's read-only GITHUB_TOKEN.
 * Its notes to the owner's chat are in the owner's /language, read from state/settings.json in the state bucket with
 * the ci role (services/ChatLanguageLoader; a failed read fails the step). Env: STATE_BUCKET, AWS_REGION and the
 * service's own.
 */
import { AwsClients } from '../clients/AwsClients';
import { GitHubClient } from '../clients/GitHubClient';
import { GitHubTokenSource } from '../clients/GitHubTokenSource';
import { LambdaInvoker } from '../clients/LambdaInvoker';
import { StateStore } from '../clients/StateStore';
import { TelegramClient } from '../clients/TelegramClient';
import { createCoreContainer } from '../di/container-config';
import { ChatLanguageLoader } from '../services/ChatLanguageLoader';
import { ClaudeUpdateMergeRequest } from '../services/ClaudeUpdateMergeRequest';
import { runCli } from '../utils/runCli';

const container = createCoreContainer(process.env);
container.bind(TelegramClient).toSelf();
container.bind(AwsClients).toSelf();
container.bind(LambdaInvoker).toSelf();
container.bind(StateStore).toSelf();
container
  .bind(GitHubTokenSource)
  .toInstance(new GitHubTokenSource(process.env.GITHUB_TOKEN || null));
container.bind(GitHubClient).toSelf();
container.bind(ClaudeUpdateMergeRequest).toSelf();
container.bind(ChatLanguageLoader).toSelf();
await runCli('claude-update-request-merge', container, async () => {
  await container.get<ChatLanguageLoader>(ChatLanguageLoader).load();
  await container.get<ClaudeUpdateMergeRequest>(ClaudeUpdateMergeRequest).run();
});
