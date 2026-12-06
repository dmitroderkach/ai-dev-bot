/**
 * The chat language of the workflows' CLIs (oncall.yml, claude-code-update.yml), end to end: the bundled CLI runs as a
 * process against the S3 fake, as the workflow step runs it with the ci role, and speaks the owner's /language from
 * state/settings.json (services/ChatLanguageLoader): no file or no key: the default language; any failed read
 * (AccessDenied too: the ci role may list that key, so a missing one is NoSuchKey) fails the step, naming the object
 * and the cause.
 */
import { spawnSync, type SpawnSyncReturns } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { SETTINGS_KEY } from '../src/utils/Settings';
import { createTranslator } from '../src/test-utils/translator';
import { BUCKET, IntegrationWorld } from './harness';

const DIST_CLI = resolve(__dirname, '../dist/cli');
const UK_SETTINGS = { shared: { language: 'uk' } };
const ACCESS_DENIED = { name: 'AccessDenied', status: 403 };
const INTERNAL_ERROR = { name: 'InternalError', status: 500 };
const SETTINGS_URI = `s3://${BUCKET}/${SETTINGS_KEY}`;
const CLAUDE_UPDATE_RUN = {
  UNIT: 'success',
  SMOKE: 'success',
  WORKER: 'success',
  FAST_LANE: 'success',
  CLI_SMOKE: 'success',
  CLI: '2.2',
  SDK: '0.4',
  FROM_CLI: '2.1',
  FROM_SDK: '0.3',
  PR_URL: 'https://github.com/example-owner/example-project/pull/5',
  RUN_URL: 'https://github.com/example-owner/example-project/actions/runs/1',
  NAME_PREFIX: 'example-project-prod',
};
const english = createTranslator();
const ukrainian = createTranslator('uk');

