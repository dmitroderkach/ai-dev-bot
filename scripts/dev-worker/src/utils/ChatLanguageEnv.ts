import { Config } from '../core/Config';
import type { Container } from '../di/container';
import { Translator } from '../i18n/Translator';

/** The chat language of a CLI that posts to the owner's chat from a workflow (en | uk; English when unset). */
export const CHAT_LANGUAGE_ENV = 'CHAT_LANGUAGE';

/**
 * A CLI run by a workflow cannot read state/settings.json (the owner's /language): it speaks the language given in
 * CHAT_LANGUAGE, English by default.
 */
export function useChatLanguageFromEnv(container: Container): void {
  container
    .get<Translator>(Translator)
    .setLanguage(container.get<Config>(Config).string(CHAT_LANGUAGE_ENV, ''));
}
