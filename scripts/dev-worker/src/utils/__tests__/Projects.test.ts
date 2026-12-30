import { describe, expect, it } from 'vitest';
import { PROJECTS } from '../../constants/projects';
import type { ProjectRecord } from '../../types/projects';
import {
  ignoreMatcher,
  looksSecret,
  withinLimit,
  type ProjectFile,
} from '../projects/ProjectFiles';
import {
  describeProject,
  draftIsOver,
  isGone,
  numberedName,
  parseProject,
  projectName,
  restorableUntil,
  validProjectName,
} from '../projects/ProjectRecords';
import { sizeText } from '../projects/ProjectTexts';

const NOW = Date.parse('2026-12-30T10:00:00Z');
const UNITS = ['KB', 'MB', 'GB'];
const KB = 1024;
const file = (path: string, size: number): ProjectFile => ({
  path,
  size,
  mtimeMs: NOW,
  executable: false,
});
const record = (patch: Partial<ProjectRecord>): ProjectRecord =>
  ({ name: 'video', state: 'draft', ...patch }) as ProjectRecord;

describe('project names', () => {
  it.each([
    ['My Video (2)', 'my-video-2'],
    ['zoom_video', 'zoom-video'],
    ['Żółw', 'zo-w'],
    ['відео', 'project'],
    ['a'.repeat(PROJECTS.NAME_MAX * 2), 'a'.repeat(PROJECTS.NAME_MAX)],
  ])('%s → %s', (folder, name) => {
    expect(projectName(folder)).toBe(name);
    expect(validProjectName(name)).toBe(true);
  });

  it('a taken name gets a number and stays within the limit', () => {
    expect(numberedName('video', 1)).toBe('video');
    expect(numberedName('video', 2)).toBe('video-2');
    expect(validProjectName(numberedName('a'.repeat(PROJECTS.NAME_MAX), 12))).toBe(true);
  });

  it.each(['', '../x', 'a/b', '-a', 'A', undefined])('%s is no name', (name) =>
    expect(validProjectName(name)).toBe(false)
  );
});

describe('project records', () => {
  it('unreadable or foreign records are none', () => {
    for (const text of [null, '', '{', 'null', '{"name":"../x","state":"kept"}', '{"name":"a"}'])
      expect(parseProject(text)).toBeNull();
    expect(parseProject('{"name":"a","state":"kept"}')).toMatchObject({
      title: 'a',
      files: 0,
      executable: [],
      documented: false,
    });
  });

  it('a draft is over at its date; a kept project never', () => {
    const expiresAt = new Date(NOW).toISOString();
    expect(draftIsOver(record({ expiresAt }), NOW - 1)).toBe(false);
    expect(draftIsOver(record({ expiresAt }), NOW)).toBe(true);
    expect(draftIsOver(record({ expiresAt, state: 'kept' }), NOW)).toBe(false);
  });

  it('a deleted project is gone after 30 days, or at once without a readable date', () => {
    const deleted = record({ state: 'deleted', deletedAt: new Date(NOW).toISOString() });
    expect(Date.parse(restorableUntil(deleted))).toBe(NOW + PROJECTS.RESTORE_MS);
    expect(isGone(deleted, NOW + PROJECTS.RESTORE_MS - 1)).toBe(false);
    expect(isGone(deleted, NOW + PROJECTS.RESTORE_MS)).toBe(true);
    expect(isGone(record({ state: 'deleted' }), NOW)).toBe(true);
    expect(isGone(record({ state: 'kept' }), NOW)).toBe(false);
  });

  it('PROJECT.md: the first heading and the first paragraph', () => {
    expect(describeProject('# Zoom\n\n## Goal\nFrom space\nto the street.\n\nMore', 'x')).toEqual({
      title: 'Zoom',
      description: 'From space to the street.',
      documented: true,
    });
    expect(describeProject(null, 'x')).toEqual({ title: 'x', description: '', documented: false });
    const long = describeProject(`# ${'t'.repeat(KB)}\n\n${'d'.repeat(KB)}`, 'x');
    expect(long.title).toHaveLength(PROJECTS.TITLE_MAX);
    expect(long.description).toHaveLength(PROJECTS.DESCRIPTION_MAX);
  });
});

describe('what a project does not save', () => {
  it('.projectignore: names at any depth, paths from the root, globs, comments', () => {
    const ignored = ignoreMatcher(
      '# made again\nsegments/\n*.wav\n/out/final.mp4\n**/cache/*.bin\n'
    );
    for (const path of [
      'node_modules',
      'app/node_modules',
      '.venv',
      'segments',
      'a/segments',
      'a/b.wav',
      'out/final.mp4',
      'cache/x.bin',
      'a/cache/x.bin',
    ])
      expect(ignored(path), path).toBe(true);
    for (const path of ['a/out/final.mp4', 'segments2', 'a.wav.txt', 'cache/x.txt', 'src/main.py'])
      expect(ignored(path), path).toBe(false);
  });

  it.each([
    '.env',
    '.env.local',
    'prod.env',
    '.aws',
    'id_ed25519',
    'server.pem',
    'credentials.json',
    'secrets.yaml',
    'token.json',
    'client_secret_1.apps.json',
    'my-service-account.json',
    'storageState.json',
    'auth_state.json',
    'cookies.txt',
  ])('%s looks like a secret', (name) => expect(looksSecret(name)).toBe(true));

  it.each([
    '.env.example',
    'template.env',
    'design-tokens.json',
    'tokenizer.json',
    'id_rsa.pub',
    'keyboard.ts',
    'environment.md',
    'package.json',
  ])('%s does not', (name) => expect(looksSecret(name)).toBe(false));

  it('over the limit the largest files stay out, named by their top folder', () => {
    const files = [
      file('main.py', 1),
      file('out/a.mp4', 50),
      file('out/b.mp4', 40),
      file('s.wav', 30),
    ];
    expect(withinLimit(files, 121)).toEqual({ files });
    expect(withinLimit(files, 40)).toEqual({
      files: [file('main.py', 1), file('s.wav', 30)],
      heldBack: { limit: 40, files: 2, bytes: 90, largest: [{ name: 'out', bytes: 90 }] },
    });
  });
});

it.each([
  [0, '0 KB'],
  [1, '1 KB'],
  [KB * KB * 1.4, '1.4 MB'],
  [KB * KB * 500, '500 MB'],
  [KB ** 4 * 3, '3,072 GB'],
])('%d bytes: %s', (bytes, text) => expect(sizeText(bytes, UNITS)).toBe(text));
