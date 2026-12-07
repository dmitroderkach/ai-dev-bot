import { createHash } from 'node:crypto';
import { injectable } from '../../di/decorators';
import { LIMIT_CONTINUATION } from '../../constants/limits';

/**
 * Which Claude token this lane uses (the real subscription token its token proxy forwards with, not the placeholder):
 * a plan limit belongs to the token it refused. Kept only as the start of the token's SHA-256 (never the token, never
 * logged); the lane sets it once its token is known.
 */
@injectable()
export class ClaudeTokenIdentity {
  private hash: string | null = null;

  /** The lane's token (none: unknown, every record counts as this token's). */
  public set(token: string | null | undefined): void {
    this.hash = token
      ? createHash('sha256')
          .update(token)
          .digest('hex')
          .slice(0, LIMIT_CONTINUATION.TOKEN_HASH_CHARS)
      : null;
  }

  /** The current token's hash, or null while it is unknown. */
  public get current(): string | null {
    return this.hash;
  }

  /**
   * The record's limit belongs to another token than this lane's (the owner replaced the token): it does not hold here.
   * A record without a hash (written before hashes) or a lane without a token counts as the same token.
   */
  public otherToken(record: { tokenHash?: string } | null | undefined): boolean {
    return Boolean(record?.tokenHash && this.hash && record.tokenHash !== this.hash);
  }
}
