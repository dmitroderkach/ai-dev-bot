import { createHash } from 'node:crypto';
import { beforeEach, describe, expect, it } from 'vitest';
import { LIMIT_CONTINUATION } from '../../../constants/limits';
import { createTestContainer } from '../../../test-utils';
import { ClaudeTokenIdentity } from '../ClaudeTokenIdentity';

const TOKEN = 'sk-ant-oat01-the-real-token';
const OTHER_TOKEN = 'sk-ant-oat01-a-new-token';
const hashOf = (token: string) =>
  createHash('sha256').update(token).digest('hex').slice(0, LIMIT_CONTINUATION.TOKEN_HASH_CHARS);

describe('ClaudeTokenIdentity', () => {
  let identity: ClaudeTokenIdentity;

  beforeEach(() => {
    const container = createTestContainer();
    container.bind(ClaudeTokenIdentity).toSelf();
    identity = container.get(ClaudeTokenIdentity);
  });

  it("keeps only the start of the token's SHA-256, never the token", () => {
    identity.set(TOKEN);
    expect(identity.current).toBe(hashOf(TOKEN));
    expect(identity.current).toHaveLength(LIMIT_CONTINUATION.TOKEN_HASH_CHARS);
    expect(TOKEN).not.toContain(String(identity.current));
  });

  it('otherToken: only a record with a hash of another token, while this lane knows its own', () => {
    identity.set(TOKEN);
    expect(identity.otherToken({ tokenHash: hashOf(OTHER_TOKEN) })).toBe(true);
    expect(identity.otherToken({ tokenHash: hashOf(TOKEN) })).toBe(false);
    // Written before hashes: the current token's
    expect(identity.otherToken({})).toBe(false);
    expect(identity.otherToken(null)).toBe(false);
    identity.set('');
    expect(identity.current).toBeNull();
    expect(identity.otherToken({ tokenHash: hashOf(OTHER_TOKEN) })).toBe(false);
  });
});
