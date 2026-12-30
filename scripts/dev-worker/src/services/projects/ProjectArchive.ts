import { inject, injectable } from '../../di/decorators';
import { StateStore } from '../../clients/aws/StateStore';
import { PROJECTS } from '../../constants/projects';
import type { ProjectRecord } from '../../types/projects';
import { AppRuntimeError } from '../../errors/AppRuntimeError';
import { Limiter } from '../../utils/Limiter';
import { projectFilesPrefix } from '../../utils/projects/ProjectRecords';
import { zip } from '../../utils/Zip';

/** The saved files of a side project as one ZIP archive (in memory: up to PROJECTS.ARCHIVE_MAX_BYTES of files). */
@injectable()
export class ProjectArchive {
  constructor(@inject(StateStore) private readonly store: StateStore) {}

  /** The archive, with everything in a folder of the project's name; null: no files saved yet. */
  public async make({ name, executable }: ProjectRecord): Promise<Buffer | null> {
    const prefix = projectFilesPrefix(name);
    const keys = await this.store.list(prefix);
    if (!keys.length) return null;
    const limiter = new Limiter(PROJECTS.ARCHIVE_DOWNLOADS);
    const runnable = new Set(executable);
    // The record's size leaves out files held back that an earlier save still has in the bucket
    let bytes = 0;
    const entries = await Promise.all(
      keys.map((key) =>
        limiter.run(async () => {
          const path = key.slice(prefix.length);
          // A file saved over meanwhile is taken as it is now; one deleted meanwhile is left out
          const content = await this.store.getBytes(key);
          bytes += content?.length ?? 0;
          if (bytes > PROJECTS.ARCHIVE_MAX_BYTES)
            throw new AppRuntimeError(`project ${name}: over the archive's limit`);
          return content && { name: `${name}/${path}`, content, executable: runnable.has(path) };
        })
      )
    );
    return zip(entries.filter((entry) => entry !== null));
  }
}
