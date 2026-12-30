/** `draft`: kept for a week after its last change; `kept`: for good; `deleted`: restorable for a month. */
export type ProjectState = 'draft' | 'kept' | 'deleted';

/** Files a save left out because the project is over the size limit. */
export interface HeldBack {
  /** The limit they did not fit into. */
  limit: number;
  files: number;
  bytes: number;
  /** The largest top-level folders (or files) among them, largest first. */
  largest: { name: string; bytes: number }[];
}

/**
 * A side project of the owner (state bucket, PROJECTS.INDEX_PREFIX `<name>.json`): what `/projects`, the prompts'
 * index and `project` show without downloading it. Its files are under PROJECTS.FILES_PREFIX `<name>/`.
 */
export interface ProjectRecord {
  name: string;
  /** The first heading of its PROJECT.md (its name without one). */
  title: string;
  /** The first paragraph of its PROJECT.md. */
  description: string;
  /** It has a PROJECT.md (how to restore it, where it stopped). */
  documented: boolean;
  state: ProjectState;
  createdAt: string;
  /** The last change saved, or the last time it was opened. */
  updatedAt: string;
  /** A draft: when it is deleted, unless it changes or is opened. */
  expiresAt?: string;
  /** Deleted: when, and what a restore makes of it again. */
  deletedAt?: string;
  restoreTo?: 'draft' | 'kept';
  /** The files saved. */
  files: number;
  bytes: number;
  /** Files with the execute bit (S3 keeps no modes). */
  executable: string[];
  heldBack?: HeldBack;
  /** The owner was asked about the files held back. */
  limitAsked?: boolean;
  /** The owner lets it grow past the size limit. */
  limitLifted?: boolean;
  /** Files left out because they look like secrets. */
  secrets?: string[];
}

/** What a sync did with one folder of ~/projects (`project sync`). */
export interface ProjectSyncResult {
  /** The folder's name under ~/projects. */
  folder: string;
  /** The project's name in the bucket (another one when that name was taken). */
  name: string;
  /**
   * `created`: a new draft; `saved`: changes uploaded; `unchanged`; `empty`; `deleted`: the owner deleted it, so it is
   * not saved any more; `failed`.
   */
  status: 'created' | 'saved' | 'unchanged' | 'empty' | 'deleted' | 'failed';
  error?: string;
}

/**
 * What the owner is told once about a project's save. Kept in ~/projects/.state until the worker takes it: the save may
 * have been Claude's own `project sync`, whose answer never reaches the chat.
 */
export interface ProjectNotice {
  folder: string;
  name: string;
  title: string;
  /** A new draft: until when it is kept. */
  createdUntil?: string;
  /** Over the size limit: the owner is asked (once per project). */
  askLimit?: HeldBack;
  /** Files left out now because they look like secrets. */
  secrets?: string[];
}

/** The answer of `project sync --json`, for the worker. */
export interface ProjectSyncReport {
  results: ProjectSyncResult[];
  notices: ProjectNotice[];
}
