import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { inject, injectable } from '../../../di/decorators';
import { S3TreeSync } from '../../../clients/aws/S3TreeSync';
import { StateStore } from '../../../clients/aws/StateStore';
import { LoggerFactory } from '../../../core/LoggerFactory';
import type { Logger } from '../../../core/Logger';
import {
  WORKER,
  WORKER_KEYS,
  WORKSPACE_EXCLUDES,
  WORKSPACE_EXCLUDES_ANYWHERE,
} from '../../../constants/worker';
import { ShellCommandError } from '../../../errors/ShellCommandError';
import { PinnedStatus } from '../../../services/chat/PinnedStatus';
import { IsolationRunner } from '../isolation/IsolationRunner';
import { SideProjects } from './SideProjects';
import { WorkerPaths } from './WorkerPaths';
import { WorkerState, type WorkerMeta } from './WorkerState';

const MS_PER_SECOND = 1000;

/**
 * The session across runs (docs/DEV_WORKER.md, "State"): the working copy (an archive), Claude Code's projects
 * (transcripts kept for good under transcripts/, subagents and tool results under claude/projects/, each project's
 * memory under memory/), the plans, and meta.json. Everything in Claude's home is packed, uploaded and downloaded by
 * Claude's user; meta.json is the worker's own. Saves run one after another.
 */
@injectable()
export class SessionPersistence {
  private readonly logger: Logger;
  private saving: Promise<void> = Promise.resolve();

  constructor(
    @inject(WorkerState) private readonly state: WorkerState,
    @inject(WorkerPaths) private readonly paths: WorkerPaths,
    @inject(IsolationRunner) private readonly isolation: IsolationRunner,
    @inject(S3TreeSync) private readonly tree: S3TreeSync,
    @inject(StateStore) private readonly store: StateStore,
    @inject(SideProjects) private readonly projects: SideProjects,
    @inject(PinnedStatus) private readonly pinned: PinnedStatus,
    @inject(LoggerFactory) loggerFactory: LoggerFactory
  ) {
    this.logger = loggerFactory.create('SessionPersistence');
  }

  /** Restore meta.json, the working copy, Claude Code's state and the plans; true workspace = it came from S3. */
  public async restore(): Promise<{ workspace: boolean }> {
    const started = Date.now();
    const timings: Record<string, string> = {};
    const timed = async <T>(name: string, part: () => Promise<T>): Promise<T> => {
      const t = Date.now();
      const result = await part();
      timings[name] = ((Date.now() - t) / MS_PER_SECOND).toFixed(1);
      return result;
    };
    this.state.meta = await this.store.getJson<WorkerMeta>(WORKER_KEYS.META);
    // Independent parts in parallel: the working copy (then its packages), Claude Code's state, the plans, the index of
    // side projects
    const [workspace] = await Promise.all([
      timed('workspace', () => this.restoreWorkspace()),
      timed('claude', () => this.restoreClaudeState()),
      timed('plans', () => this.restorePlans()),
      // Only their records: a side project's files are downloaded when Claude opens it
      timed('projects', () => this.projects.load()),
    ]);
    const parts = Object.entries(timings)
      .map(([name, seconds]) => `${name} ${seconds}s`)
      .join(', ');
    this.logger.info(
      `restored: session=${this.state.meta?.sessionId ?? 'none'} workspace=${workspace} in ${((Date.now() - started) / MS_PER_SECOND).toFixed(1)}s (${parts})`
    );
    return { workspace };
  }

  /** The working copy from S3 (or a fresh clone), fetched, with its packages installed. */
  private async restoreWorkspace(): Promise<boolean> {
    const { repoDir, claudeTmp, workspaceArchive, repo } = this.paths;
    let workspace = false;
    if (await this.store.exists(WORKER_KEYS.WORKSPACE)) {
      // Downloaded and unpacked by Claude's user into its own home
      await this.isolation.claudeSh('mkdir', ['-p', repoDir, claudeTmp]);
      await this.tree.downloadFile(WORKER_KEYS.WORKSPACE, workspaceArchive);
      await this.isolation.claudeSh('tar', ['xzf', workspaceArchive, '-C', repoDir]);
      workspace = true;
    }
    if (!existsSync(join(repoDir, '.git'))) {
      await this.isolation.claudeSh('git', ['clone', `https://github.com/${repo}.git`, repoDir]);
    }
    // As Claude's user: the working copy's .git/config, hooks and package scripts never run with the worker's rights
    await Promise.all([
      this.isolation.claudeSh('git', ['-C', repoDir, 'fetch', '--prune', 'origin']),
      this.isolation.claudeSh('npm', ['ci', '--no-audit', '--no-fund'], { cwd: repoDir }),
    ]);
    return workspace;
  }

