/**
 * Claude Code update: the outcome in the owner's Telegram chat (green with the PR, or what failed), and in the run's
 * log. Without a chat (the template without a stack) the log is the report. A Telegram failure is logged and does not
 * fail the step (the run itself shows the outcome).
 * Env: the outcomes and versions of claude-code-update.yml, TELEGRAM_BOT_TOKEN / TELEGRAM_CHAT_ID (optional).
 */
import { TelegramClient } from '../clients/TelegramClient';
import { LoggerFactory } from '../core/LoggerFactory';
import { createCoreContainer } from '../di/container-config';
import { claudeUpdateReportText } from '../utils/ClaudeUpdateReport';
import { runCli } from '../utils/runCli';

// Only the Telegram client: the bundle then carries no AWS SDK import
const container = createCoreContainer(process.env);
container.bind(TelegramClient).toSelf();
await runCli('claude-update-report', container, async () => {
  const text = claudeUpdateReportText(process.env);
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
