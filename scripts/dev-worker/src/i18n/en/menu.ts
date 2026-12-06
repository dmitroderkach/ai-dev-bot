import { BOT_COMMANDS } from '../../constants/botCommands';

type Menu = typeof BOT_COMMANDS;

/**
 * English: the bot's command menu, one entry per command (`menu.<command>`), from constants/botCommands (the default
 * menu dev-ops reads); the other languages' menus are set from their catalogues (services/TelegramSetup).
 */
export const menu = Object.fromEntries(
  BOT_COMMANDS.map(({ command, description }) => [`menu.${command}`, description])
) as { readonly [E in Menu[number] as `menu.${E['command']}`]: E['description'] };