  /** Claude Code's projects: the session transcript, subagents and tool results, and each project's memory. */
  private async restoreClaudeState(): Promise<void> {
    const { projectsDir } = this.paths;
    await this.isolation.claudeSh('mkdir', ['-p', projectsDir]);
    const sessionId = this.state.meta?.sessionId ?? null;
    const [transcriptKeys, memoryKeys] = await Promise.all([
      sessionId ? this.store.list(WORKER_KEYS.TRANSCRIPTS_PREFIX) : Promise.resolve([]),
      this.store.list(WORKER_KEYS.MEMORY_PREFIX),
    ]);
    const transcriptKey = sessionId
      ? (transcriptKeys.find((key) => key.endsWith(`/${sessionId}.jsonl`)) ?? null)
      : null;
    // The session's copy under claude/projects/ is not needed once it is under transcripts/
    const legacy = transcriptKey ? ['--exclude', `*/${sessionId}.jsonl`] : [];
    // A project with memory under memory/ takes it only from there (the old copy is no longer updated)
    const memoryProjects = new Set(memoryKeys.map((key) => key.split('/')[1]).filter(Boolean));
    // `--exclude=…`: project names start with "-", which the CLI would read as an option
    const oldMemory = [...memoryProjects].map((project) => `--exclude=${project}/memory/*`);
    await Promise.all([
      this.tree.download(WORKER_KEYS.PROJECTS_PREFIX, projectsDir, ...legacy, ...oldMemory),
      (async () => {
        if (!transcriptKey) return;
        const dir = join(projectsDir, transcriptKey.split('/')[1]);
        await this.isolation.claudeSh('mkdir', ['-p', dir]);
        await this.tree.downloadFile(transcriptKey, join(dir, `${sessionId}.jsonl`));
      })(),
      ...[...memoryProjects].map((project) =>
        this.tree.download(
          `${WORKER_KEYS.MEMORY_PREFIX}${project}/`,
          join(projectsDir, project, 'memory')
        )
      ),
    ]);
    this.state.memoryRestored = true;
  }

  /** Saved plans of plan mode. */
  private async restorePlans(): Promise<void> {
    const { plansDir } = this.paths;
    await this.isolation.claudeSh('mkdir', ['-p', plansDir]);
    await this.tree.download(WORKER_KEYS.PLANS_PREFIX, plansDir);
    this.state.plansRestored = true;
  }

  /** Save now, after the saves before it; the side projects follow on their own (a large one holds no save). */
  public save(): Promise<void> {
    const run = this.saving.then(() => this.saveNow());
    this.saving = run.then(
      () => this.projects.schedule(),
      () => this.projects.schedule()
    );
    return run;
  }

  /**
   * Pack the working copy (as Claude's user). tar is not a snapshot: a file that changes while it reads it can go in
   * half-written; GNU tar then exits 1. Tried again after a pause; true only for an archive nothing changed in.
   */
  private async archiveWorkspace(excludes: string[]): Promise<boolean> {
    for (let attempt = 1; attempt <= WORKER.WORKSPACE_ARCHIVE_ATTEMPTS; attempt++) {
      try {
        await this.isolation.claudeSh('tar', [
          'czf',
          this.paths.workspaceArchive,
          ...excludes,
          '-C',
          this.paths.repoDir,
          '.',
        ]);
        return true;
      } catch (error) {
        if (!(error instanceof ShellCommandError) || error.exitCode !== 1) throw error;
        this.logger.warn(
          `workspace changed while archived (attempt ${attempt}/${WORKER.WORKSPACE_ARCHIVE_ATTEMPTS}): ${error.stderr.slice(
            0,
            WORKER.ERROR_SHORT
          )}`
        );
        if (attempt < WORKER.WORKSPACE_ARCHIVE_ATTEMPTS) {
          await new Promise((resolve) => setTimeout(resolve, WORKER.WORKSPACE_ARCHIVE_RETRY_MS));
        }
      }
    }
    return false;
  }

  /** Upload each project's memory to memory/ (files removed locally are removed there too, once restored). */
  private async saveMemory(): Promise<void> {
    const { projectsDir } = this.paths;
    if (!existsSync(projectsDir)) return;
    for (const project of readdirSync(projectsDir)) {
      const dir = join(projectsDir, project, 'memory');
      if (!existsSync(dir)) continue;
      await this.tree.upload(dir, `${WORKER_KEYS.MEMORY_PREFIX}${project}/`, {
        deleteMissing: this.state.memoryRestored,
      });
    }
  }

  private async saveNow(): Promise<void> {
    const { claudeTmp, workspaceArchive, projectsDir, plansDir } = this.paths;
    const excludes = [
      ...WORKSPACE_EXCLUDES.flatMap((path) => ['--exclude', `./${path}`]),
      ...WORKSPACE_EXCLUDES_ANYWHERE.flatMap((name) => ['--exclude', name]),
    ];
    // Packed and uploaded by Claude's user: the worker never reads Claude's files for it
    await this.isolation.claudeSh('mkdir', ['-p', claudeTmp]);
    // Only a consistent working copy goes to S3; otherwise the previous one stays and the rest of the save goes on
    if (await this.archiveWorkspace(excludes)) {
      await this.tree.uploadFile(workspaceArchive, WORKER_KEYS.WORKSPACE);
    } else {
      this.logger.warn(
        'workspace kept changing while archived: not uploaded, the previous copy in S3 stays'
      );
    }
    // Transcripts' companions (subagents, tool results) of all projects; transcripts and memory below
    await this.tree.upload(projectsDir, WORKER_KEYS.PROJECTS_PREFIX, {
      // Session transcripts (`<project>/<id>.jsonl`, the only files one level down) go to transcripts/ below
      filters: ['--exclude', '*.jsonl', '--include', '*/*/*', '--exclude', '*/memory/*'],
    });
    await this.tree.upload(projectsDir, WORKER_KEYS.TRANSCRIPTS_PREFIX, {
      filters: ['--exclude', '*', '--include', '*.jsonl', '--exclude', '*/*/*'],
    });
    await this.saveMemory();
    // Plans edited, renamed or deleted by hand go up like memory
    if (existsSync(plansDir))
      await this.tree.upload(plansDir, WORKER_KEYS.PLANS_PREFIX, {
        deleteMissing: this.state.plansRestored,
      });
    const meta = this.state.patchMeta({
      sessionId: this.state.meta?.sessionId ?? null,
      savedAt: new Date().toISOString(),
    });
    await this.store.put(WORKER_KEYS.META, JSON.stringify(meta));
    this.logger.info(`saved: session=${meta.sessionId}`);
    this.pinned.scheduleUpdate();
  }
}
