import { createHash } from 'node:crypto';
import {
  chmodSync,
  copyFileSync,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { inject, injectable } from '../../di/decorators';
import { S3TreeSync } from '../../clients/aws/S3TreeSync';
import { StateStore } from '../../clients/aws/StateStore';
import { PROJECTS } from '../../constants/projects';
import { Config } from '../../core/Config';
import type { Logger } from '../../core/Logger';
import { LoggerFactory } from '../../core/LoggerFactory';
import { AppRuntimeError } from '../../errors/AppRuntimeError';
import type { ProjectNotice, ProjectRecord, ProjectSyncResult } from '../../types/projects';
import {
  ALWAYS_IGNORED,
  ignoreMatcher,
  looksSecret,
  withinLimit,
  type ProjectFile,
} from '../../utils/projects/ProjectFiles';
import {
  describeProject,
  draftExpiry,
  numberedName,
  projectFilesPrefix,
  projectName,
  touched,
} from '../../utils/projects/ProjectRecords';
import { ProjectStore } from './ProjectStore';

const EXECUTE_BIT = 0o100;
const EXECUTE_ALL = 0o111;
const MODE_BITS = 0o777;

/** The state of a folder in this run: which project it is and what of it was saved last. */
interface OpenProject {
  name: string;
  /** Of the last complete save; empty: none yet, or the last one failed, was cut short or saw the folder changing. */
  signature: string;
  /** When the last upload ended (ms): 0 before the first one, UNDER_WAY from its start to its end. */
  uploadedAt: number;
  /** The files of the last upload, path → stampOf. */
  stamps: Record<string, string>;
  /** The files that looked like secrets then. */
  secrets: string[];
}

interface FolderContent {
  files: ProjectFile[];
  secrets: string[];
  /**
   * Left out by the project's own .projectignore, symlinks and names that are no UTF-8: not in the bucket. What is
   * always ignored is installed again and not named.
   */
  leftOut: string[];
}

/** What an upload took of a folder. */
interface Upload {
  /** Nothing vanished from the folder meanwhile: this is the project as it is now. */
  steady: boolean;
}

/** An upload that began and did not end (yet): any time of a file counts as before its end. */
const UNDER_WAY = Number.MAX_SAFE_INTEGER;
/** How far the bucket's clock (an object's time) may be from this machine's (a file's time). */
const CLOCKS_APART_MS = 60_000;
/** What Node puts for the bytes of a name that are no UTF-8. */
const UNREADABLE = '\uFFFD';
const STAGE = 'stage';
const OPENING = 'opening';

/**
 * The side projects' folders (~/projects/<folder>) and their copies in the state bucket: open, save, close
 * (docs/DEV_WORKER.md, "Side projects"). Runs in the `project` command as Claude's user, never with the worker's rights:
 * the worker calls `project sync` after its own saves. The command holds one lock (project.sh) until its AWS CLI has
 * ended too, so a sync, an open and a close never overlap.
 *
 * What a deletion in a folder may do to the bucket: only a folder known in this run (`.state/<folder>.json`: created
 * here, or downloaded completely) is synchronised with deletions, and only when nothing vanishes from it while it is
 * read (a folder being removed or rebuilt); an empty folder changes nothing; a folder named like a project that was not
 * opened here becomes a project of its own.
 *
 * Env: PROJECTS_DIR (default ~/projects), PROJECT_SIZE_LIMIT_BYTES (the integration tests' smaller limit).
 */
@injectable()
export class ProjectFolders {
  private readonly logger: Logger;
  private readonly root: string;
  private readonly stateDir: string;
  private readonly sizeLimit: number;

  constructor(
    @inject(ProjectStore) private readonly projects: ProjectStore,
    @inject(S3TreeSync) private readonly tree: S3TreeSync,
    @inject(StateStore) private readonly store: StateStore,
    @inject(Config) config: Config,
    @inject(LoggerFactory) loggerFactory: LoggerFactory
  ) {
    this.logger = loggerFactory.create('ProjectFolders');
    this.root = config.string('PROJECTS_DIR', join(homedir(), PROJECTS.DIR));
    this.stateDir = join(this.root, PROJECTS.STATE_DIR);
    this.sizeLimit = config.number('PROJECT_SIZE_LIMIT_BYTES', PROJECTS.SIZE_LIMIT_BYTES);
  }

  /** The folders of this run and the projects they are. */
  public open(): { folder: string; name: string | null }[] {
    return this.folders().map((folder) => ({
      folder,
      name: this.readState(folder)?.name ?? null,
    }));
  }

  /** Save the changes of every folder, or of one. A failed one does not stop the others. */
  public async sync(only?: string): Promise<ProjectSyncResult[]> {
    this.forgetGone();
    const folders = this.folders().filter((folder) => only === undefined || folder === only);
    const results: ProjectSyncResult[] = [];
    for (const folder of folders) {
      try {
        results.push(await this.syncFolder(folder));
      } catch (error) {
        this.logger.warn(`project folder ${folder} not saved`, { error });
        results.push({
          folder,
          name: this.readState(folder)?.name ?? projectName(folder),
          status: 'failed',
          error: (error as Error).message,
        });
      }
    }
    return results;
  }

  /** What the chat is told of the saves so far (kept until taken: a save may have been Claude's own). */
  public takeNotices(): ProjectNotice[] {
    const notices = this.readNotices();
    rmSync(this.noticesPath(), { force: true });
    return notices;
  }

  /** Download a project into ~/projects/<name>; the folder appears only once it is complete. Returns its path. */
  public async download(name: string): Promise<string> {
    const record = await this.projects.get(name);
    if (!record) throw new AppRuntimeError(`no project ${name} (project list)`);
    if (record.state === 'deleted')
      throw new AppRuntimeError(`project ${name} is deleted: project restore ${name} first`);
    const known = this.open().find((item) => item.name === name);
    if (known) return join(this.root, known.folder);
    const target = join(this.root, name);
    if (existsSync(target))
      throw new AppRuntimeError(`${target} exists and is another project: rename it first`);
    const temporary = join(this.stateDir, OPENING);
    // Left by a killed command (this one holds the lock)
    rmSync(temporary, { recursive: true, force: true });
    mkdirSync(temporary, { recursive: true });
    try {
      // A key that ends with `/` is a folder made in the S3 console, no file
      const keys = (await this.store.list(projectFilesPrefix(name))).filter(
        (key) => !key.endsWith('/')
      );
      if (keys.length) await this.tree.download(projectFilesPrefix(name), temporary);
      for (const path of record.executable) {
        const file = join(temporary, path);
        if (existsSync(file)) chmodSync(file, (lstatSync(file).mode & MODE_BITS) | EXECUTE_ALL);
      }
      // Every file, whatever today's rules leave out. A sync that skipped a file ends well: an incomplete folder would
      // delete the missing files in the bucket later
      const downloaded = this.walk(temporary).files.length;
      if (downloaded !== keys.length)
        throw new AppRuntimeError(
          `project ${name}: ${downloaded} of ${keys.length} files downloaded, not opened: try again`
        );
      const { files, secrets } = this.content(temporary);
      const saved = withinLimit(files, this.limitOf(record)).files;
      // The folder first: without its state it is an unknown one, which never changes this project. The other way round
      // a folder Claude made meanwhile would be taken for the project
      rmSync(this.statePath(name), { force: true });
      renameSync(temporary, target);
      this.writeState(name, {
        name,
        signature: signatureOf(saved, secrets, record),
        uploadedAt: Date.now(),
        stamps: stampsOf(saved),
        secrets,
      });
    } finally {
      rmSync(temporary, { recursive: true, force: true });
    }
    await this.projects.touch(name);
    return target;
  }

  /** Save a project once more and remove its folder here. Refused while something in it is not in the bucket. */
  public async close(name: string, { discard = false } = {}): Promise<void> {
    const known = this.open().find((item) => item.name === name);
    if (!known) throw new AppRuntimeError(`project ${name} is not open here`);
    const [result] = await this.sync(known.folder);
    const dir = join(this.root, known.folder);
    if (!discard) {
      if (result.status === 'failed' || result.status === 'deleted')
        throw new AppRuntimeError(
          `project ${name} is not saved (${result.error ?? result.status}): not closed. ` +
            `project close ${name} --discard removes the folder anyway`
        );
      const unsaved = await this.unsaved(known.folder, name);
      if (unsaved.length)
        throw new AppRuntimeError(
          `not saved and lost with the folder: ${unsaved.slice(0, PROJECTS.SECRETS_SHOWN).join(', ')}. ` +
            `project close ${name} --discard removes them`
        );
    }
    rmSync(dir, { recursive: true, force: true });
    rmSync(this.statePath(known.folder), { force: true });
  }

  /** What of a folder just synchronised is not in the bucket. */
  private async unsaved(folder: string, name: string): Promise<string[]> {
    const { files, secrets, leftOut } = this.content(join(this.root, folder));
    const record = await this.projects.get(name);
    if (!files.length || !record) return [...leftOut, ...secrets];
    const { files: saved, heldBack } = withinLimit(files, this.limitOf(record));
    return [
      ...(this.readState(folder)?.signature === signatureOf(saved, secrets, record)
        ? []
        : ['files that changed during this save']),
      ...leftOut,
      ...secrets,
      ...(heldBack ? [`${heldBack.files} files over the size limit`] : []),
    ];
  }

  /** One folder: a new one becomes a draft, a known one is updated when its files changed. */
  private async syncFolder(folder: string): Promise<ProjectSyncResult> {
    const dir = join(this.root, folder);
    const content = this.content(dir);
    const { secrets } = content;
    let state = this.readState(folder);
    if (!content.files.length)
      return { folder, name: state?.name ?? projectName(folder), status: 'empty' };
    const readme = this.readText(dir, PROJECTS.README);
    let record = state ? await this.projects.get(state.name) : null;
    if (state && record?.state === 'deleted')
      return { folder, name: state.name, status: 'deleted' };
    if (!state || !record) {
      record = await this.createDraft(folder, readme);
      state = { name: record.name, signature: '', uploadedAt: 0, stamps: {}, secrets: [] };
      this.writeState(folder, state);
    }
    const { name } = record;
    const { files, heldBack } = withinLimit(content.files, this.limitOf(record));
    const signature = signatureOf(files, secrets, record);
    if (signature === state.signature) return { folder, name, status: 'unchanged' };
    const { steady } = await this.upload(folder, state, files, !heldBack);
    let askLimit = false;
    const stored = await this.projects.change(name, (current) => {
      // Deleted by the owner meanwhile: stays deleted
      if (current.state === 'deleted') return null;
      askLimit = Boolean(heldBack) && !current.limitAsked && !current.limitLifted;
      return {
        ...current,
        ...describeProject(readme, shownName(folder, name)),
        ...touched(current, Date.now()),
        files: files.length,
        bytes: files.reduce((sum, file) => sum + file.size, 0),
        executable: files
          .filter((file) => file.executable)
          .map((file) => file.path)
          .slice(0, PROJECTS.EXECUTABLE_MAX),
        heldBack,
        limitAsked: current.limitAsked || askLimit || undefined,
        secrets: secrets.length ? secrets.slice(0, PROJECTS.SECRETS_SHOWN) : undefined,
      };
    });
    // Nothing of it was saved before: a new project, or one whose first save failed
    const created = !state.signature && !record.files;
    const newSecrets = secrets.filter((file) => !state.secrets.includes(file));
    if (stored && stored.state !== 'deleted')
      this.addNotice({
        folder,
        name,
        title: stored.title,
        ...(created && stored.expiresAt ? { createdUntil: stored.expiresAt } : {}),
        ...(askLimit ? { askLimit: heldBack } : {}),
        ...(newSecrets.length ? { secrets: newSecrets } : {}),
      });
    // The state last: a command killed before this line does the save again
    this.writeState(folder, {
      name,
      signature: steady ? signature : '',
      uploadedAt: Date.now(),
      stamps: stampsOf(files),
      secrets,
    });
    if (!stored || stored.state === 'deleted') return { folder, name, status: 'deleted' };
    return { folder, name, status: created ? 'created' : 'saved' };
  }

  /** The record of a new draft under the folder's name, or its next free variant. */
  private async createDraft(folder: string, readme: string | null): Promise<ProjectRecord> {
    const now = Date.now();
    for (let attempt = 1; attempt <= PROJECTS.NAME_ATTEMPTS; attempt++) {
      const name = numberedName(projectName(folder), attempt);
      const record: ProjectRecord = {
        name,
        ...describeProject(readme, shownName(folder, name)),
        state: 'draft',
        createdAt: new Date(now).toISOString(),
        updatedAt: new Date(now).toISOString(),
        expiresAt: draftExpiry(now),
        files: 0,
        bytes: 0,
        executable: [],
      };
      if (await this.projects.create(record)) return record;
    }
    throw new AppRuntimeError(`no free project name for ${folder}`);
  }

  /**
   * Exactly these files to the bucket, through a folder of hard links: what is left out never reaches the CLI, and it
   * reads a tree nobody changes the names in. Files gone from the project are deleted in the bucket only when it is
   * complete (`complete` false: files were held back, and a large one saved before stays there) and nothing vanished
   * from it meanwhile: a folder being removed or rebuilt is no list of deletions; the next save looks again.
   */
  private async upload(
    folder: string,
    state: OpenProject,
    files: ProjectFile[],
    complete: boolean
  ): Promise<Upload> {
    const dir = join(this.root, folder);
    const stage = join(this.stateDir, STAGE);
    rmSync(stage, { recursive: true, force: true });
    // Until the end the bucket holds a mix: a save cut short is made again even when the folder is changed back
    this.writeState(folder, { ...state, signature: '', uploadedAt: UNDER_WAY });
    try {
      mkdirSync(stage, { recursive: true });
      for (const file of files) this.stageFile(dir, stage, file, state);
      const present = new Set(this.walk(dir).files.map((file) => file.path));
      const steady = files.every((file) => present.has(file.path));
      await this.tree.upload(stage, projectFilesPrefix(state.name), {
        deleteMissing: complete && steady,
      });
      return { steady };
    } finally {
      rmSync(stage, { recursive: true, force: true });
    }
  }

  /**
   * One file into the stage: a hard link. A copy with a newer time for a file changed since the last upload whose own
   * time is not surely after its end (moved over the saved one, or written while that upload ran): the CLI compares size
   * and time only and would take it for the one in the bucket.
   */
  private stageFile(
    dir: string,
    stage: string,
    file: ProjectFile,
    { stamps, uploadedAt }: OpenProject
  ): void {
    const source = join(dir, file.path);
    const target = join(stage, file.path);
    mkdirSync(dirname(target), { recursive: true });
    const hidden =
      stamps[file.path] !== stampOf(file) && file.mtimeMs <= uploadedAt + CLOCKS_APART_MS;
    try {
      if (hidden) {
        copyFileSync(source, target);
        const newer = new Date(Date.now() + CLOCKS_APART_MS);
        utimesSync(target, newer, newer);
      } else linkSync(source, target);
    } catch (error) {
      // Gone since the folder was read (Claude works in it): `upload` sees it
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }

  /** The files of a folder that are saved, and the ones left out. */
  private content(dir: string): FolderContent {
    return this.walk(dir, ignoreMatcher(this.readText(dir, PROJECTS.IGNORE_FILE)), looksSecret);
  }

  /**
   * The plain files under a folder (no symlinks, no devices), in a fixed order; all of them without rules. What
   * vanishes while it is read is no failure: Claude's programs work in it.
   */
  private walk(
    dir: string,
    isIgnored: (path: string) => boolean = () => false,
    isSecret: (name: string) => boolean = () => false
  ): FolderContent {
    const files: ProjectFile[] = [];
    const secrets: string[] = [];
    const leftOut: string[] = [];
    const enter = (prefix: string): void => {
      const entries = ifThere(() => readdirSync(join(dir, prefix), { withFileTypes: true })) ?? [];
      for (const entry of entries.sort((a, b) => (a.name < b.name ? -1 : 1))) {
        const path = prefix ? `${prefix}/${entry.name}` : entry.name;
        if (isIgnored(path)) {
          if (!ALWAYS_IGNORED.includes(entry.name)) leftOut.push(path);
        } else if (entry.isSymbolicLink()) leftOut.push(path);
        else if (!entry.isDirectory() && !entry.isFile()) continue;
        else if (isSecret(entry.name)) secrets.push(path);
        else if (entry.isDirectory()) enter(path);
        else {
          const stat = lstatSync(join(dir, path), { throwIfNoEntry: false });
          if (!stat) {
            // Gone meanwhile; a name that is no UTF-8 is never found under it, so it is named as not saved
            if (path.includes(UNREADABLE)) leftOut.push(path);
            continue;
          }
          const { size, mtimeMs, mode } = stat;
          files.push({ path, size, mtimeMs, executable: Boolean(mode & EXECUTE_BIT) });
        }
      }
    };
    enter('');
    return { files, secrets, leftOut };
  }

  /** A small text of the project's root, or null (missing, no plain file, too big). */
  private readText(dir: string, name: string): string | null {
    const path = join(dir, name);
    const stat = lstatSync(path, { throwIfNoEntry: false });
    if (!stat?.isFile() || stat.size > PROJECTS.TEXT_MAX_BYTES) return null;
    return ifThere(() => readFileSync(path, 'utf8')) ?? null;
  }

  /** The size up to which a project's files are saved. */
  private limitOf(record: ProjectRecord): number {
    return record.limitLifted ? Number.POSITIVE_INFINITY : this.sizeLimit;
  }

  private noticesPath(): string {
    return join(this.stateDir, PROJECTS.NOTICES_FILE);
  }

  private readNotices(): ProjectNotice[] {
    const path = this.noticesPath();
    return existsSync(path) ? (JSON.parse(readFileSync(path, 'utf8')) as ProjectNotice[]) : [];
  }

  /** Keep a notice for the worker, when there is something to tell. */
  private addNotice(notice: ProjectNotice): void {
    if (!notice.createdUntil && !notice.askLimit && !notice.secrets) return;
    this.writeFile(this.noticesPath(), [...this.readNotices(), notice]);
  }

  private folders(): string[] {
    if (!existsSync(this.root)) return [];
    return readdirSync(this.root, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && !entry.name.startsWith('.'))
      .map((entry) => entry.name)
      .sort();
  }

  /** The state of folders removed here: a new folder of that name is another project. */
  private forgetGone(): void {
    if (!existsSync(this.stateDir)) return;
    const folders = new Set(this.folders());
    for (const file of readdirSync(this.stateDir).filter((name) => name.endsWith('.json')))
      if (!folders.has(file.slice(0, -'.json'.length)))
        rmSync(join(this.stateDir, file), { force: true });
  }

  private statePath(folder: string): string {
    return join(this.stateDir, `${folder}.json`);
  }

  private readState(folder: string): OpenProject | null {
    const path = this.statePath(folder);
    return existsSync(path) ? (JSON.parse(readFileSync(path, 'utf8')) as OpenProject) : null;
  }

  private writeState(folder: string, state: OpenProject): void {
    this.writeFile(this.statePath(folder), state);
  }

  /** A file of the state folder, whole or not at all. */
  private writeFile(path: string, value: unknown): void {
    mkdirSync(this.stateDir, { recursive: true });
    writeFileSync(`${path}.tmp`, JSON.stringify(value));
    renameSync(`${path}.tmp`, path);
  }
}

/** `video` for its folder's project, the project's own name when the folder's was taken (`video-2`). */
const shownName = (folder: string, name: string): string =>
  name === projectName(folder) ? folder : name;

/** What `read` finds, or undefined when it is gone meanwhile. */
function ifThere<T>(read: () => T): T | undefined {
  try {
    return read();
  } catch (error) {
    if (!['ENOENT', 'ENOTDIR'].includes(String((error as NodeJS.ErrnoException).code))) throw error;
    return undefined;
  }
}

/** Changes when a file's content was written again or replaced. */
const stampOf = ({ size, mtimeMs }: ProjectFile): string => `${size}:${mtimeMs}`;

const stampsOf = (files: ProjectFile[]): Record<string, string> =>
  Object.fromEntries(files.map((file) => [file.path, stampOf(file)]));

/** Changes when a file saved or its mode changes, a secret-looking one comes or goes, or the owner lifts the size limit. */
function signatureOf(files: ProjectFile[], secrets: string[], record: ProjectRecord): string {
  const hash = createHash('sha256').update(record.limitLifted ? 'all\0' : '\0');
  for (const file of files) hash.update(`${file.path}\0${stampOf(file)}\0${file.executable}\0`);
  return hash.update(secrets.join('\0')).digest('hex');
}
