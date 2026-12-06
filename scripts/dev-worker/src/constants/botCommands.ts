/**
 * The bot's command menu (Telegram setMyCommands), set by cli/setup-telegram: this English list is the default menu
 * and the catalogue section `menu.<command>` (src/i18n/en/menu.ts); another chat language gets its own menu from its
 * catalogue (TelegramSetup, `language_code`). The dev-ops Lambda reads this file of the main commit to show the menu in
 * its request (modules/stack/lambda/dev_ops.py, menu_commands, a regex): keep the command and its description in
 * single quotes, with no other object literal of that shape in this file.
 */
export const BOT_COMMANDS = [
  { command: 'up', description: 'Start the worker (Claude Code)' },
  { command: 'down', description: 'Stop the worker, keep the context' },
  { command: 'stop', description: 'Stop the current task of the worker at once' },
  { command: 'mode', description: 'Worker mode: bypass, auto, manual, plan' },
  { command: 'model', description: 'Claude model: the fast lane and the worker apart' },
  { command: 'effort', description: 'Effort: low … max, the fast lane and the worker apart' },
  {
    command: 'autocompact',
    description: 'Auto-compact: the context window, the fast lane and the worker apart',
  },
  { command: 'agents', description: 'Agents: the main one and subagents, whose messages to show' },
  { command: 'plans', description: 'Saved plans (plan mode)' },
  { command: 'compact', description: 'Compact the session context [instructions]' },
  { command: 'context', description: 'Session context and Claude limits (5 h, week)' },
  { command: 'background', description: 'Background tasks of Claude' },
  { command: 'voice', description: 'Voice replies: mode, voice, samples' },
  { command: 'language', description: 'Chat language: English, Ukrainian' },
  { command: 'status', description: 'Status at the top of the chat: show and pin again' },
  { command: 'scheduled', description: 'Scheduled tasks (cancel)' },
  { command: 'timezone', description: 'Working time zone: a city or Europe/Kyiv' },
] as const;

/** A command of the menu. */
export type BotCommand = (typeof BOT_COMMANDS)[number]['command'];