describe('the chat language of the workflow CLIs', () => {
  let world: IntegrationWorld;
  let work: string;

  beforeEach(() => {
    world = new IntegrationWorld();
    work = join(world.root, 'home');
    mkdirSync(join(work, 'oncall'), { recursive: true });
    writeFileSync(
      join(work, 'oncall', 'results-summary.json'),
      JSON.stringify({ found: true, failed: [{}] })
    );
  });

  afterEach(() => world.cleanup());

  const failRead = (key: string, error: { name: string; status: number }) =>
    world.writeJson('s3-failures.json', { [key]: error });

  const run = (
    cli: string,
    args: string[] = [],
    env: Record<string, string> = {}
  ): SpawnSyncReturns<string> =>
    spawnSync(process.execPath, [join(DIST_CLI, cli), ...args], {
      cwd: work,
      env: world.baseEnv({ GITHUB_OUTPUT: join(work, 'github-output'), ...env }),
      encoding: 'utf8',
    });

  // The CLI's log lines (JSON, on stdout) and anything else it printed
  const logOf = (result: SpawnSyncReturns<string>) => `${result.stdout}${result.stderr}`;

  const oncallFile = (name: string) => readFileSync(join(work, 'oncall', name), 'utf8');

  describe('oncall-report decide (the on-call report and the agent)', () => {
    it("the owner's /language: Ukrainian reasons, Ukrainian for the agent", () => {
      world.seedS3(SETTINGS_KEY, UK_SETTINGS);
      const result = run('oncall-report.js', ['decide'], { CHECKS_OUTCOME: 'success' });
      expect(result.status).toBe(0);
      expect(oncallFile('language.txt')).toBe(ukrainian.profile.englishName);
      expect(oncallFile('reasons.txt')).toBe(ukrainian.t('oncall.failed', { count: 1 }));
      expect(readFileSync(join(work, 'github-output'), 'utf8')).toBe('report=true\n');
    });

    it('no settings file: English', () => {
      expect(run('oncall-report.js', ['decide'], { CHECKS_OUTCOME: 'success' }).status).toBe(0);
      expect(oncallFile('language.txt')).toBe(english.profile.englishName);
      expect(oncallFile('reasons.txt')).toBe(english.t('oncall.failed', { count: 1 }));
    });

    it('settings without a language: English', () => {
      world.seedS3(SETTINGS_KEY, { shared: { timeZone: 'Europe/Kyiv' } });
      expect(run('oncall-report.js', ['decide'], { CHECKS_OUTCOME: 'success' }).status).toBe(0);
      expect(oncallFile('language.txt')).toBe(english.profile.englishName);
    });

    it('AccessDenied (a permission problem: a missing key is NoSuchKey for the ci role) fails the step', () => {
      failRead(SETTINGS_KEY, ACCESS_DENIED);
      expect(run('oncall-report.js', ['decide'], { CHECKS_OUTCOME: 'success' }).status).toBe(1);
    });

    it('any other failed read fails the step, naming the object and the cause', () => {
      world.seedS3(SETTINGS_KEY, UK_SETTINGS);
      failRead(SETTINGS_KEY, INTERNAL_ERROR);
      const result = run('oncall-report.js', ['decide'], { CHECKS_OUTCOME: 'success' });
      expect(result.status).toBe(1);
      expect(logOf(result)).toContain(SETTINGS_URI);
      expect(logOf(result)).toContain(INTERNAL_ERROR.name);
      expect(existsSync(join(work, 'oncall', 'language.txt'))).toBe(false);
    });

    it('no state bucket fails the step', () => {
      const result = run('oncall-report.js', ['decide'], {
        CHECKS_OUTCOME: 'success',
        STATE_BUCKET: '',
      });
      expect(result.status).toBe(1);
      expect(logOf(result)).toContain('STATE_BUCKET');
    });
  });

  it('oncall-report message: in the owner’s /language', () => {
    world.seedS3(SETTINGS_KEY, UK_SETTINGS);
    writeFileSync(join(work, 'oncall', 'reasons.txt'), 'x');
    expect(
      run('oncall-report.js', ['message'], { RUN_URL: CLAUDE_UPDATE_RUN.RUN_URL }).status
    ).toBe(0);
    expect(oncallFile('message.txt')).toContain(ukrainian.t('oncall.investigationFailed'));
  });

  describe('claude-update-report', () => {
    it("with a stack: the owner's /language", () => {
      world.seedS3(SETTINGS_KEY, UK_SETTINGS);
      const result = run('claude-update-report.js', [], CLAUDE_UPDATE_RUN);
      expect(result.status).toBe(0);
      expect(result.stdout).toContain(ukrainian.t('ci.unitTests'));
    });

    it('the template without a stack: English, nothing read', () => {
      world.seedS3(SETTINGS_KEY, UK_SETTINGS);
      failRead(SETTINGS_KEY, INTERNAL_ERROR);
      const result = run('claude-update-report.js', [], {
        ...CLAUDE_UPDATE_RUN,
        NO_STACK: 'true',
        STATE_BUCKET: '',
      });
      expect(result.status).toBe(0);
      expect(result.stdout).toContain(english.t('ci.unitTests'));
    });

    it('with a stack, a failed read fails the step', () => {
      failRead(SETTINGS_KEY, INTERNAL_ERROR);
      const result = run('claude-update-report.js', [], {
        ...CLAUDE_UPDATE_RUN,
        NO_STACK: 'false',
      });
      expect(result.status).toBe(1);
      expect(logOf(result)).toContain(SETTINGS_URI);
    });
  });

  it('claude-update-request-merge: a failed read fails the step before anything is asked', () => {
    failRead(SETTINGS_KEY, INTERNAL_ERROR);
    const result = run('claude-update-request-merge.js', [], {
      PR_URL: CLAUDE_UPDATE_RUN.PR_URL,
      GITHUB_REPOSITORY: 'example-owner/example-project',
      GITHUB_TOKEN: 'golden-github-read',
    });
    expect(result.status).toBe(1);
    expect(logOf(result)).toContain(SETTINGS_URI);
    expect(world.events().filter((event) => event.kind !== 's3')).toEqual([]);
  });
});
