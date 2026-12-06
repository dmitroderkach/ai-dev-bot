/**
 * The bot's command menu (Telegram setMyCommands), set by cli/setup-telegram. The dev-ops Lambda reads this file of
 * the main commit to show the menu in its request (modules/stack/lambda/dev_ops.py, menu_commands, a regex): keep the
 * command and its description in single quotes, with no other object literal of that shape in this file.
 */
export const BOT_COMMANDS: readonly { command: string; description: string }[] = [
  { command: 'up', description: 'Підняти воркера (Claude Code)' },
  { command: 'down', description: 'Зупинити воркера, зберегти контекст' },
  { command: 'stop', description: 'Зупинити поточну задачу воркера одразу' },
  { command: 'mode', description: 'Режим воркера: bypass, auto, manual, plan' },
  { command: 'model', description: 'Модель Claude: окремо Лямбди і воркера' },
  { command: 'effort', description: 'Effort: low … max, окремо Лямбди і воркера' },
  {
    command: 'autocompact',
    description: 'Автокомпакт: вікно стиснення контексту, окремо Лямбди і воркера',
  },
  { command: 'agents', description: 'Агенти: основний і субагенти, чиї повідомлення дивитись' },
  { command: 'plans', description: 'Збережені плани (режим plan)' },
  { command: 'compact', description: 'Стиснути контекст сесії [інструкція]' },
  { command: 'context', description: 'Контекст сесії і ліміти Claude (5 год, тиждень)' },
  { command: 'background', description: 'Фонові задачі Claude' },
  { command: 'voice', description: 'Голосові відповіді: режим, голос, зразки' },
  { command: 'status', description: 'Статус угорі чату: показати й закріпити заново' },
  { command: 'scheduled', description: 'Заплановані задачі (скасувати)' },
  { command: 'timezone', description: 'Робоча таймзона: назва міста або Europe/Kyiv' },
];
