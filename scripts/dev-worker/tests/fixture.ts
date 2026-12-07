import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CLOCK, DEFAULT_CLOCK } from './clock';
import type { IntegrationRecord } from './types';

const FIXTURES = join(dirname(fileURLToPath(import.meta.url)), 'fixtures');

/**
 * The fixture of a scenario (tests/fixtures/<lane>/<name>.json; at another clock than the default one,
 * tests/fixtures/<lane>/<clock>/<name>.json). With INTEGRATION_UPDATE=1 the given record is written
 * as the new fixture first (recording today's behaviour); otherwise the stored one is returned for the comparison.
 */
export function fixture(lane: string, name: string, record: IntegrationRecord): IntegrationRecord {
  const file = join(FIXTURES, lane, ...(CLOCK === DEFAULT_CLOCK ? [] : [CLOCK]), `${name}.json`);
  if (process.env.INTEGRATION_UPDATE === '1' || !existsSync(file)) {
    if (process.env.CI && !existsSync(file))
      throw new Error(`integration: missing fixture ${file}`);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, `${JSON.stringify(record, null, 2)}\n`);
  }
  return JSON.parse(readFileSync(file, 'utf8')) as IntegrationRecord;
}
