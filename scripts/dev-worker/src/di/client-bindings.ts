import { AppTokenProvider } from '../clients/AppTokenProvider';
import { AwsClients } from '../clients/AwsClients';
import { CloudWatchLogsClient } from '../clients/CloudWatchLogsClient';
import { DevOpsGateClient } from '../clients/DevOpsGateClient';
import { GeminiSpeechClient } from '../clients/GeminiSpeechClient';
import { GhCli } from '../clients/GhCli';
import { GitHubClient } from '../clients/GitHubClient';
import { GitHubTokenSource } from '../clients/GitHubTokenSource';
import { GoogleAuth } from '../clients/GoogleAuth';
import { LambdaInvoker } from '../clients/LambdaInvoker';
import { PubSubClient } from '../clients/PubSubClient';
import { QueueClient } from '../clients/QueueClient';
import { SecretsProvider } from '../clients/SecretsProvider';
import { StateStore } from '../clients/StateStore';
import { TelegramClient } from '../clients/TelegramClient';
import { TranscribeClient } from '../clients/TranscribeClient';
import { TtsClient } from '../clients/TtsClient';
import type { Container } from './container';

/**
 * The infrastructure clients (one per external service). Each process root binds them on top of the core and then
 * picks its GitHub token source: the App provider (worker), a fixed read-only token (fast lane, a CI token) or none.
 * A client reads its configuration when first resolved, so binding one a process never uses costs nothing.
 */
export function bindClients(
  container: Container,
  tokens: GitHubTokenSource = new GitHubTokenSource(null)
): Container {
  container.bind(TelegramClient).toSelf();
  container.bind(AwsClients).toSelf();
  container.bind(StateStore).toSelf();
  container.bind(QueueClient).toSelf();
  container.bind(LambdaInvoker).toSelf();
  container.bind(SecretsProvider).toSelf();
  container.bind(TranscribeClient).toSelf();
  container.bind(CloudWatchLogsClient).toSelf();
  container.bind(GoogleAuth).toSelf();
  container.bind(GeminiSpeechClient).toSelf();
  container.bind(TtsClient).toSelf();
  container.bind(PubSubClient).toSelf();
  container.bind(AppTokenProvider).toSelf();
  container.bind(GitHubTokenSource).toInstance(tokens);
  container.bind(GitHubClient).toSelf();
  container.bind(GhCli).toSelf();
  container.bind(DevOpsGateClient).toSelf();
  return container;
}
