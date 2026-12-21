import { execFile } from 'node:child_process';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { inject, injectable } from '../../../di/decorators';
import { GitHubClient } from '../../../clients/github/GitHubClient';
import { GitHubTokenSource } from '../../../clients/github/GitHubTokenSource';
import { StateStore } from '../../../clients/aws/StateStore';
import { FAST_LANE } from '../../../constants/fastLane';
import { GITHUB } from '../../../constants/github';
import { ONCALL } from '../../../constants/oncall';
import { BestEffort } from '../../../core/BestEffort';
import { Config } from '../../../core/Config';
import type { Logger } from '../../../core/Logger';
import { LoggerFactory } from '../../../core/LoggerFactory';
import { GitHubApiError } from '../../../errors/GitHubApiError';
import { StateConflictError } from '../../../errors/StateConflictError';
import { Translator } from '../../../i18n/Translator';
import { Chat } from '../../../services/chat/Chat';
import { OwnerTimeZone } from '../../../services/chat/OwnerTimeZone';
import {
  tokenExpiryWarning,
  tokenWarningKey,
  type TokenWarning,
} from '../../../utils/fast-lane/GitHubTokenExpiry';

const execFileAsync = promisify(execFile);
const HTTP_UNAUTHORIZED = 401;
const EXPIRATION_HEADER = 'github-authentication-token-expiration';

/**
 * GitHub for the fast lane, with its read-only token (`github_read_token`, the handler's; never the agent's): JSON and
 * text reads for the tools, the on-call reports (the `oncall` artifact's report.txt), and the owner's notice (once a
 * day) when the token expires soon or no longer works.
 */
@injectable()
export class FastLaneGitHub {
  private readonly logger: Logger;
  private readonly inboxDir: string;
  /** Token warnings this process already handled (`<day>-<reason>`): no S3 call for every GitHub request. */
  private readonly warned = new Set<string>();

  constructor(
    @inject(GitHubClient) private readonly github: GitHubClient,
    @inject(GitHubTokenSource) private readonly tokens: GitHubTokenSource,
    @inject(StateStore) private readonly store: StateStore,
    @inject(Chat) private readonly chat: Chat,
    @inject(OwnerTimeZone) private readonly zone: OwnerTimeZone,
    @inject(BestEffort) private readonly bestEffort: BestEffort,
    @inject(Translator) private readonly i18n: Translator,
    @inject(Config) config: Config,
    @inject(LoggerFactory) loggerFactory: LoggerFactory
  ) {
    this.logger = loggerFactory.create('FastLaneGitHub');
    this.inboxDir = config.string('CHAT_INBOX_DIR', join(FAST_LANE.HOME, 'inbox'));
  }

  /** GET https://api.github.com/<path>, parsed JSON; the token's expiry is watched on every answer. */
  public async getJson<T>(path: string): Promise<T> {
    const tokenSet = Boolean(await this.tokens.token());
    try {
      const response = await this.github.request({ path });
      if (tokenSet)
        void this.noteTokenExpiry(
          tokenExpiryWarning({
            status: response.status,
            expiration: response.headers.get(EXPIRATION_HEADER),
          })
        );
      return response.json<T>();
    } catch (error) {
      if (tokenSet && error instanceof GitHubApiError && error.status === HTTP_UNAUTHORIZED)
        void this.noteTokenExpiry(tokenExpiryWarning({ status: HTTP_UNAUTHORIZED }));
      throw error;
    }
  }

  /** A job's log: GitHub answers with a redirect to the log file (followed; the token is not sent there). */
  public async getText(path: string): Promise<string> {
    return this.github.getText(path);
  }

  /** A file's text through the raw media type: also over 1 MB, where the JSON answer has no content. */
  public async getRaw(path: string): Promise<string> {
    return this.github.getText(path, GITHUB.RAW_MEDIA_TYPE);
  }

  /** A run's `oncall` artifact (a zip; GitHub redirects to the file) -> its report.txt, or null. */
  public async oncallReport(repo: string, runId: number): Promise<string | null> {
    const { artifacts = [] } = await this.getJson<{
      artifacts?: { name: string; expired?: boolean; archive_download_url: string }[];
    }>(`repos/${repo}/actions/runs/${runId}/artifacts`);
    const artifact = artifacts.find((item) => item.name === ONCALL.ARTIFACT && !item.expired);
    if (!artifact) return null;
    const bytes = await this.github.getBytes(artifact.archive_download_url);
    const zip = join(this.inboxDir, `oncall-${Number(runId)}.zip`);
    mkdirSync(this.inboxDir, { recursive: true });
    writeFileSync(zip, bytes);
    try {
      const { stdout: list } = await execFileAsync('unzip', ['-Z1', zip]);
      const entry = list.split('\n').find((name) => name.endsWith('report.txt'));
      if (!entry) return null;
      const { stdout } = await execFileAsync('unzip', ['-p', zip, entry], {
        maxBuffer: FAST_LANE.ONCALL_REPORT_MAX_BYTES,
      });
      return stdout;
    } finally {
      rmSync(zip, { force: true });
    }
  }

  /**
   * Tell the owner (once a day, logged every time) that the read-only GitHub token expires soon or no longer works.
   * Never throws: a GitHub answer is not delayed by it (best effort).
   */
  private async noteTokenExpiry(warning: TokenWarning | null): Promise<void> {
    if (!warning) return;
    this.logger.warn(`github_read_token ${warning.reason}: ${warning.expiresAt ?? 'HTTP 401'}`);
    await this.bestEffort.run(
      { reason: 'GitHub token warning', service: 'Telegram', operation: 'sendMessage' },
      async () => {
        const zone = this.zone.get();
        const today = new Date().toLocaleDateString('en-CA', { timeZone: zone });
        const seen = `${today}-${warning.reason}`;
        if (this.warned.has(seen)) return;
        this.warned.add(seen);
        // One message a day even with concurrent calls: only the call that creates the day's marker sends it
        if (
          !(await this.claimMarker(
            tokenWarningKey(today, warning.reason),
            JSON.stringify({ date: today, ...warning })
          ))
        )
          return;
        const when = warning.expiresAt
          ? new Date(warning.expiresAt).toLocaleString(this.i18n.locale, { timeZone: zone })
          : null;
        await this.chat.say(
          warning.reason === 'expired'
            ? this.i18n.t('fastLane.githubTokenExpired')
            : this.i18n.plural('fastLane.githubTokenExpires', Number(warning.daysLeft), {
                when: String(when),
              })
        );
      }
    );
  }

  /** A once-only marker (create only): true when this call created it, false when it already existed. */
  public async claimMarker(key: string, body: string): Promise<boolean> {
    try {
      await this.store.put(key, body, { ifNoneMatch: '*' });
      return true;
    } catch (error) {
      if (error instanceof StateConflictError) return false;
      throw error;
    }
  }
}
