import { inject, injectable } from '../../di/decorators';
import { StateStore } from '../../clients/aws/StateStore';
import { PROJECTS } from '../../constants/projects';
import type { Logger } from '../../core/Logger';
import { LoggerFactory } from '../../core/LoggerFactory';
import { StateConflictError } from '../../errors/StateConflictError';
import type { ProjectRecord } from '../../types/projects';
import { Limiter } from '../../utils/Limiter';
import {
  draftExpiry,
  draftIsOver,
  isGone,
  parseProject,
  projectFilesPrefix,
  projectKey,
  touched,
} from '../../utils/projects/ProjectRecords';

const PARALLEL_CALLS = 8;

/**
 * The side projects' records in the state bucket (docs/DEV_WORKER.md, "Side projects"), shared by both lanes and the
 * `project` command. Every change is a read-modify-write with a conditional write that decides from the record it read,
 * so the owner's button in one lane and a sync in the other never undo each other. Deleting only marks a project: its
 * files stay until the time to restore it is over, then `purge` (the worker's start) removes them.
 */
@injectable()
export class ProjectStore {
  private readonly logger: Logger;

  constructor(
    @inject(StateStore) private readonly store: StateStore,
    @inject(LoggerFactory) loggerFactory: LoggerFactory
  ) {
    this.logger = loggerFactory.create('ProjectStore');
  }

  /** Every project, deleted ones too, the last changed first. */
  public async list(): Promise<ProjectRecord[]> {
    const keys = (await this.store.list(PROJECTS.INDEX_PREFIX)).filter((key) =>
      key.endsWith('.json')
    );
    const limiter = new Limiter(PARALLEL_CALLS);
    const records = await Promise.all(
      keys.map((key) => limiter.run(async () => parseProject(await this.store.get(key))))
    );
    return records
      .filter((record): record is ProjectRecord => record !== null)
      .sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : -1));
  }

  public async get(name: string): Promise<ProjectRecord | null> {
    return parseProject(await this.store.get(projectKey(name)));
  }

  /** A new project; false when the name is taken (by a deleted project too: it can still be restored). */
  public async create(record: ProjectRecord): Promise<boolean> {
    try {
      await this.store.putJson(projectKey(record.name), record, { ifNoneMatch: '*' });
      return true;
    } catch (error) {
      if (error instanceof StateConflictError) return false;
      throw error;
    }
  }

  /** Change a record; `change` returns null for "leave it". The record now stored, or null when there is none. */
  public async change(
    name: string,
    change: (record: ProjectRecord) => ProjectRecord | null
  ): Promise<ProjectRecord | null> {
    return parseProject(
      await this.store.update(projectKey(name), (text) => {
        const record = parseProject(text);
        const next = record && change(record);
        return next ? JSON.stringify(next) : null;
      })
    );
  }

  /** A project opened, or about to be: a draft gets its full time again (a deleted one stays as it is). */
  public touch(name: string): Promise<ProjectRecord | null> {
    return this.change(name, (record) =>
      record.state === 'deleted' ? null : { ...record, ...touched(record, Date.now()) }
    );
  }

  /** Keep a draft for good (a deleted project stays deleted: it is restored first). */
  public keep(name: string): Promise<ProjectRecord | null> {
    return this.change(name, (record) =>
      record.state === 'draft' ? { ...record, state: 'kept', expiresAt: undefined } : null
    );
  }

  /** Delete a project: restorable for PROJECTS.RESTORE_MS. */
  public remove(name: string): Promise<ProjectRecord | null> {
    return this.change(name, (record) => this.deleted(record));
  }

  /** Bring a deleted project back as what it was; a draft gets its full time again. */
  public restore(name: string): Promise<ProjectRecord | null> {
    return this.change(name, (record) => {
      const now = Date.now();
      if (record.state !== 'deleted' || isGone(record, now)) return null;
      const { deletedAt: _deletedAt, restoreTo, ...rest } = record;
      return restoreTo === 'kept'
        ? { ...rest, state: 'kept' }
        : { ...rest, state: 'draft', expiresAt: draftExpiry(now) };
    });
  }

  /** The owner lets a project grow past the size limit: the next sync saves its large files too. */
  public liftLimit(name: string): Promise<ProjectRecord | null> {
    return this.change(name, (record) => ({ ...record, limitLifted: true }));
  }

  /**
   * Delete the drafts whose time is over (each decided from the record as it is now); the ones deleted. A draft that
   * cannot be changed now stays for the next start, and does not keep the others from being told.
   */
  public async expireDrafts(records: ProjectRecord[]): Promise<ProjectRecord[]> {
    const expired: ProjectRecord[] = [];
    for (const { name } of records.filter((record) => draftIsOver(record, Date.now()))) {
      let over = false;
      try {
        const record = await this.change(name, (current) => {
          over = draftIsOver(current, Date.now());
          return over ? this.deleted(current) : null;
        });
        if (over && record) expired.push(record);
      } catch (error) {
        this.logger.warn(`expired draft ${name} not deleted`, { error });
      }
    }
    return expired;
  }

  /**
   * Remove the projects whose time to be restored is over: the files first, the record last, so an interrupted purge
   * is finished by the next one. A restore refuses such a project (`isGone`), so none comes back without its files.
   */
  public async purge(records: ProjectRecord[]): Promise<void> {
    for (const { name } of records.filter((record) => isGone(record, Date.now()))) {
      const current = await this.get(name);
      if (!current || !isGone(current, Date.now())) continue;
      const files = await this.store.list(projectFilesPrefix(name));
      const limiter = new Limiter(PARALLEL_CALLS);
      await Promise.all(files.map((key) => limiter.run(() => this.store.delete(key))));
      await this.store.delete(projectKey(name));
      this.logger.info(`project ${name} purged (${files.length} files)`);
    }
  }

  private deleted(record: ProjectRecord): ProjectRecord | null {
    if (record.state === 'deleted') return null;
    return {
      ...record,
      state: 'deleted',
      restoreTo: record.state,
      expiresAt: undefined,
      deletedAt: new Date().toISOString(),
    };
  }
}
