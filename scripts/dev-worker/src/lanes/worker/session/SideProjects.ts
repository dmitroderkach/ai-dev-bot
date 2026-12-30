import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { inject, injectable } from '../../../di/decorators';
import { PROJECTS } from '../../../constants/projects';
import { BestEffort } from '../../../core/BestEffort';
import { Config } from '../../../core/Config';
import { FailureReporter } from '../../../core/FailureReporter';
import { ProjectMessages } from '../../../services/projects/ProjectMessages';
import { ProjectStore } from '../../../services/projects/ProjectStore';
import type { ProjectRecord, ProjectSyncReport } from '../../../types/projects';
import { IsolationRunner } from '../isolation/IsolationRunner';
import { WorkerPaths } from './WorkerPaths';

/**
 * The owner's side projects in a worker run (docs/DEV_WORKER.md, "Side projects"). A start reads only their records (the
 * index in the system prompt), never their files. After every save of the session the changed folders of ~/projects are
 * saved by the `project` command as Claude's user, beside the session's own saves: one run at a time, and a save asked
 * for meanwhile makes one more run after it.
 *
 * Env: PROJECTS_DIR (as the command's), PROJECT_COMMAND (the integration tests run it from the repository).
 */
@injectable()
export class SideProjects {
  private readonly command: string;
  private readonly root: string;
  /** The records as last read: the system prompt's index. */
  private records: ProjectRecord[] = [];
  /** Drafts deleted at this start, not said yet. */
  private expired: ProjectRecord[] = [];
  private running: Promise<void> | null = null;
  private runningSince = 0;
  private again = false;
  /** Folders whose failed save the chat was told about: said again only after a save worked. */
  private readonly failing = new Set<string>();
  /** The same for the command as a whole (missing, broken, no answer). */
  private commandFailing = false;

  constructor(
    @inject(ProjectStore) private readonly store: ProjectStore,
    @inject(ProjectMessages) private readonly messages: ProjectMessages,
    @inject(IsolationRunner) private readonly isolation: IsolationRunner,
    @inject(WorkerPaths) paths: WorkerPaths,
    @inject(BestEffort) private readonly bestEffort: BestEffort,
    @inject(FailureReporter) private readonly failures: FailureReporter,
    @inject(Config) config: Config
  ) {
    this.command = config.string('PROJECT_COMMAND', 'project');
    this.root = config.string('PROJECTS_DIR', join(paths.home, PROJECTS.DIR));
  }

  /** At the start: delete the drafts whose time is over and read the index. */
  public async load(): Promise<void> {
    await this.bestEffort.run(
      { reason: 'side projects', service: 'S3', operation: 'listObjects' },
      async () => {
        this.records = await this.store.list();
        this.expired = await this.store.expireDrafts(this.records);
        if (this.expired.length) this.records = await this.store.list();
      }
    );
  }

  /**
   * Once the worker is ready: the drafts deleted at this start in one line, and the projects that can no longer be
   * restored removed (it may take a while with many files: the start does not wait for it).
   */
  public async afterStart(): Promise<void> {
    const expired = this.expired.splice(0);
    if (expired.length) await this.say(() => this.messages.expired(expired));
    await this.bestEffort.run(
      { reason: 'side projects purge', service: 'S3', operation: 'deleteObject' },
      () => this.store.purge(this.records)
    );
  }

  /** The index of the side projects for the system prompt of every session. */
  public promptNote(): string {
    const shown = this.records
      .filter((record) => record.state !== 'deleted')
      .slice(0, PROJECTS.LIST_MAX);
    if (!shown.length) return '';
    return [
      '',
      '## Side projects',
      '',
      `Saved in S3, the last changed first (\`project list\`: all of them as they are now). The files of one are on this disk only after \`project open <name>\`; then read its ${PROJECTS.README} first:`,
      ...shown.map(
        ({ name, title, description, state, updatedAt }) =>
          `- ${name}: ${title}${description ? `. ${description}` : ''} (${state}, changed ${updatedAt.slice(0, 'YYYY-MM-DD'.length)})`
      ),
    ].join('\n');
  }

  /** Save the changed folders in the background (after a save of the session). */
  public schedule(): void {
    if (this.running) this.again = true;
    else if (this.hasFolders()) {
      this.runningSince = Date.now();
      this.running = this.run();
    }
  }

  /** A save is on its way (a large upload): the idle stop waits for it, but never for one that hangs. */
  public busy(): boolean {
    return this.running !== null && Date.now() - this.runningSince < PROJECTS.SYNC_TIMEOUT_MS;
  }

  /** At the stop: wait for the saves on their way; false when they did not end in time (`tellUnfinished`). */
  public async settle(ms: number): Promise<boolean> {
    if (!this.running) return true;
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<false>((resolve) => {
      timer = setTimeout(() => resolve(false), ms);
    });
    const done = await Promise.race([this.running.then(() => true), timeout]);
    clearTimeout(timer);
    return done;
  }

  /** The owner learns that the last changes may be missing. */
  public async tellUnfinished(): Promise<void> {
    await this.say(() => this.messages.notFinished());
  }

  private async run(): Promise<void> {
    do {
      this.again = false;
      const report = await this.bestEffort.run(
        { reason: 'side projects save', service: 'S3', operation: 'sync' },
        () => this.sync()
      );
      if (report) await this.report(report);
      else if (!this.commandFailing) await this.say(() => this.messages.noneSaved());
      this.commandFailing = !report;
    } while (this.again);
    // In the same step as the check above: a save asked for from now on starts a run of its own
    this.running = null;
  }

  private async sync(): Promise<ProjectSyncReport> {
    const output = await this.isolation.claudeSh(this.command, ['sync', '--json'], {
      timeout: PROJECTS.SYNC_TIMEOUT_MS,
    });
    return JSON.parse(output) as ProjectSyncReport;
  }

  /** What the owner should know of a save: a failure (once until it works again), a new draft, files not saved. */
  private async report({ results, notices }: ProjectSyncReport): Promise<void> {
    for (const result of results) {
      const { folder, name, status, error } = result;
      if (status !== 'failed') {
        this.failing.delete(folder);
        continue;
      }
      await this.failures.bestEffortFailed({
        reason: `side project ${name} save`,
        service: 'S3',
        operation: 'sync',
        error,
      });
      if (!this.failing.has(folder)) await this.say(() => this.messages.failed(result));
      this.failing.add(folder);
    }
    for (const notice of notices) await this.say(() => this.messages.notice(notice));
  }

  private async say(send: () => Promise<void>): Promise<void> {
    await this.bestEffort.run(
      { reason: 'side project notice', service: 'Telegram', operation: 'sendMessage' },
      send
    );
  }

  /**
   * A folder of ~/projects that could be saved, or something to tell of a project closed since the last save (the start
   * of the command is spared without either).
   */
  private hasFolders(): boolean {
    return (
      existsSync(join(this.root, PROJECTS.STATE_DIR, PROJECTS.NOTICES_FILE)) ||
      (existsSync(this.root) &&
        readdirSync(this.root, { withFileTypes: true }).some(
          (entry) => entry.isDirectory() && !entry.name.startsWith('.')
        ))
    );
  }
}
