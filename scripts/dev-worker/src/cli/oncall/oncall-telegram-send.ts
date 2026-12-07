/**
 * On-call (docs/ONCALL.md): send a plain-text file to the owner's chat, split at Telegram's limit.
 * Usage: node scripts/dev-worker/dist/cli/oncall-telegram-send.js <message.txt>
 * Env: TELEGRAM_BOT_TOKEN, TELEGRAM_CHAT_ID (the on-call secret).
 */
import { readFileSync } from 'node:fs';
import { TelegramClient } from '../../clients/telegram/TelegramClient';
import { createCoreContainer } from '../../di/container-config';
import { runCli } from '../runCli';

// Only the Telegram client: the bundle then carries no AWS SDK import
const container = createCoreContainer(process.env);
container.bind(TelegramClient).toSelf();
await runCli('oncall-telegram-send', container, async () => {
  const path = process.argv[2];
  if (!path) throw new Error('usage: oncall-telegram-send <message.txt>');
  const telegram = container.get<TelegramClient>(TelegramClient);
  if (!telegram.chat) throw new Error('TELEGRAM_CHAT_ID is not set');
  await telegram.send(readFileSync(path, 'utf8'));
  console.log('telegram: sent');
});
