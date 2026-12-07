/**
 * Claude Code update check (.github/workflows/claude-code-update.yml): the pinned and the newest versions of the Agent
 * SDK (dev worker) and of Claude Code (on-call CLI). Prints GITHUB_OUTPUT lines on stdout (logs go to stderr): update
 * (true / false), sdk, cli, from_sdk, from_cli, branch. No update when the pins are the newest, or when a PR branch for
 * these versions exists already (unless FORCE=true).
 * Usage (repository root): node scripts/dev-worker/dist/cli/claude-update-versions.js >> "$GITHUB_OUTPUT"
 * Env: GITHUB_REPOSITORY, GITHUB_TOKEN (read-only: anonymous API calls share a small per-IP rate limit), FORCE.
 */
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { GitHubClient } from '../../clients/github/GitHubClient';
import { GitHubTokenSource } from '../../clients/github/GitHubTokenSource';
import { CLAUDE_UPDATE } from '../../constants/claude-update';
import { LogSink } from '../../core/LogSink';
import { StderrLogSink } from '../../core/StderrLogSink';
import { createCoreContainer } from '../../di/container-config';
import { runCli } from '../runCli';

interface PackageJson {
  dependencies?: Record<string, string>;
}

const container = createCoreContainer(process.env);
container.bind(LogSink).to(StderrLogSink);
container
  .bind(GitHubTokenSource)
  .toInstance(new GitHubTokenSource(process.env.GITHUB_TOKEN || null));
container.bind(GitHubClient).toSelf();

const npmLatest = (name: string): string =>
  execFileSync('npm', ['view', name, 'version'], { encoding: 'utf8' }).trim();

await runCli('claude-update-versions', container, async () => {
  const pins = JSON.parse(readFileSync(CLAUDE_UPDATE.WORKER_PACKAGE_JSON, 'utf8')) as PackageJson;
  const fromSdk = pins.dependencies?.[CLAUDE_UPDATE.SDK_PACKAGE];
  const fromCli = new RegExp(`${CLAUDE_UPDATE.CLI_PACKAGE}@([0-9][0-9.]*)`).exec(
    readFileSync(CLAUDE_UPDATE.CLI_PIN_FILE, 'utf8')
  )?.[1];
  const sdk = npmLatest(CLAUDE_UPDATE.SDK_PACKAGE);
  const cli = npmLatest(CLAUDE_UPDATE.CLI_PACKAGE);
  const branch = `${CLAUDE_UPDATE.BRANCH_PREFIX}${cli}`;
  const force = process.env.FORCE === 'true';

  let update = sdk !== fromSdk || cli !== fromCli;
  if (update && !force) {
    const response = await container.get<GitHubClient>(GitHubClient).request({
      path: `/repos/${process.env.GITHUB_REPOSITORY}/branches/${encodeURIComponent(branch)}`,
      acceptStatuses: [CLAUDE_UPDATE.NOT_FOUND],
    });
    if (response.status !== CLAUDE_UPDATE.NOT_FOUND) {
      console.error(`${branch} exists already: its PR is waiting for the owner`);
      update = false;
    }
  }
  if (force) update = true;

  console.error(`SDK ${fromSdk} -> ${sdk}, CLI ${fromCli} -> ${cli}, update: ${update}`);
  for (const [key, value] of Object.entries({
    update,
    sdk,
    cli,
    from_sdk: fromSdk,
    from_cli: fromCli,
    branch,
  }))
    console.log(`${key}=${value}`);
});
