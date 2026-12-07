/**
 * The agent run's texts (docs/ONCALL.md, "Agent runs in a project"; scripts/oncall/agent-run.sh, run by
 * the actions agent-run and chat-language), in the owner's chat language. Run from the root of the project's checkout.
 * Usage:
 *   node <template>/scripts/dev-worker/dist/cli/oncall-report.js language
 *     reads the owner's /language (state/settings.json in the state bucket, with the ci role: services/ChatLanguageLoader;
 *     a missing file or key: the default; a failed read fails the step), appends language=<code> and name=<English
 *     name> to GITHUB_OUTPUT and, when oncall/ exists, writes the name to oncall/language.txt (for the agent).
 *   … decide
 *     reads oncall/decision (the project's: report=yes|no, reason=…), writes oncall/reasons.txt, appends
 *     report=true|false to GITHUB_OUTPUT. REPORT_MODE: decision (default) | always.
 *   … prompt <template prompt> <project instructions> <out>
 *     the agent's prompt: the template's rules with the project's instructions appended.
 *   … message
 *     writes oncall/message.txt from oncall/reasons.txt, message-extra.txt, report.txt and fallback.txt.
 *   … failure <out>
 *     the notice that the run broke before its report went out.
 * Env: CHAT_LANGUAGE (the code the language step gave; empty: the default) for every step but `language`;
 * STATE_BUCKET and AWS_REGION (language); TITLE, RUN_URL (message, failure); GITHUB_OUTPUT.
 */
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { AwsClients } from '../../clients/aws/AwsClients';
import { StateStore } from '../../clients/aws/StateStore';
import { createCoreContainer } from '../../di/container-config';
import { Translator } from '../../i18n/Translator';
import { ChatLanguageLoader } from '../../services/ChatLanguageLoader';
import {
  agentPrompt,
  oncallFailureMessage,
  oncallMessage,
  oncallReasons,
  oncallTitle,
  parseDecision,
  reportMode,
} from '../../utils/workflows/OncallReport';
import { runCli } from '../runCli';

const ONCALL_DIR = 'oncall';
const DECISION = 'oncall/decision';
const REASONS = 'oncall/reasons.txt';
const LANGUAGE = 'oncall/language.txt';
const EXTRA = 'oncall/message-extra.txt';
const REPORT = 'oncall/report.txt';
const FALLBACK = 'oncall/fallback.txt';
const MESSAGE = 'oncall/message.txt';
const USAGE =
  'usage: oncall-report language | decide | prompt <template> <instructions> <out> | message | failure <out>';

const readText = (path: string): string => (existsSync(path) ? readFileSync(path, 'utf8') : '');
const output = (line: string): void => {
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `${line}\n`);
};

const container = createCoreContainer(process.env);
container.bind(AwsClients).toSelf();
container.bind(StateStore).toSelf();
container.bind(ChatLanguageLoader).toSelf();
await runCli('oncall-report', container, async () => {
  const i18n = container.get<Translator>(Translator);
  const [step, ...args] = process.argv.slice(2);
  if (step === 'language') {
    await container.get<ChatLanguageLoader>(ChatLanguageLoader).load();
    output(`language=${i18n.current}`);
    output(`name=${i18n.profile.englishName}`);
    if (existsSync(ONCALL_DIR)) writeFileSync(LANGUAGE, i18n.profile.englishName);
    console.log(`chat language: ${i18n.current}`);
    return;
  }
  // The language step's code: no second read of the bucket (and the failure notice needs no AWS at all)
  i18n.setLanguage(process.env.CHAT_LANGUAGE);
  const title = oncallTitle(i18n, process.env.TITLE);
  const runUrl = process.env.RUN_URL ?? '';
  if (step === 'decide') {
    const mode = reportMode(process.env.REPORT_MODE);
    const decision = existsSync(DECISION) ? parseDecision(readText(DECISION)) : null;
    const reasons = oncallReasons(i18n, decision, mode);
    console.log(reasons.length ? `report: ${reasons.join(', ')}` : 'all good, no report');
    writeFileSync(REASONS, reasons.join(', '));
    output(`report=${reasons.length ? 'true' : 'false'}`);
  } else if (step === 'prompt' && args.length === 3) {
    const [template, instructions, out] = args;
    writeFileSync(
      out,
      agentPrompt(
        readFileSync(template, 'utf8'),
        readFileSync(instructions, 'utf8'),
        i18n.profile.englishName
      )
    );
  } else if (step === 'message') {
    writeFileSync(
      MESSAGE,
      oncallMessage(i18n, {
        title,
        reasons: readText(REASONS),
        runUrl,
        extra: readText(EXTRA),
        report: readText(REPORT),
        fallback: readText(FALLBACK),
      })
    );
  } else if (step === 'failure' && args.length === 1) {
    writeFileSync(args[0], oncallFailureMessage(i18n, { title, runUrl }));
  } else {
    throw new Error(USAGE);
  }
});
