import { inject, injectable } from '../../di/decorators';
import { PROJECTS } from '../../constants/projects';
import { Translator } from '../../i18n/Translator';
import type {
  HeldBack,
  ProjectNotice,
  ProjectRecord,
  ProjectSyncResult,
} from '../../types/projects';
import type { InlineKeyboard } from '../../types/telegram';
import { prefixCallbacks } from '../../utils/fast-lane/FastLaneCallbacks';
import { ownerReason } from '../../utils/OwnerErrorText';
import { isGone, projectName, restorableUntil } from '../../utils/projects/ProjectRecords';
import { sizeText } from '../../utils/projects/ProjectTexts';
import { escapeHtml } from '../../utils/telegram/TelegramFormat';
import { Chat } from '../chat/Chat';
import { OwnerTimeZone } from '../chat/OwnerTimeZone';

const DAY_MS = 24 * 60 * 60 * 1000;
const NUMBERS_PER_ROW = 5;
const RESTORE_DAYS = PROJECTS.RESTORE_MS / DAY_MS;

/** What a button of `/projects` does (`proj:<name>:<action>`; the list has no name). */
export const PROJECT_ACTIONS = {
  LIST: 'list',
  CARD: 'card',
  KEEP: 'keep',
  ARCHIVE: 'zip',
  CONTINUE: 'go',
  DELETE: 'del',
  DELETE_YES: 'delyes',
  RESTORE: 'back',
  LIFT_LIMIT: 'big',
  LEAVE_LIMIT: 'small',
} as const;

/** A text with its buttons. */
export interface ProjectView {
  html: string;
  keyboard?: InlineKeyboard;
}

type Button = InlineKeyboard['inline_keyboard'][number][number];

/**
 * The side projects as the owner sees them (docs/DEV_WORKER.md, "Side projects"): the list and a project's card of
 * `/projects`, and the worker's lines about its saves. Every button is the fast lane's (`f|proj:…`), so it works while
 * the worker sleeps or is in a turn.
 */
@injectable()
export class ProjectMessages {
  constructor(
    @inject(Chat) private readonly chat: Chat,
    @inject(OwnerTimeZone) private readonly zone: OwnerTimeZone,
    @inject(Translator) private readonly i18n: Translator
  ) {}

  /** `/projects`: the projects with a numbered button each, the deleted ones that can be restored after them. */
  public list(all: ProjectRecord[]): ProjectView {
    const now = Date.now();
    const present = all.filter((record) => !isGone(record, now));
    const active = present.filter((record) => record.state !== 'deleted');
    const deleted = present.filter((record) => record.state === 'deleted');
    const shown = [...active, ...deleted].slice(0, PROJECTS.LIST_MAX);
    const more = present.length - shown.length;
    if (!shown.length) return { html: this.i18n.t('projects.none') };
    const lines = shown.map((record, index) => {
      const heading = `<b>${index + 1}.</b> ${escapeHtml(record.title)}`;
      const details = [this.stateText(record), this.size(record.bytes)].join(' · ');
      const entry = `${heading}\n<i>${escapeHtml(details)}</i>`;
      return record === deleted[0] ? `\n${this.i18n.t('projects.deletedHeader')}\n${entry}` : entry;
    });
    const buttons = shown.map((record, index) =>
      this.button(String(index + 1), record.name, PROJECT_ACTIONS.CARD)
    );
    const rows: Button[][] = [];
    for (let i = 0; i < buttons.length; i += NUMBERS_PER_ROW)
      rows.push(buttons.slice(i, i + NUMBERS_PER_ROW));
    return {
      html: [
        `${this.i18n.t('projects.header')}\n`,
        ...lines,
        ...(more ? [`\n${this.i18n.t('projects.more', { count: more })}`] : []),
      ].join('\n'),
      keyboard: this.keyboard(rows),
    };
  }

  /** A project's card: what it is, its state, what is not saved, and what the owner can do with it. */
  public card(record: ProjectRecord): ProjectView {
    const { name, heldBack, secrets } = record;
    const files = this.i18n.plural('projects.files', record.files, {
      size: this.size(record.bytes),
    });
    const changed = this.i18n.t('projects.changed', { date: this.date(record.updatedAt) });
    const lines = [
      `📦 <b>${escapeHtml(record.title)}</b> · <code>${name}</code>`,
      ...(record.description ? ['', escapeHtml(record.description)] : []),
      '',
      escapeHtml(this.stateText(record)),
      escapeHtml(`${files} · ${changed}`),
      ...(heldBack && !record.limitLifted
        ? [
            escapeHtml(
              this.i18n.t('projects.heldBack', {
                limit: this.size(heldBack.limit),
                list: this.largest(heldBack),
              })
            ),
          ]
        : []),
      ...(secrets?.length
        ? [escapeHtml(this.i18n.t('projects.secretsLeftOut', { list: secrets.join(', ') }))]
        : []),
    ];
    const act = PROJECT_ACTIONS;
    const back = this.button(this.i18n.t('projects.back'), '', act.LIST);
    if (record.state === 'deleted')
      return {
        html: lines.join('\n'),
        keyboard: this.keyboard([
          [this.button(this.i18n.t('projects.restore'), name, act.RESTORE)],
          [back],
        ]),
      };
    return {
      html: lines.join('\n'),
      keyboard: this.keyboard([
        [this.button(this.i18n.t('projects.continue'), name, act.CONTINUE)],
        ...(record.state === 'draft'
          ? [[this.button(this.i18n.t('projects.keep'), name, act.KEEP)]]
          : []),
        ...(heldBack && !record.limitLifted
          ? [[this.button(this.i18n.t('projects.saveLarge'), name, act.LIFT_LIMIT)]]
          : []),
        [
          this.button(this.i18n.t('projects.archive'), name, act.ARCHIVE),
          this.button(this.i18n.t('projects.delete'), name, act.DELETE),
        ],
        [back],
      ]),
    };
  }

