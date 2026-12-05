// .mjs, not TypeScript: imported at load time by the fakes in the lane process under test (plain node, no TS loader).
/**
 * Integration tests (tests/README.md): every fake appends what the process under test did to
 * $INTEGRATION_ROOT/events.jsonl, one JSON object per line ({ at, kind, ... }). Synchronous appends keep the order within a
 * process; the harness reads the file after (or during) the run.
 */
import { appendFileSync } from 'node:fs';
import { join } from 'node:path';

export function record(kind, fields) {
  const root = process.env.INTEGRATION_ROOT;
  if (!root) return;
  appendFileSync(
    join(root, 'events.jsonl'),
    `${JSON.stringify({ at: Date.now(), pid: process.pid, kind, ...fields })}\n`
  );
}
