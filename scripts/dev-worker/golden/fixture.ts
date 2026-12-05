import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { GoldenRecord } from './types.js';

const FIXTURES = join(dirname(fileURLToPath(import.meta.url)), 'fixtures');

/**
 * The fixture of a scenario (golden/fixtures/<lane>/<name>.json). With GOLDEN_UPDATE=1 the given record is written
 * as the new fixture first (recording today's behaviour); otherwise the stored one is returned for the comparison.
 */
export function fixture(lane: string, name: string, record: GoldenRecord): GoldenRecord {
  const file = join(FIXTURES, lane, `${name}.json`);
  if (process.env.GOLDEN_UPDATE === '1' || !existsSync(file)) {
    if (process.env.CI && !existsSync(file)) throw new Error(`golden: missing fixture ${file}`);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, `${JSON.stringify(record, null, 2)}\n`);
  }
  return JSON.parse(readFileSync(file, 'utf8')) as GoldenRecord;
}
