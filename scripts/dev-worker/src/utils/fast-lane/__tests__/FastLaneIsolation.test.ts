import { describe, expect, it } from 'vitest';
import { checkChildEnv, checkToolList, childEnv } from '../FastLaneIsolation';

describe('FastLaneIsolation', () => {
  const PROXY = {
    home: '/tmp/fast-lane',
    proxyUrl: 'http://127.0.0.1:4000',
    placeholder: 'sk-ant-oat01-proxy-abc',
  };

  const SECRET = 'telegram-bot-secret-123';

  describe('child environment', () => {
    it('has only the allowed names and the placeholder token, nothing inherited', () => {
      const env = childEnv(PROXY);
      expect(Object.keys(env).sort()).toEqual(
        [
          'ANTHROPIC_BASE_URL',
          'CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC',
          'CLAUDE_CODE_OAUTH_TOKEN',
          'CLAUDE_CODE_TRANSCRIPT_LOCAL_GC',
          'CLAUDE_CONFIG_DIR',
          'DISABLE_AUTOUPDATER',
          'HOME',
          'PATH',
        ].sort()
      );
      expect(env.CLAUDE_CODE_OAUTH_TOKEN).toBe(PROXY.placeholder);
      expect(checkChildEnv(env, { placeholder: PROXY.placeholder, secrets: [SECRET] })).toEqual([]);
    });

    it('fails the self-check on an extra variable, the real token or a leaked secret', () => {
      const env = childEnv(PROXY);
      expect(
        checkChildEnv({ ...env, AWS_SECRET_ACCESS_KEY: 'x' }, { placeholder: PROXY.placeholder })
      ).toEqual(['unexpected variable AWS_SECRET_ACCESS_KEY']);
      expect(
        checkChildEnv(
          { ...env, CLAUDE_CODE_OAUTH_TOKEN: 'real' },
          { placeholder: PROXY.placeholder }
        )
      ).toEqual(['the Claude token is not the proxy placeholder']);
      expect(
        checkChildEnv(
          { ...env, HOME: `/tmp/${SECRET}` },
          { placeholder: PROXY.placeholder, secrets: [SECRET] }
        )
      ).toEqual(['a secret value in the environment']);
    });

    it('checks the tool list exactly', () => {
      expect(checkToolList(['a', 'b'], ['a', 'b'])).toEqual({ unexpected: [], missing: [] });
      expect(checkToolList(['a', 'Bash'], ['a', 'b'])).toEqual({
        unexpected: ['Bash'],
        missing: ['b'],
      });
      expect(checkToolList(undefined, ['a'])).toEqual({ unexpected: [], missing: ['a'] });
    });
  });
});
