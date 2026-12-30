import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { mock } from 'vitest-mock-extended';
import { AwsClients } from '../../../../clients/aws/AwsClients';
import { AWS_CLI, S3TreeSync, type AwsCli } from '../../../../clients/aws/S3TreeSync';
import { StateStore } from '../../../../clients/aws/StateStore';
import { Config } from '../../../../core/Config';
import type { Container } from '../../../../di/container';
import { MemoryS3 } from '../../../../test-utils/MemoryS3';
import type { ProjectRecord } from '../../../../types/projects';
import { projectKey } from '../../../../utils/projects/ProjectRecords';
import { ProjectCommand } from '../../ProjectCommand';
import { ProjectFolders } from '../../ProjectFolders';
import { ProjectStore } from '../../ProjectStore';

const BUCKET = 'bucket';
const MS_PER_SECOND = 1000;

/** The plain files under a folder, their paths relative to it. */
export function filesUnder(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true, recursive: true })
    .filter((entry) => entry.isFile())
    .map((entry) => relative(dir, join(entry.parentPath, entry.name)))
    .sort();
}

/**
 * `aws s3 sync` over the in-memory bucket, with the real one's rules: a file is uploaded when it is missing there, its
 * size differs or its time is newer than the object's; `--delete`; a download gives a file the object's time.
 */
export class FakeAwsCli implements AwsCli {
  /** The commands run, for assertions. */
  public readonly calls: string[][] = [];
  /** Run once just before the next upload lists its folder (another process at that moment). */
  public beforeUpload?: () => void;
  /** The next calls that fail. */
  public failures = 0;
  /** The next download leaves these paths out and still ends well (the CLI's skipped files). */
  public skipped: string[] = [];
  private readonly times = new Map<string, number>();

  constructor(private readonly s3: MemoryS3) {}

  public async run(...args: string[]): Promise<string> {
    this.calls.push(args);
    if (this.failures > 0) {
      this.failures--;
      throw new Error('aws s3 sync: failed (exit 1)');
    }
    const [, , source, target] = args;
    if (source.startsWith('s3://')) this.download(this.key(source), target);
    else {
      this.beforeUpload?.();
      this.beforeUpload = undefined;
      await this.upload(source, this.key(target), args.includes('--delete'));
    }
    return '';
  }

  private key(uri: string): string {
    return uri.replace(`s3://${BUCKET}/`, '');
  }

  private async upload(dir: string, prefix: string, deletes: boolean): Promise<void> {
    const files = filesUnder(dir);
    for (const file of files) {
      const { size, mtimeMs } = statSync(join(dir, file));
      const key = `${prefix}${file}`;
      const current = this.s3.read(key);
      if (current?.length === size && mtimeMs <= (this.times.get(key) ?? 0)) continue;
      const text = readFileSync(join(dir, file), 'utf8');
      this.s3.objects.set(key, { text, etag: `"${key}-${mtimeMs}"` });
      this.times.set(key, Date.now());
    }
    if (!deletes) return;
    for (const key of this.s3.objects.keys())
      if (key.startsWith(prefix) && !files.includes(key.slice(prefix.length)))
        this.s3.objects.delete(key);
  }

  private download(prefix: string, dir: string): void {
    const skipped = this.skipped.splice(0);
    for (const [key, { text }] of this.s3.objects) {
      const path = key.slice(prefix.length);
      if (!key.startsWith(prefix) || skipped.includes(path)) continue;
      const file = join(dir, path);
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, text);
      const time = (this.times.get(key) ?? 0) / MS_PER_SECOND;
      utimesSync(file, time, time);
    }
  }
}

/** The side projects over an in-memory bucket and a real temporary ~/projects. */
export interface ProjectsFixture {
  s3: MemoryS3;
  cli: FakeAwsCli;
  /** ~/projects. */
  root: string;
  store: ProjectStore;
  /** The folders of a run (a new one: another worker on the same bucket, with an empty disk). */
  folders: ProjectFolders;
  command: ProjectCommand;
  /** Write a file under ~/projects. */
  write(path: string, text: string): void;
  /** The project's record in the bucket (null: none). */
  record(name: string): ProjectRecord | null;
  /** The paths of a project's files in the bucket. */
  saved(name: string): string[];
}

/** Bind and make the side projects' services; `s3`: the bucket of an earlier run. */
export function projectsFixture(
  container: Container,
  { s3 = new MemoryS3(), cli = new FakeAwsCli(s3), env = {} as Record<string, string> } = {}
): ProjectsFixture {
  const root = join(mkdtempSync(join(tmpdir(), 'projects-')), 'projects');
  const aws = mock<AwsClients>();
  aws.s3.mockReturnValue(s3 as never);
  container.bind(AwsClients).toInstance(aws);
  container
    .bind(Config)
    .toInstance(new Config({ STATE_BUCKET: BUCKET, PROJECTS_DIR: root, ...env }));
  container.bind(AWS_CLI).toInstance(cli);
  for (const service of [StateStore, S3TreeSync, ProjectStore, ProjectFolders, ProjectCommand])
    container.bind(service).toSelf();
  return {
    s3,
    cli,
    root,
    store: container.get(ProjectStore),
    folders: container.get(ProjectFolders),
    command: container.get(ProjectCommand),
    write: (path, text) => {
      mkdirSync(dirname(join(root, path)), { recursive: true });
      writeFileSync(join(root, path), text);
    },
    record: (name) => JSON.parse(s3.read(projectKey(name)) ?? 'null') as ProjectRecord | null,
    saved: (name) =>
      [...s3.objects.keys()]
        .filter((key) => key.startsWith(`projects/files/${name}/`))
        .map((key) => key.slice(`projects/files/${name}/`.length))
        .sort(),
  };
}

/** A project's record as saved (a draft of a small documented project unless told otherwise). */
export function projectRecord(patch: Partial<ProjectRecord> = {}): ProjectRecord {
  const now = Date.now();
  return {
    name: 'video',
    title: 'Milky Way video',
    description: 'A zoom from space to the street.',
    documented: true,
    state: 'draft',
    createdAt: new Date(now).toISOString(),
    updatedAt: new Date(now).toISOString(),
    expiresAt: new Date(now + 1).toISOString(),
    files: 2,
    bytes: 2048,
    executable: [],
    ...patch,
  };
}
