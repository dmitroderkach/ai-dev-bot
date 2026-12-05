#!/usr/bin/env node
/**
 * Template updates (docs/TEMPLATE_UPDATES.md): run in a project repository by the reusable workflow
 * .github/workflows/template-update.yml. Finds the template version the project pins (the module source
 * `git::https://github.com/<template>.git//modules/stack?ref=vX.Y.Z`, the reusable workflow pins
 * `uses: <template>/.github/workflows/<file>@vX.Y.Z` and `template_version: vX.Y.Z`), looks for a newer **published
 * release** of the template (a GitHub Release on a vX.Y.Z tag that is neither a draft nor a pre-release: a tag alone is
 * ignored, publishing the release is the owner's step that notifies the projects), and opens or updates one PR in the
 * project (branch `template-update`) that changes only those pins. Never pushes to the default branch.
 *
 * Env: TEMPLATE_REPOSITORY (owner/name), PROJECT_REPOSITORY (owner/name, GITHUB_REPOSITORY), FILES (newline- or
 * comma-separated paths to scan; default terraform/main.tf and .github/workflows/*.yml), PR_TOKEN (opens the PR in the
 * project), BASE_BRANCH (default: the repository's default branch), GITHUB_API_URL (tests). Read-only calls to the
 * public template repository need no token.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { realpathSync } from 'node:fs';

export const BRANCH = 'template-update';
const SEMVER = /^v(\d+)\.(\d+)\.(\d+)$/;
/** Template paths whose change can touch the gate (applied by the owner locally in a project). */
export const GATE_PATHS = [
  'modules/stack/dev_worker_ops.tf',
  'modules/stack/dev_worker.tf',
  'modules/stack/ci_oidc.tf',
  'modules/stack/gate/',
  'modules/stack/codebuild/',
  'modules/stack/lambda/dev_bot.py',
  'modules/stack/lambda/dev_ops.py',
];

const escape = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** [major, minor, patch] of a strict vX.Y.Z, or null. */
export function semver(tag) {
  const match = SEMVER.exec(String(tag ?? ''));
  return match ? match.slice(1, 4).map(Number) : null;
}

export function compareVersions(a, b) {
  const [x, y] = [semver(a), semver(b)];
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] - y[i];
  return 0;
}

/** Patterns of the template pins in a project file (module source, reusable workflow uses, template_version). */
function pinPatterns(template) {
  const repo = escape(template);
  return [
    new RegExp(`(github\\.com/${repo}\\.git//[^"'\\s?]*\\?ref=)(v\\d+\\.\\d+\\.\\d+)`, 'g'),
    new RegExp(`(uses:\\s*${repo}/\\.github/workflows/[^@\\s]+@)(v\\d+\\.\\d+\\.\\d+)`, 'g'),
    new RegExp(`(template_version:\\s*['"]?)(v\\d+\\.\\d+\\.\\d+)`, 'g'),
  ];
}

/** Every pinned version of the template in `text` (in order of appearance). */
export function findPins(text, template) {
  const pins = [];
  for (const pattern of pinPatterns(template)) {
    for (const match of text.matchAll(pattern)) pins.push(match[2]);
  }
  return pins;
}

/** `text` with every template pin set to `version`. */
export function rewritePins(text, template, version) {
  let out = text;
  for (const pattern of pinPatterns(template)) out = out.replace(pattern, `$1${version}`);
  return out;
}

/**
 * The newest published release newer than `current`: GitHub Releases that are not drafts or pre-releases, on a strict
 * vX.Y.Z tag. Returns the release or null.
 */
export function pickRelease(releases, current) {
  const published = (releases ?? []).filter(
    (r) =>
      !r.draft &&
      !r.prerelease &&
      semver(r.tag_name) &&
      (!current || compareVersions(r.tag_name, current) > 0)
  );
  published.sort((a, b) => compareVersions(b.tag_name, a.tag_name));
  return published[0] ?? null;
}

/** The published releases after `current` up to and including `target`, oldest first (for the PR body). */
export function releasesBetween(releases, current, target) {
  return (releases ?? [])
    .filter(
      (r) =>
        !r.draft &&
        !r.prerelease &&
        semver(r.tag_name) &&
        (!current || compareVersions(r.tag_name, current) > 0) &&
        compareVersions(r.tag_name, target) <= 0
    )
    .sort((a, b) => compareVersions(a.tag_name, b.tag_name));
}

/** Template files changed between the versions that can touch the gate. */
export function gateFiles(files) {
  return (files ?? [])
    .map((f) => f.filename ?? f)
    .filter((name) =>
      GATE_PATHS.some((path) => (path.endsWith('/') ? name.startsWith(path) : name === path))
    );
}

export function prTitle(template, version) {
  return `Template ${template.split('/')[1]} ${version}`;
}

