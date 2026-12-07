import { BOT_COMMANDS } from '../../constants/botCommands';

type Menu = typeof BOT_COMMANDS;

/**
 * English: the bot's command menu, one entry per command (`menu.<command>`), from constants/botCommands (the default
 * menu dev-ops reads); the owner chat's menu is set from the chat language's catalogue (services/chat/ChatMenu).
 */
export const menu = Object.fromEntries(
  BOT_COMMANDS.map(({ command, description }) => [`menu.${command}`, description])
) as { readonly [E in Menu[number] as `menu.${E['command']}`]: E['description'] };
