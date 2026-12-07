import { join } from 'node:path';
import { LoggerFactory } from '../../core/LoggerFactory';
import { WORKER } from '../../constants/worker';
import { Chat } from '../../services/chat/Chat';
import { Translator } from '../../i18n/Translator';
import { claudeHome, claudeUser } from '../../utils/Isolation';
import { createWorkerContainer, workerEnvironment } from './container';
import { WorkerLane } from './WorkerLane';
import { ownerReason } from '../../utils/OwnerErrorText';

/**
 * The dev worker (docs/DEV_WORKER.md): Claude Code driven from the owner's Telegram chat, in the `dev-worker` ECS task.
 * This file is the composition root only (WorkerLane runs it).
 *
 * Env: TELEGRAM_BOT_TOKEN, TELEGRAM_CHAT_ID, QUEUE_URL, STATE_BUCKET, CLAUDE_CODE_OAUTH_TOKEN, GITHUB_APP_ID /
 * GITHUB_APP_INSTALLATION_ID / GITHUB_APP_PRIVATE_KEY (the worker's GitHub App), GITHUB_REPO, UP_AT,
 * IDLE_TIMEOUT_SECONDS, CLAUDE_MODEL, TRANSCRIBE_LANGUAGE, GOOGLE_TTS_API_KEY, TTS_VOICE, CLAUDE_USER, CLAUDE_HOME.
 */

// Files the worker creates in Claude's home stay group-writable for Claude's user; the SDK's session readers run as
// Claude's user with Claude's config dir
if (claudeUser()) {
  process.umask(0o002);
  process.env.CLAUDE_CONFIG_DIR ??= join(claudeHome(), '.claude');
}

const container = createWorkerContainer(workerEnvironment(process.env));
const logger = container.get<LoggerFactory>(LoggerFactory).create('worker');
const lane = container.get<WorkerLane>(WorkerLane);

process.on('SIGTERM', () => lane.onSigterm());
// Last line of defence: a stray rejection is logged, never fatal
process.on('unhandledRejection', (error) => logger.error('unhandled rejection', { error }));

try {
  await lane.run();
} catch (error) {
  logger.error('fatal', { error });
  try {
    const i18n = container.get<Translator>(Translator);
    await container
      .get<Chat>(Chat)
      .say(i18n.t('worker.crashed', { reason: ownerReason(i18n, error) }));
  } catch (sayError) {
    logger.error('fatal notice failed', { error: sayError });
  }
  process.exit(WORKER.REPORTED_EXIT_CODE);
}
