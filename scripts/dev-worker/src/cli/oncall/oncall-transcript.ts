/**
 * The agent run (docs/ONCALL.md, .github/workflows/agent-run.yml): the agent's report out of its stream-json transcript
 * (the text of its last `result` event), written to the report file; no result (the agent did not get that far): no
 * file, and the message says the investigation failed (or shows the project's raw results).
 * Usage: node <template>/scripts/dev-worker/dist/cli/oncall-transcript.js <transcript.jsonl> <report.txt>
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { createCoreContainer } from '../../di/container-config';
import { transcriptReport } from '../../utils/workflows/OncallReport';
import { runCli } from '../runCli';

const container = createCoreContainer(process.env);
await runCli('oncall-transcript', container, async () => {
  const [transcript, out] = process.argv.slice(2);
  if (!transcript || !out)
    throw new Error('usage: oncall-transcript <transcript.jsonl> <report.txt>');
  const report = existsSync(transcript) ? transcriptReport(readFileSync(transcript, 'utf8')) : null;
  if (report === null) {
    console.log(`oncall-transcript: no result in ${transcript}`);
    return;
  }
  writeFileSync(out, report);
  console.log(`oncall-transcript: ${report.length} characters -> ${out}`);
});
