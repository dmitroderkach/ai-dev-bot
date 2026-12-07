/**
 * Green Claude Code update: commit the bumped pins on deps/claude-code-<cli>, push it and open a PR with a token that
 * starts the PR's checks (a PR opened with GITHUB_TOKEN starts none). Prints url=<PR url> on stdout (GITHUB_OUTPUT;
 * logs and git's output go to stderr). Two modes:
 * - a repository with its own stack (NAME_PREFIX set): the automation App's token from the oncall-schedule Lambda
 *   (action app_token), the commit authored by the App's bot (AUTOMATION_APP_SLUG, default <project>-automation);
 * - the template itself, no deployed stack (UPDATE_PR_TOKEN set): that token (the template's automation App token
 *   once it has a stack, or a fine-grained PAT for this repository only; docs/SETUP.md), the commit authored by
 *   UPDATE_PR_AUTHOR (default CLAUDE_UPDATE.DEFAULT_AUTHOR).
 * Usage (repository root): node scripts/dev-worker/dist/cli/claude-update-open-pr.js >> "$GITHUB_OUTPUT"
 * Env: SDK, CLI, FROM_SDK, FROM_CLI, RUN_URL, GITHUB_REPOSITORY, NAME_PREFIX / UPDATE_PR_TOKEN, AWS_REGION.
 */
import { execFileSync } from 'node:child_process';
import { AwsClients } from '../../clients/aws/AwsClients';
import { GitHubClient } from '../../clients/github/GitHubClient';
import { GitHubTokenSource } from '../../clients/github/GitHubTokenSource';
import { LambdaInvoker } from '../../clients/aws/LambdaInvoker';
import { AWS } from '../../constants/aws';
import { CLAUDE_UPDATE } from '../../constants/claude-update';
import { BestEffort } from '../../core/BestEffort';
import { LogSink } from '../../core/LogSink';
import { StderrLogSink } from '../../core/StderrLogSink';
import { createCoreContainer } from '../../di/container-config';
import { ExternalServiceError } from '../../errors/ExternalServiceError';
import { runCli } from '../runCli';

interface PullRequest {
  number: number;
  html_url: string;
  head?: { ref?: string; repo?: { full_name?: string } | null };
}

const env = process.env;
const container = createCoreContainer({ ...env, AWS_REGION: env.AWS_REGION || AWS.DEFAULT_REGION });
container.bind(LogSink).to(StderrLogSink);
container.bind(AwsClients).toSelf();
container.bind(LambdaInvoker).toSelf();

/**
 * One git command, its output on stderr (stdout is GITHUB_OUTPUT). A failure names only the subcommand: the push URL
 * carries the token.
 */
function git(...args: string[]): void {
  try {
    execFileSync('git', args, { stdio: ['ignore', 2, 2] });
  } catch (error) {
    const operation = args.find((arg) => !arg.startsWith('-') && !arg.includes('=')) ?? 'git';
    const status = (error as { status?: number }).status;
    throw new ExternalServiceError(`git ${operation}: exit status ${status}`, 'git', operation, 1);
  }
}

/** The token that pushes and opens the PR, and the commit's author. */
async function identity(): Promise<{ token: string; author: string; email: string }> {
  const author = env.UPDATE_PR_AUTHOR || CLAUDE_UPDATE.DEFAULT_AUTHOR;
  if (env.UPDATE_PR_TOKEN)
    return { token: env.UPDATE_PR_TOKEN, author, email: `${author}@users.noreply.github.com` };
  const prefix = env.NAME_PREFIX;
  if (!prefix)
    throw new Error(
      'Neither UPDATE_PR_TOKEN (the template without a stack) nor NAME_PREFIX (<project>-<environment>, a stack) is set'
    );
  const answer = await container
    .get<LambdaInvoker>(LambdaInvoker)
    .invoke<{ token?: string }>(`${prefix}-oncall-schedule`, { action: 'app_token' });
  if (!answer?.token) throw new Error(`${prefix}-oncall-schedule app_token: no token`);
  // The automation App's bot account authors the commit (its slug: AUTOMATION_APP_SLUG, default <project>-automation)
  const appSlug = env.AUTOMATION_APP_SLUG || `${prefix.replace(/-[^-]+$/, '')}-automation`;
  return {
    token: answer.token,
    author: `${appSlug}[bot]`,
    email: `${appSlug}[bot]@users.noreply.github.com`,
  };
}

