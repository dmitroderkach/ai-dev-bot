/**
 * Green Claude Code update: wait for the PR's checks, then ask dev-ops for the merge request
 * (services/ClaudeUpdateMergeRequest). The GitHub token is the workflow's read-only GITHUB_TOKEN.
 */
import { AwsClients } from '../clients/AwsClients';
import { GitHubClient } from '../clients/GitHubClient';
import { GitHubTokenSource } from '../clients/GitHubTokenSource';
import { LambdaInvoker } from '../clients/LambdaInvoker';
import { TelegramClient } from '../clients/TelegramClient';
import { createCoreContainer } from '../di/container-config';
import { ClaudeUpdateMergeRequest } from '../services/ClaudeUpdateMergeRequest';
import { runCli } from '../utils/runCli';

const container = createCoreContainer(process.env);
container.bind(TelegramClient).toSelf();
container.bind(AwsClients).toSelf();
container.bind(LambdaInvoker).toSelf();
container
  .bind(GitHubTokenSource)
  .toInstance(new GitHubTokenSource(process.env.GITHUB_TOKEN || null));
container.bind(GitHubClient).toSelf();
container.bind(ClaudeUpdateMergeRequest).toSelf();
await runCli('claude-update-request-merge', container, () =>
  container.get<ClaudeUpdateMergeRequest>(ClaudeUpdateMergeRequest).run()
);
