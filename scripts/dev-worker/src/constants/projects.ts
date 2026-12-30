const DAY_MS = 24 * 60 * 60 * 1000;
const MEGABYTE = 1024 * 1024;

/** Side projects of the owner (docs/DEV_WORKER.md, "Side projects"). */
export const PROJECTS = {
  /** One small record per project (ProjectRecord): all a start reads. */
  INDEX_PREFIX: 'projects/index/',
  /** The files of each project, `<name>/<path>`: downloaded only by `project open`. */
  FILES_PREFIX: 'projects/files/',
  /** The folder in Claude's home, and in it the state of this run (what is open, uploads being prepared, the lock). */
  DIR: 'projects',
  STATE_DIR: '.state',
  /** In the state folder: what the chat is told at the worker's next save (ProjectNotice). */
  NOTICES_FILE: 'notices',
  /** What a later session needs to know of a project. */
  README: 'PROJECT.md',
  /** Names and paths of a project that are not saved, one a line. */
  IGNORE_FILE: '.projectignore',
  /** A draft is deleted this long after its last change or opening. */
  DRAFT_TTL_MS: 7 * DAY_MS,
  /** A deleted project (an expired draft too) can be restored for this long. */
  RESTORE_MS: 30 * DAY_MS,
  /** Above this size the owner is asked before the large files are saved (PROJECT_SIZE_LIMIT_BYTES overrides it in the integration tests). */
  SIZE_LIMIT_BYTES: 500 * MEGABYTE,
  /** Largest folders named in that question. */
  LARGEST_SHOWN: 3,
  NAME_MAX: 40,
  /** A taken name gets a number: at most this many tries. */
  NAME_ATTEMPTS: 50,
  TITLE_MAX: 80,
  DESCRIPTION_MAX: 240,
  EXECUTABLE_MAX: 1000,
  SECRETS_SHOWN: 10,
  /** PROJECT.md and .projectignore are read up to this size. */
  TEXT_MAX_BYTES: 256 * 1024,
  /** `/projects`: projects listed, and the size a project's archive is made up to (Telegram takes 50 MB). */
  LIST_MAX: 20,
  ARCHIVE_MAX_BYTES: 100 * MEGABYTE,
  ARCHIVE_DOWNLOADS: 8,
  /** The callback kind of `/projects`' buttons (`proj:<name>:<action>`), answered by the fast lane. */
  CALLBACK: 'proj',
  /** The worker's sync: the longest one. */
  SYNC_TIMEOUT_MS: 30 * 60 * 1000,
  /**
   * How long a stop waits for it, and never past this long after the stop began: ECS kills the task after 120 s, and the
   * last records and messages of the run come after it.
   */
  STOP_WAIT_MS: 30_000,
  STOP_UNTIL_MS: 85_000,
} as const;