  /** The card with the question before a deletion. */
  public confirmDelete(record: ProjectRecord): ProjectView {
    const question = this.i18n.t('projects.deleteAsk', { days: RESTORE_DAYS });
    return {
      html: `${this.card(record).html}\n\n<b>${question}</b>`,
      keyboard: this.keyboard([
        [
          this.button(this.i18n.t('projects.deleteYes'), record.name, PROJECT_ACTIONS.DELETE_YES),
          this.button(this.i18n.t('projects.cancel'), record.name, PROJECT_ACTIONS.CARD),
        ],
      ]),
    };
  }

  /**
   * What a save has to tell the owner once: a new draft (no sound: it comes with the worker's answers; another name when
   * the folder's was taken), files over the limit, files that look like secrets.
   */
  public async notice(notice: ProjectNotice): Promise<void> {
    const { folder, name, title, createdUntil, askLimit, secrets } = notice;
    if (createdUntil) {
      const date = this.date(createdUntil);
      const wanted = projectName(folder);
      const text =
        name === wanted
          ? this.i18n.t('projects.created', { title, date })
          : this.i18n.t('projects.createdRenamed', { name, wanted, date });
      await this.chat.say(text, { silent: true });
    }
    if (askLimit) await this.askLimit(name, askLimit);
    if (secrets) {
      const list = secrets.slice(0, PROJECTS.SECRETS_SHOWN).join(', ');
      await this.chat.say(this.i18n.t('projects.secrets', { name, list }), { silent: true });
    }
  }

  /** Drafts deleted because their time was over. */
  public async expired(records: ProjectRecord[]): Promise<void> {
    await this.chat.say(
      this.i18n.plural('projects.expired', records.length, {
        list: records.map((record) => record.title).join(', '),
        days: RESTORE_DAYS,
      })
    );
  }

  /** The question about files over the size limit. */
  private async askLimit(name: string, heldBack: HeldBack): Promise<void> {
    await this.chat.sayHtml(
      escapeHtml(
        this.i18n.t('projects.askLimit', {
          name,
          limit: this.size(heldBack.limit),
          list: this.largest(heldBack),
        })
      ),
      this.keyboard([
        [this.button(this.i18n.t('projects.saveLarge'), name, PROJECT_ACTIONS.LIFT_LIMIT)],
        [this.button(this.i18n.t('projects.leaveLarge'), name, PROJECT_ACTIONS.LEAVE_LIMIT)],
      ])
    );
  }

  /** One project not saved. */
  public async failed({ name, error }: ProjectSyncResult): Promise<void> {
    await this.chat.say(
      this.i18n.t('projects.failed', { name, reason: ownerReason(this.i18n, error) })
    );
  }

  /** The save as a whole failed (the `project` command itself): no project is saved. */
  public async noneSaved(): Promise<void> {
    await this.chat.say(this.i18n.t('projects.noneSaved'));
  }

  public async notFinished(): Promise<void> {
    await this.chat.say(this.i18n.t('projects.notFinished'));
  }

  /** A size in the chat language. */
  public size(bytes: number): string {
    const units = [
      this.i18n.t('projects.unitKb'),
      this.i18n.t('projects.unitMb'),
      this.i18n.t('projects.unitGb'),
    ];
    return sizeText(bytes, units, this.i18n.locale);
  }

  private largest({ largest }: HeldBack): string {
    return largest.map(({ name, bytes }) => `${name} (${this.size(bytes)})`).join(', ');
  }

  private stateText(record: ProjectRecord): string {
    if (record.state === 'kept') return this.i18n.t('projects.stateKept');
    if (record.state === 'draft')
      return this.i18n.t('projects.stateDraft', { date: this.date(record.expiresAt ?? '') });
    return this.i18n.t('projects.stateDeleted', { date: this.date(restorableUntil(record)) });
  }

  /** "6 Jan" in the owner's zone and language. */
  private date(iso: string): string {
    const date = new Date(iso);
    if (Number.isNaN(date.getTime())) return '?';
    return date.toLocaleDateString(this.i18n.locale, {
      timeZone: this.zone.get(),
      day: 'numeric',
      month: 'short',
    });
  }

  private button(text: string, name: string, action: string): Button {
    return { text, callback_data: `${PROJECTS.CALLBACK}:${name}:${action}` };
  }

  private keyboard(rows: Button[][]): InlineKeyboard {
    return prefixCallbacks({ inline_keyboard: rows });
  }
}