export function prBody({ template, current, target, releases, gate, files }) {
  const lines = [
    `Moves this project to the template release **${target}** of \`${template}\` (from ${current ?? 'an unknown version'}).`,
    '',
    `This PR changes only the template pins (${files.map((f) => `\`${f}\``).join(', ')}). Opened by the template update job (docs/TEMPLATE_UPDATES.md of the template); it goes through this project's normal checks and gate.`,
    '',
  ];
  if (gate.length) {
    lines.push(
      `> **Gate change**: between ${current} and ${target} the template changed files of the gate (${gate
        .map((f) => `\`${f}\``)
        .join(', ')}). The owner applies this change locally (no ✅ for gate changes).`,
      ''
    );
  }
  lines.push(
    'After the merge: the module change needs a plan / apply, and a new worker image from this template version (image publish).',
    ''
  );
  for (const release of releases) {
    lines.push(`## ${release.tag_name}`, '', (release.body || '(no release notes)').trim(), '');
  }
  lines.push(`Template changes: https://github.com/${template}/compare/${current}...${target}`);
  return lines.join('\n');
}

/** The files to scan: explicit FILES, else terraform/main.tf and the workflow files. */
export function filesToScan(env, root = '.') {
  if (env.FILES && env.FILES.trim()) {
    return env.FILES.split(/[\n,]/)
      .map((f) => f.trim())
      .filter(Boolean);
  }
  const out = ['terraform/main.tf'];
  const workflows = join(root, '.github/workflows');
  if (existsSync(workflows)) {
    for (const name of readdirSync(workflows)) {
      if (/\.ya?ml$/.test(name)) out.push(`.github/workflows/${name}`);
    }
  }
  return out;
}

async function api(path, { token, method = 'GET', body, base } = {}) {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: {
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': 'ai-dev-bot-template-update',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(body ? { 'Content-Type': 'application/json' } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`${method} ${path}: ${res.status} ${text.slice(0, 300)}`);
  return text ? JSON.parse(text) : null;
}

export async function main(env = process.env) {
  const template = env.TEMPLATE_REPOSITORY;
  const project = env.PROJECT_REPOSITORY || env.GITHUB_REPOSITORY;
  const base = env.GITHUB_API_URL || 'https://api.github.com';
  if (!template || !project)
    throw new Error('TEMPLATE_REPOSITORY and PROJECT_REPOSITORY are required');

  const files = filesToScan(env).filter((f) => existsSync(f));
  const contents = Object.fromEntries(files.map((f) => [f, readFileSync(f, 'utf8')]));
  const pins = [
    ...new Set(Object.values(contents).flatMap((text) => findPins(text, template))),
  ].filter(semver);
  if (!pins.length) {
    console.log(`no pin of ${template} found in ${files.join(', ')}: nothing to do`);
    return { status: 'no-pins' };
  }
  // Mixed pins: the lowest one is the version the project is on
  const current = pins.sort(compareVersions)[0];
  const releases = await api(`/repos/${template}/releases?per_page=100`, { base });
  const target = pickRelease(releases, current);
  if (!target) {
    console.log(`${project} is on ${current}; no newer published release of ${template}`);
    return { status: 'up-to-date', current };
  }
  const version = target.tag_name;
  const changed = [];
  for (const [file, text] of Object.entries(contents)) {
    const next = rewritePins(text, template, version);
    if (next !== text) {
      writeFileSync(file, next);
      changed.push(file);
    }
  }
  const compare = await api(`/repos/${template}/compare/${current}...${version}`, { base }).catch(
    (error) => {
      console.error(`compare ${current}...${version}: ${error.message}`);
      return { files: [] };
    }
  );
  const body = prBody({
    template,
    current,
    target: version,
    releases: releasesBetween(releases, current, version),
    gate: gateFiles(compare.files),
    files: changed,
  });
  const title = prTitle(template, version);
  if (!env.PR_TOKEN) throw new Error('PR_TOKEN is required to open the PR');
  const repo = await api(`/repos/${project}`, { token: env.PR_TOKEN, base });
  const baseBranch = env.BASE_BRANCH || repo.default_branch;
  const git = (...args) => execFileSync('git', args, { stdio: ['ignore', 2, 2] });
  git('config', 'user.name', env.GIT_AUTHOR || 'ai-dev-bot-template-update');
  git(
    'config',
    'user.email',
    `${env.GIT_AUTHOR || 'ai-dev-bot-template-update'}@users.noreply.github.com`
  );
  git('checkout', '-B', BRANCH);
  git('add', ...changed);
  git('commit', '-m', `${title}\n\nTemplate pins ${current} -> ${version} (template update job).`);
  // Our own branch: replaced on every run, so an open PR always shows the newest release
  git(
    '-c',
    'http.https://github.com/.extraheader=',
    'push',
    '--force',
    `https://x-access-token:${env.PR_TOKEN}@github.com/${project}.git`,
    `HEAD:refs/heads/${BRANCH}`
  );
  const [owner] = project.split('/');
  const open = await api(`/repos/${project}/pulls?state=open&head=${owner}:${BRANCH}`, {
    token: env.PR_TOKEN,
    base,
  });
  if (open.length) {
    await api(`/repos/${project}/pulls/${open[0].number}`, {
      token: env.PR_TOKEN,
      method: 'PATCH',
      body: { title, body },
      base,
    });
    console.log(`updated ${open[0].html_url} -> ${version}`);
    return { status: 'updated', url: open[0].html_url, version };
  }
  const pr = await api(`/repos/${project}/pulls`, {
    token: env.PR_TOKEN,
    method: 'POST',
    body: { title, head: BRANCH, base: baseBranch, body },
    base,
  });
  console.log(`opened ${pr.html_url} -> ${version}`);
  return { status: 'opened', url: pr.html_url, version };
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(String(error.message ?? error));
    process.exit(1);
  });
}
