/**
 * Prints an installation token of the dev worker's own GitHub App, for git (credential helper) and gh (the
 * /usr/local/bin/gh wrapper); the worker's token broker serves it to Claude's user. The App is not a bypass actor of
 * the rulesets: it pushes branches, opens PRs and runs workflows, but never updates main or creates version tags.
 * Usage: github-app-token (a wrapper running this bundle). Tokens are cached until 10 minutes before expiry.
 * Env: GITHUB_APP_ID, GITHUB_APP_INSTALLATION_ID, GITHUB_APP_PRIVATE_KEY, GITHUB_REPO, GITHUB_EXTRA_REPOS,
 * GITHUB_APP_CACHE_FILE.
 */
import { AppTokenProvider } from '../../clients/github/AppTokenProvider';
import { createCoreContainer } from '../../di/container-config';

for (const name of ['GITHUB_APP_ID', 'GITHUB_APP_INSTALLATION_ID', 'GITHUB_APP_PRIVATE_KEY']) {
  if (!process.env[name]) {
    console.error(`github-app-token: ${name} is not set`);
    process.exit(1);
  }
}
const container = createCoreContainer(process.env);
container.bind(AppTokenProvider).toSelf();
try {
  process.stdout.write(`${await container.get<AppTokenProvider>(AppTokenProvider).token()}\n`);
} catch (error) {
  console.error(String((error as Error).message ?? error));
  process.exit(1);
}
