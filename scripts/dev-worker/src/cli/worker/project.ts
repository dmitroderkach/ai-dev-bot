/**
 * The owner's side projects (docs/DEV_WORKER.md, "Side projects"): `project …` (project.sh runs this under its lock).
 * Usage: node /opt/dev-worker/dist/cli/project.js <command> …; the answer (for Claude, or JSON for the worker) on
 * stdout, a refusal as `project: <reason>` on stderr with exit code 1.
 * Env: STATE_BUCKET, AWS_REGION, PROJECTS_DIR.
 */
import { AwsClients } from '../../clients/aws/AwsClients';
import { LocalAwsCli } from '../../clients/aws/LocalAwsCli';
import { AWS_CLI, S3TreeSync } from '../../clients/aws/S3TreeSync';
import { StateStore } from '../../clients/aws/StateStore';
import { LogSink } from '../../core/LogSink';
import { createCoreContainer } from '../../di/container-config';
import { ProjectCommand } from '../../services/projects/ProjectCommand';
import { ProjectFolders } from '../../services/projects/ProjectFolders';
import { ProjectStore } from '../../services/projects/ProjectStore';

const container = createCoreContainer(process.env);
for (const service of [
  AwsClients,
  StateStore,
  S3TreeSync,
  ProjectStore,
  ProjectFolders,
  ProjectCommand,
]) {
  container.bind(service).toSelf();
}
container.bind(AWS_CLI).to(LocalAwsCli);
// The answer alone goes to stdout (the worker parses it), log lines to stderr
const stderrSink: LogSink = { write: (line) => void process.stderr.write(`${line}\n`) };
container.bind(LogSink).toInstance(stderrSink);
try {
  console.log(await container.get<ProjectCommand>(ProjectCommand).run(process.argv.slice(2)));
} catch (error) {
  console.error(`project: ${(error as Error).message}`);
  process.exitCode = 1;
}
