import { AppTokenProvider } from '../clients/github/AppTokenProvider';
import { AwsClients } from '../clients/aws/AwsClients';
import { OpusEncoder } from '../clients/audio/OpusEncoder';
import { CloudWatchLogsClient } from '../clients/aws/CloudWatchLogsClient';
import { DevOpsGateClient } from '../clients/aws/DevOpsGateClient';
import { GeminiSpeechClient } from '../clients/google/GeminiSpeechClient';
import { GhCli } from '../clients/github/GhCli';
import { GitHubClient } from '../clients/github/GitHubClient';
import { GitHubTokenSource } from '../clients/github/GitHubTokenSource';
import { GoogleAuth } from '../clients/google/GoogleAuth';
import { LambdaInvoker } from '../clients/aws/LambdaInvoker';
import { PubSubClient } from '../clients/google/PubSubClient';
import { QueueClient } from '../clients/aws/QueueClient';
import { SecretsProvider } from '../clients/aws/SecretsProvider';
import { StateStore } from '../clients/aws/StateStore';
import { TelegramClient } from '../clients/telegram/TelegramClient';
import { TranscribeClient } from '../clients/aws/TranscribeClient';
import { TtsClient } from '../clients/google/TtsClient';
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
  container.bind(OpusEncoder).toSelf();
  container.bind(PubSubClient).toSelf();
  container.bind(AppTokenProvider).toSelf();
  container.bind(GitHubTokenSource).toInstance(tokens);
  container.bind(GitHubClient).toSelf();
  container.bind(GhCli).toSelf();
  container.bind(DevOpsGateClient).toSelf();
  return container;
}
