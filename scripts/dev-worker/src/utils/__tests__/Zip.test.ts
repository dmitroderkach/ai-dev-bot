import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { zip } from '../Zip';

/** Python's own reader: `testzip` checks every CRC, then the names, texts and modes. */
const READ = `
import json, sys, zipfile
z = zipfile.ZipFile(sys.argv[1])
assert z.testzip() is None
print(json.dumps([[i.filename, z.read(i).decode(), oct(i.external_attr >> 16)] for i in z.infolist()]))
`;
const LARGE_TEXT = 'scene '.repeat(10_000);

describe('zip', () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'zip-'));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  const read = (archive: Buffer): unknown => {
    const path = join(dir, 'a.zip');
    writeFileSync(path, archive);
    return JSON.parse(execFileSync('python3', ['-I', '-c', READ, path], { encoding: 'utf8' }));
  };

  it('is read by another implementation: names in UTF-8, folders, an empty file, the execute bit', () => {
    const archive = zip([
      { name: 'PROJECT.md', content: Buffer.from('# Проєкт\n') },
      { name: 'src/сцена.js', content: Buffer.from(LARGE_TEXT) },
      { name: 'all.sh', content: Buffer.from('#!/bin/sh\n'), executable: true },
      { name: 'empty', content: Buffer.alloc(0) },
    ]);
    expect(read(archive)).toEqual([
      ['PROJECT.md', '# Проєкт\n', '0o100644'],
      ['src/сцена.js', LARGE_TEXT, '0o100644'],
      ['all.sh', '#!/bin/sh\n', '0o100755'],
      ['empty', '', '0o100644'],
    ]);
    expect(archive.length).toBeLessThan(LARGE_TEXT.length);
  });

  it('no files: an empty archive', () => {
    expect(read(zip([]))).toEqual([]);
  });
});
