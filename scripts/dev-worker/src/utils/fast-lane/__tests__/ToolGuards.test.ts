import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { stubProjectEnv } from '../../../test-utils';
import {
  logTime,
  logWindow,
  plainJobLog,
  safeLogGroup,
  safeName,
  safePath,
  stepSection,
  trustedGithubUser,
  trustedRef,
  windowTime,
} from '../ToolGuards';

const NOW = Date.parse('2026-11-16T20:30:00Z');
const MINUTE_MS = 60_000;
const HOUR_MS = 3_600_000;

describe('ToolGuards', () => {
  beforeEach(() => stubProjectEnv());

  afterEach(() => vi.unstubAllEnvs());

  it('safeLogGroup: only the project log groups, no wildcards or other projects', () => {
    for (const good of [
      '/aws/lambda/example-project-prod-fast-lane',
      '/ecs/example-project-prod-dev-worker',
      '/aws/codebuild/example-project-prod-tf-plan',
    ])
      expect(safeLogGroup(good)).toBe(good);
    for (const bad of [
      '/aws/lambda/other-project',
      '/aws/lambda/example-project-',
      '/aws/lambda/example-project-*',
      '/aws/lambda/example-project-../x',
      'example-project-prod',
      '',
      null,
    ])
      expect(safeLogGroup(bad)).toBeNull();
  });

  it('logWindow: default 30 min, 24 h at most (the rest named), never in the future, malformed times refused', () => {
    expect(logWindow({}, NOW)).toEqual({ start: NOW - 30 * MINUTE_MS, end: NOW });
    expect(logWindow({ minutes: 5 }, NOW)).toEqual({ start: NOW - 5 * MINUTE_MS, end: NOW });
    expect(logWindow({ minutes: 100000 }, NOW)).toEqual({
      start: NOW - 24 * HOUR_MS,
      end: NOW,
      cut: NOW - 100000 * MINUTE_MS,
    });
    expect(logWindow({ start: '2026-11-10T00:00:00Z' }, NOW)).toEqual({
      start: NOW - 24 * HOUR_MS,
      end: NOW,
      cut: Date.parse('2026-11-10T00:00:00Z'),
    });
    expect(logWindow({ end: '2027-01-01T00:00:00Z', minutes: 10 }, NOW)).toEqual({
      start: NOW - 10 * MINUTE_MS,
      end: NOW,
    });
    expect(logWindow({ start: 'yesterday' }, NOW)).toMatchObject({
      error: expect.stringMatching(/invalid start/),
    });
    expect(
      logWindow({ start: '2026-11-16T20:00:00Z', end: '2026-11-16T19:00:00Z' }, NOW)
    ).toMatchObject({
      error: expect.stringMatching(/empty/),
    });
  });

  it('logTime: the owner time zone', () => {
    expect(logTime(Date.parse('2026-11-16T19:52:30Z'), 'Europe/Warsaw')).toBe('20:52:30');
    expect(logTime(Date.parse('2026-07-01T19:52:30Z'), 'Europe/Warsaw')).toBe('21:52:30');
  });

  it('windowTime: with the date once the window crosses midnight in the owner time zone', () => {
    const at = (iso: string) => Date.parse(iso);
    const within = windowTime(
      { start: at('2026-12-21T10:00:00Z'), end: at('2026-12-21T22:59:59Z') },
      'Europe/Warsaw'
    );
    expect(within(at('2026-12-21T19:52:30Z'))).toBe('20:52:30');
    const day = windowTime(
      { start: at('2026-12-20T23:51:00Z'), end: at('2026-12-21T23:51:00Z') },
      'Europe/Warsaw'
    );
    expect(day(at('2026-12-20T23:51:00Z'))).toBe('2026-12-21 00:51:00');
    expect(day(at('2026-12-21T23:51:00Z'))).toBe('2026-12-22 00:51:00');
  });

  it('plainJobLog: no terminal colours or per-line timestamps', () => {
    expect(plainJobLog('\x1b[1mx\x1b[0m')).toBe('x');
    expect(plainJobLog('2026-11-16T20:00:00.1234567Z Error: boom')).toBe('Error: boom');
  });

  it('stepSection: the failed step lines by its times; null without times', () => {
    const raw = [
      '2026-11-16T19:00:00.1000000Z ##[group]Run npm ci',
      '2026-11-16T19:00:30.0000000Z added 500 packages',
      '2026-11-16T19:01:00.5000000Z ##[group]Run npm test',
      '2026-11-16T19:01:20.0000000Z Error: expected 1 got 2',
      '2026-11-16T19:02:00.0000000Z ##[group]Post job cleanup',
    ].join('\n');
    const section = stepSection(raw, {
      name: 'Unit tests',
      started_at: '2026-11-16T19:01:00Z',
      completed_at: '2026-11-16T19:01:21Z',
    });
    expect(section).toMatch(/Run npm test/);
    expect(section).toMatch(/expected 1 got 2/);
    expect(section).not.toMatch(/npm ci|cleanup/);
    expect(stepSection(raw, { name: 'x' })).toBeNull();
  });

  it('trusts the owner and the project bots by exact name only; main is the only trusted ref', () => {
    for (const login of [
      'example-owner',
      'example-project-automation[bot]',
      'example-project-dev-worker[bot]',
      'example-project-gate[bot]',
    ])
      expect(trustedGithubUser({ login })).toBe(true);
    for (const login of [
      'example-project-helper[bot]',
      'someone',
      'example-project-fan',
      'evil[bot]',
    ])
      expect(trustedGithubUser({ login })).toBe(false);
    expect(trustedGithubUser(null)).toBe(false);
    expect(trustedRef(undefined)).toBe(true);
    expect(trustedRef('main')).toBe(true);
    expect(trustedRef('refs/pull/9/head')).toBe(false);
  });

  it('refuses names and paths outside the bucket prefix or the repository', () => {
    expect(safeName('a/b')).toBeNull();
    expect(safeName('a.md')).toBe('a.md');
    expect(safePath('a/../b')).toBeNull();
    expect(safePath('/etc/passwd')).toBeNull();
    expect(safePath('src/a.ts')).toBe('src/a.ts');
  });
});