function prBody(): string {
  const { SDK, CLI, FROM_SDK, FROM_CLI, RUN_URL } = env;
  return [
    '## What',
    '',
    `- Dev worker: \`${CLAUDE_UPDATE.SDK_PACKAGE}\` ${FROM_SDK} -> **${SDK}** (\`${CLAUDE_UPDATE.WORKER_PACKAGE_JSON}\`, lock).`,
    `- Agent run (the projects' on-call): \`${CLAUDE_UPDATE.CLI_PACKAGE}\` ${FROM_CLI} -> **${CLI}** (\`${CLAUDE_UPDATE.CLI_PIN_FILE}\`).`,
    '',
    '## Checked by the weekly update job',
    '',
    '- worker unit tests and `node --check`;',
    '- SDK contract smoke test with the real Claude (`scripts/dev-worker/src/cli/claude-update/sdk-smoke.ts`): permission callback allow / deny, AskUserQuestion answers, permission mode status, model switch, background task events, rate-limit event, resume with `CLAUDE_CODE_TRANSCRIPT_LOCAL_GC`;',
    '- the worker end to end with a fake AWS / Telegram and the real Claude (`scripts/claude-update/worker-e2e.sh`);',
    '- the fast lane smoke test with an in-memory state bucket, a GitHub stub and the real Claude (`scripts/dev-worker/src/cli/claude-update/fast-lane-smoke.ts`): its exact tool list, the child environment with only the proxy placeholder, an answer through an in-process tool, no way to run a command;',
    '- Claude Code in print mode, as the agent run starts it (its isolation test runs on this PR: `oncall-agent-isolation.yml`).',
    '',
    `Run: ${RUN_URL}`,
    '',
    'Changelogs: [Agent SDK](https://github.com/anthropics/claude-agent-sdk-typescript/blob/main/CHANGELOG.md), [Claude Code](https://github.com/anthropics/claude-code/blob/main/CHANGELOG.md).',
    '',
    env.NAME_PREFIX
      ? 'After the merge, `dev-worker-publish.yml` asks the owner (Telegram, ✅) to publish the worker image; the on-call uses the new CLI from its next run.'
      : 'After the merge, publish a release of the template (a vX.Y.Z GitHub Release, not a draft or pre-release): every project subscribed to template updates then gets a PR moving its module to it (docs/TEMPLATE_UPDATES.md).',
  ].join('\n');
}

/** Earlier update PRs still open (declined or never merged): closed as superseded, their branches deleted. */
async function closeSuperseded(github: GitHubClient, repo: string, pr: PullRequest): Promise<void> {
  const open = await github.getJson<PullRequest[]>(
    `/repos/${repo}/pulls?state=open&per_page=${CLAUDE_UPDATE.OPEN_PULLS_PER_PAGE}`
  );
  for (const old of open) {
    const ref = old.head?.ref ?? '';
    if (old.number === pr.number || !ref.startsWith(CLAUDE_UPDATE.BRANCH_PREFIX)) continue;
    if (old.head?.repo?.full_name !== repo) continue;
    await github.request({
      method: 'POST',
      path: `/repos/${repo}/issues/${old.number}/comments`,
      body: {
        body: `Superseded by #${pr.number} (Claude Code ${env.CLI}); closed by the weekly update job.`,
      },
    });
    await github.request({
      method: 'PATCH',
      path: `/repos/${repo}/pulls/${old.number}`,
      body: { state: 'closed' },
    });
    await github.request({ method: 'DELETE', path: `/repos/${repo}/git/refs/heads/${ref}` });
    console.error(`closed superseded PR #${old.number} (${ref})`);
  }
}

await runCli('claude-update-open-pr', container, async () => {
  const repo = env.GITHUB_REPOSITORY ?? '';
  const branch = `${CLAUDE_UPDATE.BRANCH_PREFIX}${env.CLI}`;
  const { token, author, email } = await identity();
  git('config', 'user.name', author);
  git('config', 'user.email', email);
  // A forced run on the current versions (workflow input `force`): checks only, nothing to propose
  const changed = execFileSync('git', [
    'status',
    '--porcelain',
    '--',
    CLAUDE_UPDATE.WORKER_DIR,
    CLAUDE_UPDATE.CLI_PIN_FILE,
  ])
    .toString()
    .trim();
  if (!changed) {
    console.error('the pins are the newest versions: no PR');
    console.log('url=');
    return;
  }
  git('checkout', '-b', branch);
  git(
    'add',
    CLAUDE_UPDATE.WORKER_PACKAGE_JSON,
    CLAUDE_UPDATE.WORKER_PACKAGE_LOCK,
    CLAUDE_UPDATE.CLI_PIN_FILE
  );
  git(
    'commit',
    '-m',
    `Claude Code ${env.CLI} (Agent SDK ${env.SDK})\n\nWeekly update check: unit tests, the SDK contract smoke test, the worker end to end, the fast lane smoke test and the on-call CLI smoke test passed (${env.RUN_URL}).`
  );
  // The checkout's GITHUB_TOKEN header is cleared for the push, so the App's token in the URL is used (a push as
  // github-actions[bot] is refused and would start no checks)
  git(
    '-c',
    'http.https://github.com/.extraheader=',
    'push',
    `https://x-access-token:${token}@github.com/${repo}.git`,
    `HEAD:refs/heads/${branch}`
  );

  container.bind(GitHubTokenSource).toInstance(new GitHubTokenSource(token));
  container.bind(GitHubClient).toSelf();
  const github = container.get<GitHubClient>(GitHubClient);
  const pr = (
    await github.request({
      method: 'POST',
      path: `/repos/${repo}/pulls`,
      body: {
        title: `Claude Code ${env.CLI} (Agent SDK ${env.SDK})`,
        head: branch,
        base: 'main',
        body: prBody(),
      },
    })
  ).json<PullRequest>();
  // Best effort: a failure here leaves the old PRs open and does not fail the new one
  await container
    .get<BestEffort>(BestEffort)
    .run(
      { reason: 'superseded update PRs', service: 'GitHub', operation: 'close superseded' },
      () => closeSuperseded(github, repo, pr)
    );
  console.log(`url=${pr.html_url}`);
});
