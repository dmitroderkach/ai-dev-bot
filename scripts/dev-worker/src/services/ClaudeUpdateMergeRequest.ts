import { inject, injectable } from '../di/decorators';
import { GitHubClient } from '../clients/github/GitHubClient';
import { LambdaInvoker } from '../clients/aws/LambdaInvoker';
import { TelegramClient } from '../clients/telegram/TelegramClient';
import { CLAUDE_UPDATE } from '../constants/claude-update';
import { Clock } from '../core/Clock';
import { Config } from '../core/Config';
import type { Logger } from '../core/Logger';
import { LoggerFactory } from '../core/LoggerFactory';
import { Translator } from '../i18n/Translator';

/** The PR head's check runs, summarized. */
interface CheckSummary {
  total: number;
  pending: string[];
  failed: string[];
}

interface PullRequest {
  state: string;
  merged?: boolean;
  head: { sha: string };
}

interface CheckRuns {
  check_runs?: { name: string; status: string; conclusion: string | null }[];
}

/**
 * Green Claude Code update, after cli/claude-update/claude-update-open-pr: wait for the PR's own checks, then ask the dev-ops Lambda for the usual
 * merge request (✅ / 🚫 in Telegram; github-gate merges only on the owner's ✅). When the checks fail or do not finish
 * in time, the owner gets a note instead and the PR waits. Nothing is merged from here. A Telegram note that cannot be
 * sent is logged (the step stays green); a GitHub failure fails the step.
 *
 * Env: PR_URL, GITHUB_REPOSITORY, GITHUB_TOKEN (read-only), NAME_PREFIX, TELEGRAM_BOT_TOKEN / TELEGRAM_CHAT_ID;
 * optional CHECKS_TIMEOUT_MS, CHECKS_POLL_MS. The notes are in the Translator's language (the CLI sets it from the
 * owner's settings: ChatLanguageLoader).
 */
@injectable()
export class ClaudeUpdateMergeRequest {
  private readonly logger: Logger;

  constructor(
    @inject(GitHubClient) private readonly github: GitHubClient,
    @inject(LambdaInvoker) private readonly lambda: LambdaInvoker,
    @inject(TelegramClient) private readonly telegram: TelegramClient,
    @inject(Config) private readonly config: Config,
    @inject(Clock) private readonly clock: Clock,
    @inject(Translator) private readonly i18n: Translator,
    @inject(LoggerFactory) loggerFactory: LoggerFactory
  ) {
    this.logger = loggerFactory.create('ClaudeUpdateMergeRequest');
  }

  public async run(): Promise<void> {
    const prefix = this.config.required('NAME_PREFIX');
    const prUrl = this.config.string('PR_URL', '');
    const repo = this.config.required('GITHUB_REPOSITORY');
    const timeoutMs = this.config.number('CHECKS_TIMEOUT_MS', CLAUDE_UPDATE.CHECKS_TIMEOUT_MS);
    const pollMs = this.config.number('CHECKS_POLL_MS', CLAUDE_UPDATE.CHECKS_POLL_MS);
    const number = Number(/\/pull\/(\d+)/.exec(prUrl)?.[1]);
    if (!number) throw new Error(`no PR number in PR_URL=${prUrl}`);

    const deadline = this.clock.now() + timeoutMs;
    let last: CheckSummary = { total: 0, pending: [], failed: [] };
    let settledOnce = false;
    for (;;) {
      const pr = await this.github.getJson<PullRequest>(`repos/${repo}/pulls/${number}`);
      if (pr.state !== 'open') {
        console.log(`PR #${number} is ${pr.merged ? 'merged' : pr.state}: no request`);
        return;
      }
      last = await this.checks(repo, pr.head.sha);
      console.log(
        `PR #${number} ${pr.head.sha.slice(0, 7)}: ${last.total} runs, pending ${last.pending.length}, failed ${last.failed.length}`
      );
      if (last.failed.length > 0) break;
      if (last.total > 0 && last.pending.length === 0) {
        // Jobs that wait for others get their check run only once queued: all completed twice in a row, a poll apart
        if (settledOnce) break;
        settledOnce = true;
      } else {
        settledOnce = false;
      }
      if (this.clock.now() > deadline) break;
      await this.clock.sleep(pollMs);
    }

    if (last.failed.length > 0) {
      await this.note(
        this.i18n.t('ci.checksFailed', { number, failed: last.failed.join(', '), url: prUrl })
      );
      return;
    }
    if (last.total === 0 || last.pending.length > 0) {
      await this.note(
        this.i18n.t('ci.checksTimedOut', {
          number,
          minutes: Math.round(timeoutMs / CLAUDE_UPDATE.MS_PER_MINUTE),
          pending: last.pending.join(', ') || this.i18n.t('ci.noChecks'),
          url: prUrl,
        })
      );
      return;
    }
    const answer = await this.lambda.invoke<{ error?: string }>(`${prefix}-dev-ops`, {
      action: 'merge',
      pr: number,
    });
    console.log(JSON.stringify(answer));
    if (answer?.error) {
      await this.note(
        this.i18n.t('ci.mergeRequestFailed', { number, error: answer.error, url: prUrl })
      );
    }
  }

  private async checks(repo: string, sha: string): Promise<CheckSummary> {
    const runs =
      (await this.github.getJson<CheckRuns>(`repos/${repo}/commits/${sha}/check-runs?per_page=100`))
        .check_runs ?? [];
    return {
      total: runs.length,
      pending: runs.filter((r) => r.status !== 'completed').map((r) => r.name),
      failed: runs
        .filter(
          (r) => r.status === 'completed' && !CLAUDE_UPDATE.CHECK_OK.includes(r.conclusion ?? '')
        )
        .map((r) => r.name),
    };
  }

  private async note(text: string): Promise<void> {
    try {
      await this.telegram.send(text);
    } catch (error) {
      this.logger.error('note not sent', { error, text });
    }
  }
}
