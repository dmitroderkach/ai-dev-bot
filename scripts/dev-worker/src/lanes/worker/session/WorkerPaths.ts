import { join } from 'node:path';
import { inject, injectable } from '../../../di/decorators';
import { Config } from '../../../core/Config';
import { projectConfig } from '../../../utils/Project';
import { claudeHome } from '../../../utils/Isolation';

/**
 * Where the worker keeps things in Claude's home (docs/DEV_WORKER.md): the working copy, Claude Code's state, plans,
 * inbox / outbox, the on-call artifacts. With CLAUDE_USER the home belongs to that user and is data for the worker,
 * never code: git, npm, tar and its S3 syncs run as CLAUDE_USER (IsolationRunner).
 */
@injectable()
export class WorkerPaths {
  public readonly home: string;
  public readonly repo: string;
  /** The project's on-call workflow; empty: no daily on-call, no reports to look for. */
  public readonly oncallWorkflow: string;
  public readonly repoDir: string;
  public readonly projectsDir: string;
  /** Claude's scratch directory (the workspace archive): in its home, outside the working copy. */
  public readonly claudeTmp: string;
  public readonly workspaceArchive: string;
  /** Claude Code writes the plan of plan mode here (when ExitPlanMode's input has no `plan`). */
  public readonly claudePlansDir: string;
  /** Local copy of the saved plans (synced from S3 on start, listed in the system prompt of every session). */
  public readonly plansDir: string;
  /** Photos and files from the chat, for Claude's Read tool (outside the repository). */
  public readonly inboxDir: string;
  /** Files Claude puts here are sent to the chat after its answer, then moved to outboxSentDir. */
  public readonly outboxDir: string;
  public readonly outboxSentDir: string;
  public readonly oncallDir: string;
  public readonly bucket: string;
  public readonly region: string;

  constructor(@inject(Config) config: Config) {
    const project = projectConfig();
    this.home = claudeHome();
    this.repo = project.repo;
    this.oncallWorkflow = project.oncallWorkflow;
    this.repoDir = join(this.home, project.repoName);
    this.projectsDir = join(this.home, '.claude', 'projects');
    this.claudeTmp = join(this.home, '.cache', 'dev-worker');
    this.workspaceArchive = join(this.claudeTmp, 'workspace.tar.gz');
    this.claudePlansDir = join(this.home, '.claude', 'plans');
    this.plansDir = join(this.home, 'plans');
    this.inboxDir = join(this.home, 'inbox');
    this.outboxDir = join(this.home, 'outbox');
    this.outboxSentDir = join(this.outboxDir, 'sent');
    this.oncallDir = join(this.home, 'oncall');
    this.bucket = config.string('STATE_BUCKET', '');
    this.region = config.string('AWS_REGION', 'eu-central-1');
  }
}
