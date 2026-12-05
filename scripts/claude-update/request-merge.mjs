/**
 * Green Claude Code update, after open-pr.mjs: wait for the PR's own checks, then ask the dev-ops Lambda for the usual
 * merge request (the ✅ merge / 🚫 decline buttons in Telegram, facts read from GitHub by dev-ops; github-gate merges only on
 * the owner's ✅). When the checks fail or do not finish in time, the owner gets a Telegram note instead and the PR
 * waits (the worker can look into it). Nothing is merged from here.
 *
 * Env: PR_URL, GITHUB_REPOSITORY, GITHUB_TOKEN (read-only API calls), TELEGRAM_BOT_TOKEN / TELEGRAM_CHAT_ID,
 * NAME_PREFIX (<project>-<environment>, required). Optional: CHECKS_TIMEOUT_MS, CHECKS_POLL_MS.
 */
import { invoke } from './aws-invoke.mjs';

const e = process.env;
const prefix = e.NAME_PREFIX;
if (!prefix) throw new Error('NAME_PREFIX is not set (<project>-<environment>)');
const timeoutMs = Number(e.CHECKS_TIMEOUT_MS || 45 * 60 * 1000);
const pollMs = Number(e.CHECKS_POLL_MS || 30 * 1000);
// Same rule as dev-ops checks_of: a skipped job decided it has nothing to run
const CHECK_OK = new Set(['success', 'neutral', 'skipped']);

const number = Number(/\/pull\/(\d+)/.exec(e.PR_URL ?? '')?.[1]);
if (!number) {
  console.error(`no PR number in PR_URL=${e.PR_URL ?? ''}`);
  process.exit(1);
}

async function github(path) {
  const res = await fetch(`https://api.github.com/repos/${e.GITHUB_REPOSITORY}${path}`, {
    headers: { Authorization: `Bearer ${e.GITHUB_TOKEN}`, Accept: 'application/vnd.github+json' },
  });
  if (!res.ok) throw new Error(`GitHub ${path}: ${res.status}`);
  return res.json();
}

async function telegram(text) {
  const res = await fetch(`https://api.telegram.org/bot${e.TELEGRAM_BOT_TOKEN}/sendMessage`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ chat_id: e.TELEGRAM_CHAT_ID, text, disable_web_page_preview: true }),
  });
  if (!res.ok) console.error(`Telegram: ${res.status} ${await res.text()}`);
}

/** The PR head's check runs: { pending, failed, total }. */
async function checks(sha) {
  const runs = (await github(`/commits/${sha}/check-runs?per_page=100`)).check_runs ?? [];
  return {
    total: runs.length,
    pending: runs.filter((r) => r.status !== 'completed').map((r) => r.name),
    failed: runs
      .filter((r) => r.status === 'completed' && !CHECK_OK.has(r.conclusion))
      .map((r) => r.name),
  };
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const deadline = Date.now() + timeoutMs;
let last = null;
let settledOnce = false;
for (;;) {
  const pr = await github(`/pulls/${number}`);
  if (pr.state !== 'open') {
    console.log(`PR #${number} is ${pr.merged ? 'merged' : pr.state}: no request`);
    process.exit(0);
  }
  last = await checks(pr.head.sha);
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
  if (Date.now() > deadline) break;
  await sleep(pollMs);
}

if (last.failed.length > 0) {
  await telegram(
    `🔴 Оновлення Claude Code: перевірки PR #${number} впали (${last.failed.join(', ')}), запиту на мердж нема. Можна віддати воркеру: «розбери PR #${number}».\n${e.PR_URL}`
  );
  process.exit(0);
}
if (last.total === 0 || last.pending.length > 0) {
  await telegram(
    `⏳ Оновлення Claude Code: перевірки PR #${number} не закінчились за ${Math.round(timeoutMs / 60000)} хв (${last.pending.join(', ') || 'перевірок нема'}), запиту на мердж нема. Можна віддати воркеру: «запит на мердж PR #${number}».\n${e.PR_URL}`
  );
  process.exit(0);
}
const answer = await invoke(`${prefix}-dev-ops`, { action: 'merge', pr: number });
console.log(JSON.stringify(answer));
if (answer?.error) {
  await telegram(
    `⚠️ Оновлення Claude Code: dev-ops не надіслав запит на мердж PR #${number}: ${answer.error}\n${e.PR_URL}`
  );
}
