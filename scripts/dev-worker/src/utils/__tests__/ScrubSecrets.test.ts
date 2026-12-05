/** Ported from scripts/oncall/scrub-secrets.test.mjs (expectations unchanged). */
import { describe, expect, it } from 'vitest';
import { REDACTED, scrub, secretValues } from '../ScrubSecrets';

const BOT_SECRET_PART = 'AAHsecretpartofthebottoken_xyz';
const ENV = {
  CLAUDE_CODE_OAUTH_TOKEN: 'sk-ant-oat01-abcdefghijklmnopqrstuvwxyz',
  TELEGRAM_BOT_TOKEN: `123456789:${BOT_SECRET_PART}`,
  TELEGRAM_CHAT_ID: '987654321',
  GITHUB_TOKEN: 'ghs_0123456789abcdefghij',
  SHORT_TOKEN: 'abc',
  PATH: '/usr/bin:/bin:/usr/local/bin:/opt/something/long',
} as const;
const EXPECTED_REPLACEMENTS = 3;

describe('secretValues', () => {
  it('takes tokens and the bot token secret part, not the chat id, short values or PATH', () => {
    const values = secretValues(ENV);
    expect(values).toContain(ENV.CLAUDE_CODE_OAUTH_TOKEN);
    expect(values).toContain(ENV.TELEGRAM_BOT_TOKEN);
    expect(values).toContain(BOT_SECRET_PART);
    expect(values).toContain(ENV.GITHUB_TOKEN);
    expect(values).not.toContain(ENV.TELEGRAM_CHAT_ID);
    expect(values).not.toContain(ENV.SHORT_TOKEN);
    expect(values).not.toContain(ENV.PATH);
    // Longest first
    expect(values).toEqual([...values].sort((a, b) => b.length - a.length));
  });
});

describe('scrub', () => {
  it('replaces plain, JSON-escaped and partial (bot token secret part) occurrences', () => {
    const values = secretValues(ENV);
    const text = [
      `CLAUDE_CODE_OAUTH_TOKEN=${ENV.CLAUDE_CODE_OAUTH_TOKEN}`,
      JSON.stringify({ content: `token ${ENV.TELEGRAM_BOT_TOKEN}\n` }),
      `secret only: ${BOT_SECRET_PART}`,
      'chat 987654321 stays',
    ].join('\n');
    const [clean, count] = scrub(text, values);
    expect(count).toBe(EXPECTED_REPLACEMENTS);
    for (const value of values) expect(clean).not.toContain(value);
    expect(clean).toContain('chat 987654321 stays');
    expect(clean.split(REDACTED).length - 1).toBe(EXPECTED_REPLACEMENTS);
  });

  it('finds a value with characters JSON escapes in a JSON line', () => {
    const values = ['secret"with\\quote-and-more'];
    const line = JSON.stringify({ text: `x ${values[0]} y` });
    const [clean, count] = scrub(line, values);
    expect(count).toBe(1);
    expect((JSON.parse(clean) as { text: string }).text).toBe(`x ${REDACTED} y`);
  });

  it('leaves a clean text alone', () => {
    expect(scrub('all clean', secretValues(ENV))).toEqual(['all clean', 0]);
  });
});
