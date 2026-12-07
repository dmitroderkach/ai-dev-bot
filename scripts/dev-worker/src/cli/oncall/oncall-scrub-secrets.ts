/**
 * On-call (docs/ONCALL.md, "Agent isolation"): remove the runner's secret values from files the agent produced before
 * they leave the runner (the report goes to Telegram and the public `oncall` artifact, the transcript to the private
 * state bucket). The agent cannot reach the Telegram secrets and is denied /proc, but its own process holds the Claude
 * token: a value that slipped into its output anyway is replaced here (utils/workflows/ScrubSecrets).
 * Usage: node scripts/dev-worker/dist/cli/oncall-scrub-secrets.js <file>…  (missing files are skipped)
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { createCoreContainer } from '../../di/container-config';
import { runCli } from '../runCli';
import { scrub, secretValues } from '../../utils/workflows/ScrubSecrets';

const container = createCoreContainer(process.env);
await runCli('oncall-scrub-secrets', container, async () => {
  const values = secretValues(process.env);
  for (const file of process.argv.slice(2)) {
    if (!existsSync(file)) continue;
    const [text, count] = scrub(readFileSync(file, 'utf8'), values);
    if (count) {
      writeFileSync(file, text);
      console.log(`scrub-secrets: ${count} secret value(s) removed from ${file}`);
    }
  }
});
