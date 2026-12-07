/**
 * On-call (docs/ONCALL.md, .github/workflows/oncall.yml): the run's texts for the owner's chat, in the chat language.
 * Usage:
 *   node scripts/dev-worker/dist/cli/oncall-report.js decide
 *     reads oncall/results-summary.json, writes oncall/reasons.txt (why it reports) and oncall/language.txt (the chat
 *     language for the investigation agent), appends report=true|false to GITHUB_OUTPUT.
 *   node scripts/dev-worker/dist/cli/oncall-report.js message
 *     writes oncall/message.txt from oncall/reasons.txt, RUN_URL and oncall/report.txt (the agent's answer).
 * The chat language is the owner's /language, read from state/settings.json in the state bucket with the ci role
 * (services/ChatLanguageLoader; a missing file or key: the default; a failed read fails the step).
 * Env: STATE_BUCKET, AWS_REGION, CHECKS_OUTCOME, FORCE_REPORT (decide), GITHUB_OUTPUT, RUN_URL (message).
 */
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { AwsClients } from '../../clients/aws/AwsClients';
import { StateStore } from '../../clients/aws/StateStore';
import { createCoreContainer } from '../../di/container-config';
import { Translator } from '../../i18n/Translator';
import { ChatLanguageLoader } from '../../services/ChatLanguageLoader';
import {
  oncallLanguageName,
  oncallMessage,
  oncallReasons,
  type OncallResults,
} from '../../utils/workflows/OncallReport';
import { runCli } from '../runCli';

const RESULTS = 'oncall/results-summary.json';
const REASONS = 'oncall/reasons.txt';
const LANGUAGE = 'oncall/language.txt';
const REPORT = 'oncall/report.txt';
const MESSAGE = 'oncall/message.txt';

const readText = (path: string): string => (existsSync(path) ? readFileSync(path, 'utf8') : '');

const container = createCoreContainer(process.env);
container.bind(AwsClients).toSelf();
container.bind(StateStore).toSelf();
container.bind(ChatLanguageLoader).toSelf();
await runCli('oncall-report', container, async () => {
  await container.get<ChatLanguageLoader>(ChatLanguageLoader).load();
  const i18n = container.get<Translator>(Translator);
  const step = process.argv[2];
  if (step === 'decide') {
    const results = (
      existsSync(RESULTS) ? JSON.parse(readText(RESULTS)) : { found: false }
    ) as OncallResults;
    const reasons = oncallReasons(i18n, results, {
      checksOutcome: process.env.CHECKS_OUTCOME,
      forceReport: process.env.FORCE_REPORT === 'true',
    });
    console.log(reasons.length ? `report: ${reasons.join(', ')}` : 'all good, no report');
    writeFileSync(REASONS, reasons.join(', '));
    writeFileSync(LANGUAGE, oncallLanguageName(i18n));
    if (process.env.GITHUB_OUTPUT)
      appendFileSync(process.env.GITHUB_OUTPUT, `report=${reasons.length ? 'true' : 'false'}\n`);
  } else if (step === 'message') {
    writeFileSync(
      MESSAGE,
      oncallMessage(i18n, {
        reasons: readText(REASONS),
        runUrl: process.env.RUN_URL ?? '',
        report: readText(REPORT),
      })
    );
  } else {
    throw new Error('usage: oncall-report decide | message');
  }
});
