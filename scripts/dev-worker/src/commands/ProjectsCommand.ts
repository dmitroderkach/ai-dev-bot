import { inject, injectable } from '../di/decorators';
import { PROJECTS } from '../constants/projects';
import { TELEGRAM } from '../constants/telegram';
import { BestEffort } from '../core/BestEffort';
import { Translator } from '../i18n/Translator';
import { Chat } from '../services/chat/Chat';
import { ProjectArchive } from '../services/projects/ProjectArchive';
import {
  PROJECT_ACTIONS,
  ProjectMessages,
  type ProjectView,
} from '../services/projects/ProjectMessages';
import { ProjectStore } from '../services/projects/ProjectStore';
import type { ProjectRecord } from '../types/projects';
import { isGone, validProjectName } from '../utils/projects/ProjectRecords';

/**
 * `/projects` in both lanes (docs/DEV_WORKER.md, "Side projects"): the list, a project's card, and its buttons: keep a
 * draft for good, send the files as an archive, continue the work, delete (asked twice) and restore. A press decides
 * from the record as it is now, whatever the message still shows, and changes only the record: a running worker sees a
 * deleted project at its next save. The buttons go to the fast lane; the worker answers them with this same class in a
 * stack without it.
 */
@injectable()
export class ProjectsCommand {
  /** The lane's way to give the worker a task (set by each lane): `text` as the owner's message. */
  public continueWork: (text: string, reason: string) => Promise<unknown> = async () => undefined;

  constructor(
    @inject(ProjectStore) private readonly store: ProjectStore,
    @inject(ProjectMessages) private readonly messages: ProjectMessages,
    @inject(ProjectArchive) private readonly archive: ProjectArchive,
    @inject(Chat) private readonly chat: Chat,
    @inject(BestEffort) private readonly bestEffort: BestEffort,
    @inject(Translator) private readonly i18n: Translator
  ) {}

  /** `/projects`: the list as a new message. */
  public async report(): Promise<void> {
    const records = await this.read(() => this.store.list());
    if (records) await this.show(undefined, this.messages.list(records));
  }

  /** A button of the list, of a card or of the worker's question about large files. */
  public async onButton(messageId: number, name: string, action: string): Promise<void> {
    if (action === PROJECT_ACTIONS.LIST) {
      const records = await this.read(() => this.store.list());
      if (records) await this.show(messageId, this.messages.list(records));
      return;
    }
    const record = await this.read(async () => {
      if (!validProjectName(name)) return 'gone';
      return (await this.apply(name, action)) ?? 'gone';
    });
    if (!record) return;
    if (record === 'gone' || isGone(record, Date.now())) {
      await this.chat.say(this.i18n.t('projects.gone'));
      return;
    }
    await this.answer(messageId, record, action);
  }

  /** The change a button asks for (none for most); the record after it, null when there is no such project. */
  private apply(name: string, action: string): Promise<ProjectRecord | null> {
    switch (action) {
      case PROJECT_ACTIONS.KEEP:
        return this.store.keep(name);
      case PROJECT_ACTIONS.DELETE_YES:
        return this.store.remove(name);
      case PROJECT_ACTIONS.RESTORE:
        return this.store.restore(name);
      case PROJECT_ACTIONS.LIFT_LIMIT:
        return this.store.liftLimit(name);
      case PROJECT_ACTIONS.CONTINUE:
        // A draft whose time is over is deleted at the worker's start, which this press may be: it gets its time again
        return this.store.touch(name);
      default:
        return this.store.get(name);
    }
  }

  private async answer(messageId: number, record: ProjectRecord, action: string): Promise<void> {
    const { title } = record;
    // A deleted project has only its card (with the restore button), whatever an older message offered
    if (record.state === 'deleted') return this.show(messageId, this.messages.card(record));
    switch (action) {
      case PROJECT_ACTIONS.DELETE:
        return this.show(messageId, this.messages.confirmDelete(record));
      case PROJECT_ACTIONS.ARCHIVE:
        return this.sendArchive(record);
      case PROJECT_ACTIONS.CONTINUE:
        await this.continueWork(
          this.i18n.t('projects.continueText', { title, name: record.name }),
          this.i18n.t('projects.reasonContinue', { name: record.name })
        );
        return;
      case PROJECT_ACTIONS.LIFT_LIMIT:
        await this.chat.edit(messageId, this.i18n.t('projects.limitLifted', { title }));
        return;
      case PROJECT_ACTIONS.LEAVE_LIMIT:
        await this.chat.edit(messageId, this.i18n.t('projects.limitKept', { title }));
        return;
      default:
        return this.show(messageId, this.messages.card(record));
    }
  }

  private async sendArchive(record: ProjectRecord): Promise<void> {
    const { title, name, bytes } = record;
    const tooBig = (size: number, limit: number): Promise<unknown> =>
      this.chat.say(
        this.i18n.t('projects.archiveTooBig', {
          title,
          size: this.messages.size(size),
          limit: this.messages.size(limit),
        })
      );
    if (bytes > PROJECTS.ARCHIVE_MAX_BYTES) {
      await tooBig(bytes, PROJECTS.ARCHIVE_MAX_BYTES);
      return;
    }
    const sent = await this.bestEffort.run(
      { reason: 'side project archive', service: 'S3', operation: 'getObject' },
      async () => {
        const archive = await this.archive.make(record);
        if (!archive) await this.chat.say(this.i18n.t('projects.archiveEmpty', { title }));
        else if (archive.length > TELEGRAM.FILE_MAX_BYTES)
          await tooBig(archive.length, TELEGRAM.FILE_MAX_BYTES);
        else await this.chat.sendDocument(`${name}.zip`, archive);
        return true;
      }
    );
    if (!sent) await this.chat.say(this.i18n.t('projects.archiveFailed', { title }));
  }

  /** Read or change the records; a failure is said in the chat (undefined: the owner presses again). */
  private async read<T>(action: () => Promise<T>): Promise<T | undefined> {
    const result = await this.bestEffort.run(
      { reason: 'side projects', service: 'S3', operation: 'getObject' },
      action
    );
    if (result === undefined) await this.chat.say(this.i18n.t('projects.readFailed'));
    return result;
  }

  private async show(messageId: number | undefined, view: ProjectView): Promise<void> {
    if (messageId === undefined) await this.chat.sayHtml(view.html, view.keyboard);
    else await this.chat.editHtml(messageId, view.html, view.keyboard);
  }
}
