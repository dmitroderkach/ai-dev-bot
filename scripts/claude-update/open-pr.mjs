/**
 * Green Claude Code update: commit the bumped pins on deps/claude-code-<cli>, push it and open a PR as the GitHub App
 * (a short-lived token from the oncall-schedule Lambda, action app_token), so the PR's checks run. Prints url=<PR url>.
 */
import { execFileSync } from 'node:child_process';
import { invoke } from './aws-invoke.mjs';

const { SDK, CLI, FROM_SDK, FROM_CLI, RUN_URL, GITHUB_REPOSITORY } = process.env;
const branch = `deps/claude-code-${CLI}`;
const prefix = process.env.NAME_PREFIX;
if (!prefix)
  throw new Error(
    'NAME_PREFIX is not set (<project>-<environment>, the stack module output name_prefix)'
  );
// The automation App's bot account authors the commit (its slug: AUTOMATION_APP_SLUG, default <project>-automation)
const appSlug = process.env.AUTOMATION_APP_SLUG || `${prefix.replace(/-[^-]+$/, '')}-automation`;
const { token } = await invoke(`${prefix}-oncall-schedule`, { action: 'app_token' });
// Output to stderr: stdout is GITHUB_OUTPUT. The checkout's GITHUB_TOKEN header is cleared for the push, so the
// app's token in the URL is used (a push as github-actions[bot] is refused and would start no checks).
const git = (...args) => execFileSync('git', args, { stdio: ['ignore', 2, 2] });

git('config', 'user.name', `${appSlug}[bot]`);
git('config', 'user.email', `${appSlug}[bot]@users.noreply.github.com`);
// A forced run on the current versions (workflow input `force`): checks only, nothing to propose
if (
  execFileSync('git', [
    'status',
    '--porcelain',
    '--',
    'scripts/dev-worker',
    '.github/workflows/oncall.yml',
  ])
    .toString()
    .trim() === ''
) {
  console.error('the pins are the newest versions: no PR');
  console.log('url=');
  process.exit(0);
}
git('checkout', '-b', branch);
git(
  'add',
  'scripts/dev-worker/package.json',
  'scripts/dev-worker/package-lock.json',
  '.github/workflows/oncall.yml'
);
git(
  'commit',
  '-m',
  `Claude Code ${CLI} (Agent SDK ${SDK})\n\nWeekly update check: unit tests, the SDK contract smoke test, the worker end to end, the fast lane smoke test and the on-call CLI smoke test passed (${RUN_URL}).`
);
git(
  '-c',
  'http.https://github.com/.extraheader=',
  'push',
  `https://x-access-token:${token}@github.com/${GITHUB_REPOSITORY}.git`,
  `HEAD:refs/heads/${branch}`
);

const body = [
  '## What',
  '',
  `- Dev worker: \`@anthropic-ai/claude-agent-sdk\` ${FROM_SDK} -> **${SDK}** (\`scripts/dev-worker/package.json\`, lock).`,
  `- On-call: \`@anthropic-ai/claude-code\` ${FROM_CLI} -> **${CLI}** (\`.github/workflows/oncall.yml\`).`,
  '',
  '## Checked by the weekly update job',
  '',
  '- worker unit tests and `node --check`;',
  '- SDK contract smoke test with the real Claude (`scripts/dev-worker/sdk-smoke.mjs`): permission callback allow / deny, AskUserQuestion answers, permission mode status, model switch, background task events, rate-limit event, resume with `CLAUDE_CODE_TRANSCRIPT_LOCAL_GC`;',
  '- the worker end to end with a fake AWS / Telegram and the real Claude (`scripts/claude-update/worker-e2e.sh`);',
  '- the fast lane smoke test with an in-memory state bucket, a GitHub stub and the real Claude (`scripts/dev-worker/fast-lane-smoke.mjs`): its exact tool list, the child environment with only the proxy placeholder, an answer through an in-process tool, no way to run a command;',
  '- the on-call CLI in print mode.',
  '',
  `Run: ${RUN_URL}`,
  '',
  'Changelogs: [Agent SDK](https://github.com/anthropics/claude-agent-sdk-typescript/blob/main/CHANGELOG.md), [Claude Code](https://github.com/anthropics/claude-code/blob/main/CHANGELOG.md).',
  '',
  'After the merge, `dev-worker-publish.yml` asks the owner (Telegram, ✅) to publish the worker image; the on-call uses the new CLI from its next run.',
].join('\n');
const res = await fetch(`https://api.github.com/repos/${GITHUB_REPOSITORY}/pulls`, {
  method: 'POST',
  headers: {
    Authorization: `Bearer ${token}`,
    Accept: 'application/vnd.github+json',
    'Content-Type': 'application/json',
  },
  body: JSON.stringify({
    title: `Claude Code ${CLI} (Agent SDK ${SDK})`,
    head: branch,
    base: 'main',
    body,
  }),
});
const pr = await res.json();
if (!res.ok) throw new Error(`PR: ${res.status} ${pr.message ?? ''}`);

// Earlier update PRs still open (declined or never merged) are superseded by this one: closed, their branches deleted.
// Best effort: a failure here leaves them open and does not fail the new PR.
async function api(method, path, payload) {
  const r = await fetch(`https://api.github.com/repos/${GITHUB_REPOSITORY}${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: 'application/vnd.github+json',
      'Content-Type': 'application/json',
    },
    body: payload ? JSON.stringify(payload) : undefined,
  });
  if (!r.ok) throw new Error(`${method} ${path}: ${r.status}`);
  return r.status === 204 ? null : r.json();
}
try {
  const open = await api('GET', '/pulls?state=open&per_page=100');
  for (const old of open) {
    const ref = old.head?.ref ?? '';
    if (old.number === pr.number || !ref.startsWith('deps/claude-code-')) continue;
    if (old.head?.repo?.full_name !== GITHUB_REPOSITORY) continue;
    await api('POST', `/issues/${old.number}/comments`, {
      body: `Superseded by #${pr.number} (Claude Code ${CLI}); closed by the weekly update job.`,
    });
    await api('PATCH', `/pulls/${old.number}`, { state: 'closed' });
    await api('DELETE', `/git/refs/heads/${ref}`);
    console.error(`closed superseded PR #${old.number} (${ref})`);
  }
} catch (error) {
  console.error(`superseded PRs: ${error.message}`);
}
console.log(`url=${pr.html_url}`);
