import { describe, expect, it } from 'vitest';
import { createTranslator } from '../../../test-utils/translator';
import {
  agentPrompt,
  oncallFailureMessage,
  oncallMessage,
  oncallReasons,
  oncallTitle,
  parseDecision,
  reportMode,
  transcriptReport,
} from '../OncallReport';

const RUN_URL = 'https://github.com/example-owner/example-project/actions/runs/1';
const TITLE = 'Example — daily checks';
const PARTS = { title: TITLE, reasons: '1 failed', runUrl: RUN_URL, extra: '', fallback: '' };
const FOLLOW_UP = `To continue with the dev worker: Investigate the on-call run ${RUN_URL}`;

describe("the project's decision (oncall/decision)", () => {
  it('report=yes with its reasons; blank lines and comments skipped', () => {
    expect(
      parseDecision('# the checks\nreport=yes\n\nreason=2 failed\nreason= a new flag \n')
    ).toEqual({ report: true, reasons: ['2 failed', 'a new flag'] });
    expect(parseDecision('report=no\n')).toEqual({ report: false, reasons: [] });
  });

  it('anything it cannot read throws: no report= line, another value, a line of another kind, twice', () => {
    expect(() => parseDecision('reason=x\n')).toThrow('no report= line');
    expect(() => parseDecision('report=maybe\n')).toThrow('not yes or no');
    expect(() => parseDecision('report=yes\nall good\n')).toThrow('not report= or reason=');
    expect(() => parseDecision('report=yes\nreport=no\n')).toThrow('twice');
  });

  it('the report mode: decision by default, always, nothing else', () => {
    expect(reportMode(undefined)).toBe('decision');
    expect(reportMode(' always ')).toBe('always');
    expect(() => reportMode('never')).toThrow('decision, always');
  });
});

describe('why the run reports', () => {
  const i18n = createTranslator();

  it("the project's reasons as it wrote them, or the frame's own when it gave none", () => {
    expect(oncallReasons(i18n, { report: true, reasons: ['2 failed'] }, 'decision')).toEqual([
      '2 failed',
    ]);
    expect(oncallReasons(i18n, { report: true, reasons: [] }, 'decision')).toEqual([
      "the project's checks report something",
    ]);
  });

  it('report=no: no report, unless the run asks for one', () => {
    expect(oncallReasons(i18n, { report: false, reasons: ['ignored'] }, 'decision')).toEqual([]);
    expect(oncallReasons(i18n, { report: false, reasons: [] }, 'always')).toEqual([
      'a report was asked for this run',
    ]);
  });

  it('no decision (the checks broke before writing it) reports, in the chat language', () => {
    expect(oncallReasons(createTranslator('uk'), null, 'decision')).toEqual([
      'перевірки проєкту не залишили рішення',
    ]);
  });

  it("the title: the project's, or the frame's own in the chat language", () => {
    expect(oncallTitle(i18n, ` ${TITLE} `)).toBe(TITLE);
    expect(oncallTitle(createTranslator('pl'), '')).toBe('Dyżur');
  });
});

describe('the report message', () => {
  const i18n = createTranslator();

  it("the title and why, the link, the project's sections, the report, the line for the dev worker", () => {
    expect(
      oncallMessage(i18n, { ...PARTS, extra: '\nFlags: none\n', report: '🟢 All good.\n' })
    ).toBe(`${TITLE}: 1 failed\n${RUN_URL}\n\nFlags: none\n\n🟢 All good.\n\n${FOLLOW_UP}`);
  });

  it("no report: the project's raw results, or that the investigation failed", () => {
    expect(oncallMessage(i18n, { ...PARTS, report: ' \n', fallback: 'npm test (exit 1)' })).toBe(
      `${TITLE}: 1 failed\n${RUN_URL}\n\nThe investigation failed; the project's raw results:\nnpm test (exit 1)\n\n${FOLLOW_UP}`
    );
    expect(oncallMessage(i18n, { ...PARTS, report: '' })).toBe(
      `${TITLE}: 1 failed\n${RUN_URL}\n\nThe investigation failed: see the run.\n\n${FOLLOW_UP}`
    );
  });

  it('the failure notice: what broke, the link, the line for the dev worker', () => {
    expect(oncallFailureMessage(createTranslator('uk'), { title: 'Онкол', runUrl: RUN_URL })).toBe(
      `🔴 Онкол: прогін зламався\nДжоба впала до того, як звіт пішов: див. прогін.\n${RUN_URL}\n\n` +
        `Щоб продовжити з дев-воркером: Розбери онкол-прогін ${RUN_URL}`
    );
  });
});

describe("the agent's prompt and its report", () => {
  it("the template's rules, then the project's instructions; {{LANGUAGE}} in both is the chat language", () => {
    expect(
      agentPrompt(
        'Rules in {{LANGUAGE}}.\n\n## The project\n\n',
        'Check {{LANGUAGE}} text.\n',
        'Polish'
      )
    ).toBe('Rules in Polish.\n\n## The project\n\nCheck Polish text.\n');
  });

  it('the report is the text of the last result event; a cut-off line or no result is none', () => {
    const lines = [
      JSON.stringify({ type: 'system', subtype: 'init', tools: ['Read'] }),
      JSON.stringify({ type: 'result', result: 'first' }),
      JSON.stringify({ type: 'result', result: '🟢 final' }),
      '{"type":"assistant","mess',
    ];
    expect(transcriptReport(lines.join('\n'))).toBe('🟢 final');
    expect(transcriptReport(`${lines[0]}\n${lines[3]}\n`)).toBeNull();
    expect(transcriptReport(JSON.stringify({ type: 'result', is_error: true }))).toBeNull();
  });
});
