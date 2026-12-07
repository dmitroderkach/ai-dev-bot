/**
 * The Claude token proxy for the on-call agent (scripts/oncall/run-agent.sh): started by the runner's user with the
 * real token, it writes ANTHROPIC_BASE_URL and the placeholder to an env file (mode 600) and keeps forwarding until it
 * is killed; the agent only ever gets the placeholder.
 * Usage: node scripts/dev-worker/dist/cli/anthropic-proxy.js <env file>. Env: CLAUDE_CODE_OAUTH_TOKEN.
 */
import { writeFileSync } from 'node:fs';
import { AnthropicTokenProxy } from '../../services/AnthropicTokenProxy';

const SECRET_FILE_MODE = 0o600;

const envFile = process.argv[2];
if (!envFile) throw new Error('usage: anthropic-proxy.js <env file>');
const proxy = new AnthropicTokenProxy();
proxy.onError = (line) => console.error(line);
await proxy.start(process.env.CLAUDE_CODE_OAUTH_TOKEN ?? '');
writeFileSync(
  envFile,
  `ANTHROPIC_BASE_URL=${proxy.url}\nCLAUDE_CODE_OAUTH_TOKEN=${proxy.placeholder}\n`,
  { mode: SECRET_FILE_MODE }
);
console.error(`anthropic-proxy: listening on ${proxy.url}`);
