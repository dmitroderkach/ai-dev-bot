/**
 * On-call (docs/ONCALL.md, "Agent isolation"): the runner's secret values, and a text with them replaced, for files the
 * agent produced before they leave the runner (cli/oncall/oncall-scrub-secrets).
 */
import type { Environment } from '../../types/environment';

/** Always secrets, whatever their length. */
const NAMED_SECRETS = ['CLAUDE_CODE_OAUTH_TOKEN', 'TELEGRAM_BOT_TOKEN'];
/** Other names that look like a credential (with a value of at least MIN_SECRET_LENGTH). */
const SECRET_NAME = /TOKEN|SECRET|PASSWORD|PRIVATE_KEY|API_KEY/i;
/** Shorter values are not replaced (they would match ordinary text). */
const MIN_SECRET_LENGTH = 16;
/** What a secret value is replaced with. */
export const REDACTED = '[redacted]';

/** Secret values from the environment: the known names and anything else that looks like a credential. */
export function secretValues(environment: Environment): string[] {
  const values = new Set<string>();
  for (const [name, value] of Object.entries(environment)) {
    if (!value) continue;
    if (
      NAMED_SECRETS.includes(name) ||
      (SECRET_NAME.test(name) && value.length >= MIN_SECRET_LENGTH)
    ) {
      values.add(value);
      // The bot token's secret part alone (after "<bot id>:") is a credential too
      if (name === 'TELEGRAM_BOT_TOKEN' && value.includes(':'))
        values.add(value.slice(value.indexOf(':') + 1));
    }
  }
  // Longest first, so a value inside another one never leaves a part of the longer behind
  return [...values]
    .filter((value) => value.length >= MIN_SECRET_LENGTH)
    .sort((a, b) => b.length - a.length);
}

/** The text with every secret value (also JSON-escaped) replaced; [text, count]. */
export function scrub(text: string, values: readonly string[]): [string, number] {
  let count = 0;
  let result = text;
  for (const value of values) {
    for (const form of new Set([value, JSON.stringify(value).slice(1, -1)])) {
      const parts = result.split(form);
      count += parts.length - 1;
      result = parts.join(REDACTED);
    }
  }
  return [result, count];
}
