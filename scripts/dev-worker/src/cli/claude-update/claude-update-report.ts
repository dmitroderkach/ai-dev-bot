/**
 * Claude Code update: the outcome in the owner's Telegram chat (green with the PR, or what failed), and in the run's
 * log. Without a chat (the template without a stack) the log is the report. A Telegram failure is logged and does not
 * fail the step (the run itself shows the outcome).
 * The chat language: with a stack, the owner's /language, read from state/settings.json in the state bucket with the
 * ci role (services/ChatLanguageLoader; a failed read fails the step); the template without a stack (NO_STACK=true)
 * has no chat settings at all, so the default language (not a second source: there is nothing to read).
 * Env: the outcomes and versions of claude-code-update.yml, TELEGRAM_BOT_TOKEN / TELEGRAM_CHAT_ID (optional),
 * NO_STACK, STATE_BUCKET and AWS_REGION (with a stack).
 */
import { AwsClients } from '../../clients/aws/AwsClients';
import { StateStore } from '../../clients/aws/StateStore';
import { TelegramClient } from '../../clients/telegram/TelegramClient';
import { Config } from '../../core/Config';
import { LoggerFactory } from '../../core/LoggerFactory';
import { createCoreContainer } from '../../di/container-config';
import { Translator } from '../../i18n/Translator';
import { ChatLanguageLoader } from '../../services/ChatLanguageLoader';
import { claudeUpdateReportText } from '../../utils/workflows/ClaudeUpdateReport';
import { runCli } from '../runCli';

const container = createCoreContainer(process.env);
container.bind(TelegramClient).toSelf();
container.bind(AwsClients).toSelf();
container.bind(StateStore).toSelf();
container.bind(ChatLanguageLoader).toSelf();
await runCli('claude-update-report', container, async () => {
  // Without a stack the Translator keeps the default language: no state bucket, no /language
  if (!container.get<Config>(Config).flag('NO_STACK'))
    await container.get<ChatLanguageLoader>(ChatLanguageLoader).load();
  const text = claudeUpdateReportText(container.get<Translator>(Translator), process.env);
  if (process.env.TELEGRAM_BOT_TOKEN && process.env.TELEGRAM_CHAT_ID) {
    try {
      await container.get<TelegramClient>(TelegramClient).send(text);
    } catch (error) {
      container
        .get<LoggerFactory>(LoggerFactory)
        .create('claude-update-report')
        .error('report not sent', { error });
    }
  }
  console.log(text);
});
