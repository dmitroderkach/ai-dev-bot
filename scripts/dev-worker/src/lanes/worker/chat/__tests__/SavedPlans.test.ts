import { mkdtempSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mock, type MockProxy } from 'vitest-mock-extended';
import { WORKER, WORKER_KEYS } from '../../../../constants/worker';
import { Translator } from '../../../../i18n/Translator';
import { Chat } from '../../../../services/chat/Chat';
import { OwnerTimeZone } from '../../../../services/chat/OwnerTimeZone';
import { createTestContainer } from '../../../../test-utils';
import { SavedPlans } from '../SavedPlans';
import { WorkerPaths } from '../../session/WorkerPaths';

const ZONE = 'UTC';
const OLD_PLAN = '2026-11-09T14-05-cache-layer.md';
const OLD_PLAN_V2 = '2026-11-09T14-05-cache-layer-v2.md';
const NEW_PLAN = '2026-11-10T08-30-release-flow.md';
const UNDATED_PLAN = 'scratch.md';
const NOT_A_PLAN = 'notes.txt';
const LINK_PLAN = '2026-11-11T09-00-linked.md';
const CACHE_TITLE = 'Cache <layer>';
const RELEASE_TITLE = 'Release flow';
const APPROVED = 'approved';
const NOT_DECIDED = 'not decided';
const VERSION = '2';

const planText = (title: string, decision?: string): string =>
  `# ${title}\n\nSteps.\n${decision ? `\n_Decision (2026-11-09 14:10): ${decision}_\n` : ''}`;

