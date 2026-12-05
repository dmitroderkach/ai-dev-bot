/** Unit tests of the template update job (update.mjs): `node --test scripts/template-update/*.test.mjs`. */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  compareVersions,
  filesToScan,
  findPins,
  gateFiles,
  pickRelease,
  prBody,
  releasesBetween,
  rewritePins,
  semver,
} from './update.mjs';

const TEMPLATE = 'example-owner/ai-dev-bot';
const MAIN_TF = `module "stack" {
  source = "git::https://github.com/example-owner/ai-dev-bot.git//modules/stack?ref=v1.2.0"
}
module "other" {
  source = "git::https://github.com/someone/else.git//modules/x?ref=v9.9.9"
}`;
const CALLER = `jobs:
  update:
    uses: example-owner/ai-dev-bot/.github/workflows/template-update.yml@v1.2.0
    with:
      template_version: v1.2.0
`;

const release = (tag, extra = {}) => ({
  tag_name: tag,
  draft: false,
  prerelease: false,
  body: `notes ${tag}`,
  ...extra,
});

test('semver: strict vX.Y.Z only', () => {
  assert.deepEqual(semver('v1.10.3'), [1, 10, 3]);
  for (const tag of ['1.2.3', 'v1.2', 'v1.2.3-rc.1', 'v1.2.3.4', 'latest', undefined]) {
    assert.equal(semver(tag), null, String(tag));
  }
  assert.ok(compareVersions('v1.10.0', 'v1.9.9') > 0);
  assert.equal(compareVersions('v2.0.0', 'v2.0.0'), 0);
});

test('findPins / rewritePins: the module source, the reusable workflow and template_version, nothing else', () => {
  assert.deepEqual(findPins(MAIN_TF, TEMPLATE), ['v1.2.0']);
  assert.deepEqual(findPins(CALLER, TEMPLATE), ['v1.2.0', 'v1.2.0']);
  const tf = rewritePins(MAIN_TF, TEMPLATE, 'v1.3.0');
  assert.match(tf, /ai-dev-bot\.git\/\/modules\/stack\?ref=v1\.3\.0/);
  assert.match(tf, /else\.git\/\/modules\/x\?ref=v9\.9\.9/);
  assert.equal(rewritePins(CALLER, TEMPLATE, 'v1.3.0'), CALLER.replaceAll('v1.2.0', 'v1.3.0'));
  // Another owner's fork of the template is not touched
  assert.deepEqual(findPins(MAIN_TF.replace('example-owner', 'fork-owner'), TEMPLATE), []);
});

test('pickRelease: only published releases (no drafts, no pre-releases, strict semver), the newest above current', () => {
  const releases = [
    release('v1.2.0'),
    release('v1.3.0'),
    release('v1.5.0', { draft: true }),
    release('v1.4.0-rc.1', { prerelease: true }),
    release('v1.4.0', { prerelease: true }),
    release('nightly'),
    release('v1.3.1'),
  ];
  assert.equal(pickRelease(releases, 'v1.2.0').tag_name, 'v1.3.1');
  assert.equal(pickRelease(releases, 'v1.3.1'), null);
  // A tag without a published release is not in the Releases API at all: nothing to pick
  assert.equal(pickRelease([], 'v1.2.0'), null);
  assert.deepEqual(
    releasesBetween(releases, 'v1.2.0', 'v1.3.1').map((r) => r.tag_name),
    ['v1.3.0', 'v1.3.1']
  );
});

test('gateFiles: the template files whose change needs the owner’s local apply', () => {
  assert.deepEqual(
    gateFiles([
      { filename: 'modules/stack/dev_worker_ops.tf' },
      { filename: 'modules/stack/gate/plan.sh' },
      { filename: 'modules/stack/lambda/dev_bot.py' },
      { filename: 'modules/stack/fast_lane.tf' },
      { filename: 'scripts/dev-worker/worker.mjs' },
    ]),
    [
      'modules/stack/dev_worker_ops.tf',
      'modules/stack/gate/plan.sh',
      'modules/stack/lambda/dev_bot.py',
    ]
  );
});

test('prBody: release notes oldest first, the gate warning only when needed', () => {
  const body = prBody({
    template: TEMPLATE,
    current: 'v1.2.0',
    target: 'v1.3.1',
    releases: [release('v1.3.0'), release('v1.3.1')],
    gate: ['modules/stack/dev_worker_ops.tf'],
    files: ['terraform/main.tf'],
  });
  assert.match(body, /release \*\*v1\.3\.1\*\*/);
  assert.ok(body.indexOf('## v1.3.0') < body.indexOf('## v1.3.1'));
  assert.match(body, /Gate change/);
  assert.match(body, /compare\/v1\.2\.0\.\.\.v1\.3\.1/);
  const quiet = prBody({
    template: TEMPLATE,
    current: 'v1.2.0',
    target: 'v1.3.0',
    releases: [release('v1.3.0')],
    gate: [],
    files: ['terraform/main.tf'],
  });
  assert.doesNotMatch(quiet, /Gate change/);
});

test('filesToScan: explicit FILES (comma or newline), else terraform/main.tf and the workflows', () => {
  assert.deepEqual(filesToScan({ FILES: 'a.tf, b.yml\nc.tf' }), ['a.tf', 'b.yml', 'c.tf']);
  assert.deepEqual(filesToScan({}, '/nonexistent'), ['terraform/main.tf']);
});
