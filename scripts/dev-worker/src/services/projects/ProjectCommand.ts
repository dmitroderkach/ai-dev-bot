import { inject, injectable } from '../../di/decorators';
import { AppRuntimeError } from '../../errors/AppRuntimeError';
import type { ProjectRecord, ProjectSyncReport } from '../../types/projects';
import { isGone, restorableUntil, validProjectName } from '../../utils/projects/ProjectRecords';
import { sizeText } from '../../utils/projects/ProjectTexts';
import { ProjectFolders } from './ProjectFolders';
import { ProjectStore } from './ProjectStore';

const USAGE =
  'project list | open <name> | sync [--json] | close <name> [--discard] | keep <name> | delete <name> | restore <name>';
/** The size units of the answers to Claude. */
const UNITS = ['KB', 'MB', 'GB'];

/**
 * The `project` command (docs/DEV_WORKER.md, "Side projects"): Claude opens and manages the owner's side projects with
 * it, and the worker saves them with `project sync --json` after its own saves. The answers are for Claude, in English;
 * the chat gets its lines from the worker.
 */
@injectable()
export class ProjectCommand {
  constructor(
    @inject(ProjectStore) private readonly projects: ProjectStore,
    @inject(ProjectFolders) private readonly folders: ProjectFolders
  ) {}

  /** Run one command; the answer, or an error naming what to do instead. */
  public async run(args: string[]): Promise<string> {
    const [command, name, ...rest] = args;
    switch (command) {
      case 'list':
        return this.list();
      case 'sync':
        return this.sync(args.includes('--json'));
      case 'open':
        return `open: ${await this.folders.download(this.named(name))} (read PROJECT.md first)`;
      case 'close':
        await this.folders.close(this.named(name), { discard: rest.includes('--discard') });
        return `closed: ${name} is saved, its folder here is removed`;
      case 'keep':
        return this.keep(this.named(name));
      case 'delete':
        return this.remove(this.named(name));
      case 'restore':
        return this.restore(this.named(name));
      default:
        throw new AppRuntimeError(`usage: ${USAGE}`);
    }
  }

  private named(name: string | undefined): string {
    if (!validProjectName(name)) throw new AppRuntimeError(`a project name is needed: ${USAGE}`);
    return name;
  }

  private async list(): Promise<string> {
    const records = (await this.projects.list()).filter((record) => !isGone(record, Date.now()));
    const open = this.folders.open();
    const lines = records.map((record) => {
      const here = open.find((item) => item.name === record.name);
      return [
        `${record.name}: ${record.title}`,
        stateText(record),
        sizeText(record.bytes, UNITS),
        `changed ${record.updatedAt}`,
        ...(here ? [`open in ~/projects/${here.folder}`] : []),
      ].join(' · ');
    });
    const unsaved = open
      .filter((item) => item.name === null)
      .map((item) => `~/projects/${item.folder}: not saved yet (the next save makes it a draft)`);
    return [...lines, ...unsaved].join('\n') || 'no projects';
  }

  private async sync(json: boolean): Promise<string> {
    const results = await this.folders.sync();
    if (json) {
      const report: ProjectSyncReport = { results, notices: this.folders.takeNotices() };
      return JSON.stringify(report);
    }
    return (
      results
        .map(({ folder, name, status, error }) =>
          [
            `${folder}: ${status}`,
            name === folder ? '' : `as ${name}`,
            status === 'deleted' ? `not saved any more (project restore ${name})` : '',
            error ?? '',
          ]
            .filter(Boolean)
            .join(' · ')
        )
        .join('\n') || 'no folders in ~/projects'
    );
  }

  private async keep(name: string): Promise<string> {
    const before = await this.existing(name);
    if (!before.documented)
      throw new AppRuntimeError(
        `${name} has no PROJECT.md: write it (what it is, how to restore it, where it stopped), run project sync, then keep`
      );
    const record = await this.projects.keep(name);
    if (record?.state !== 'kept')
      throw new AppRuntimeError(`${name} is deleted: project restore ${name} first`);
    return `kept for good: ${name}`;
  }

  private async remove(name: string): Promise<string> {
    await this.existing(name);
    const record = await this.projects.remove(name);
    if (record?.state !== 'deleted') throw new AppRuntimeError(`no project ${name}`);
    return `deleted: ${name}, restorable until ${restorableUntil(record)} (project restore ${name})`;
  }

  private async restore(name: string): Promise<string> {
    const before = await this.existing(name);
    if (before.state !== 'deleted') return `not deleted: ${name}`;
    const record = await this.projects.restore(name);
    if (!record || record.state === 'deleted')
      throw new AppRuntimeError(`${name} can no longer be restored`);
    return `restored: ${name} (${stateText(record)})`;
  }

  private async existing(name: string): Promise<ProjectRecord> {
    const record = await this.projects.get(name);
    if (!record) throw new AppRuntimeError(`no project ${name} (project list)`);
    return record;
  }
}

function stateText(record: ProjectRecord): string {
  if (record.state === 'kept') return 'kept';
  if (record.state === 'draft') return `draft until ${record.expiresAt ?? '?'}`;
  return `deleted, restorable until ${restorableUntil(record)}`;
}