describe('SavedPlans', () => {
  let dir: string;
  let chat: MockProxy<Chat>;
  let i18n: Translator;
  let plans: SavedPlans;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'plans-'));
    const container = createTestContainer();
    chat = mock<Chat>();
    const zone = new OwnerTimeZone(container.get(Translator));
    zone.set(ZONE);
    container.bind(WorkerPaths).toInstance(mock<WorkerPaths>({ plansDir: dir }));
    container.bind(Chat).toInstance(chat);
    container.bind(OwnerTimeZone).toInstance(zone);
    container.bind(SavedPlans).toSelf();
    i18n = container.get(Translator);
    plans = container.get(SavedPlans);
  });

  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  const write = (name: string, text: string): void => writeFileSync(join(dir, name), text);
  const when = (iso: string): string =>
    new Date(iso).toLocaleString(i18n.locale, {
      timeZone: ZONE,
      dateStyle: 'short',
      timeStyle: 'short',
    });

  describe('list', () => {
    it('no plans directory: no plans', () => {
      rmSync(dir, { recursive: true });

      expect(plans.list()).toEqual([]);
    });

    it('the Markdown files, newest first, a version after its first plan, with title, decision and time', () => {
      write(OLD_PLAN, planText(CACHE_TITLE, APPROVED));
      write(OLD_PLAN_V2, planText(CACHE_TITLE));
      write(NEW_PLAN, planText(RELEASE_TITLE, APPROVED));
      write(NOT_A_PLAN, planText(RELEASE_TITLE));

      expect(plans.list()).toEqual([
        {
          name: NEW_PLAN,
          title: RELEASE_TITLE,
          decision: APPROVED,
          version: undefined,
          when: when('2026-11-10T08:30:00Z'),
        },
        {
          name: OLD_PLAN_V2,
          title: CACHE_TITLE,
          decision: NOT_DECIDED,
          version: VERSION,
          when: when('2026-11-09T14:05:00Z'),
        },
        {
          name: OLD_PLAN,
          title: CACHE_TITLE,
          decision: APPROVED,
          version: undefined,
          when: when('2026-11-09T14:05:00Z'),
        },
      ]);
    });

    it('a name with no date: no time', () => {
      write(UNDATED_PLAN, planText(RELEASE_TITLE));

      expect(plans.list()).toEqual([
        expect.objectContaining({ name: UNDATED_PLAN, title: RELEASE_TITLE, when: '' }),
      ]);
    });

    it('a symlink is not read with the worker rights: the default title, not decided', () => {
      const target = join(dir, NOT_A_PLAN);
      write(NOT_A_PLAN, planText(RELEASE_TITLE, APPROVED));
      symlinkSync(target, join(dir, LINK_PLAN));

      expect(plans.list()).toEqual([
        expect.objectContaining({
          name: LINK_PLAN,
          title: i18n.t('chat.planTitle'),
          decision: NOT_DECIDED,
        }),
      ]);
    });
  });

  describe('report (/plans)', () => {
    it('no plans: one line', async () => {
      await plans.report();

      expect(chat.say).toHaveBeenCalledWith(i18n.t('worker.noPlans'));
      expect(chat.sayHtml).not.toHaveBeenCalled();
    });

    it('a line per plan (escaped, with its version) and a button per plan', async () => {
      write(OLD_PLAN_V2, planText(CACHE_TITLE));
      write(NEW_PLAN, planText(RELEASE_TITLE, APPROVED));

      await plans.report();

      const [html, keyboard] = chat.sayHtml.mock.calls[0];
      expect(html).toContain(WORKER_KEYS.PLANS_PREFIX);
      expect(html).toContain(`<b>1.</b> ${RELEASE_TITLE}\n`);
      expect(html).toContain(`<b>2.</b> Cache &lt;layer&gt; · v${VERSION}\n`);
      expect(html).toContain(` · ${NOT_DECIDED}</i>`);
      expect(keyboard).toEqual({
        inline_keyboard: [
          [
            { text: '1', callback_data: 'plans:0' },
            { text: '2', callback_data: 'plans:1' },
          ],
        ],
      });
    });

    it(`at most ${WORKER.PLANS_LIST_MAX} plans, the newest`, async () => {
      for (let day = 1; day <= WORKER.PLANS_LIST_MAX + 1; day++)
        write(`2026-11-${String(day).padStart(2, '0')}T10-00-plan.md`, planText(RELEASE_TITLE));

      await plans.report();

      const [html, keyboard] = chat.sayHtml.mock.calls[0];
      expect(keyboard?.inline_keyboard[0]).toHaveLength(WORKER.PLANS_LIST_MAX);
      expect(html).not.toContain(when('2026-11-01T10:00:00Z'));
    });
  });

  describe('send (a button of /plans)', () => {
    it('sends the file of the listed plan', async () => {
      write(OLD_PLAN, planText(CACHE_TITLE));
      write(NEW_PLAN, planText(RELEASE_TITLE));
      await plans.report();

      await plans.send(1);

      expect(chat.sendFile).toHaveBeenCalledWith(join(dir, OLD_PLAN));
    });

    it('a button outside the last list: the plan is gone', async () => {
      await plans.send(0);

      expect(chat.say).toHaveBeenCalledWith(i18n.t('worker.planGone'));
      expect(chat.sendFile).not.toHaveBeenCalled();
    });

    it('a plan deleted since the list: the plan is gone', async () => {
      write(NEW_PLAN, planText(RELEASE_TITLE));
      await plans.report();
      unlinkSync(join(dir, NEW_PLAN));

      await plans.send(0);

      expect(chat.say).toHaveBeenCalledWith(i18n.t('worker.planGone'));
      expect(chat.sendFile).not.toHaveBeenCalled();
    });
  });

  describe('promptNote', () => {
    it('no plans: nothing for the system prompt', () => {
      expect(plans.promptNote()).toBe('');
    });

    it('a section with each plan file, its title and the decision', () => {
      write(NEW_PLAN, planText(RELEASE_TITLE, APPROVED));
      write(OLD_PLAN, planText(CACHE_TITLE));

      const note = plans.promptNote();

      expect(note).toContain('## Saved plans');
      expect(note).toContain(WORKER_KEYS.PLANS_PREFIX);
      expect(note.split('\n').filter((line) => line.startsWith('- '))).toEqual([
        `- ${dir}/${NEW_PLAN}: ${RELEASE_TITLE} (${APPROVED})`,
        `- ${dir}/${OLD_PLAN}: ${CACHE_TITLE} (${NOT_DECIDED})`,
      ]);
    });
  });
});
