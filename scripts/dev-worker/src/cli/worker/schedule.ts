/**
 * The series commands of `schedule` (schedule.sh hands them here): add (a draft series), list, skip, unskip, pause,
 * resume, update. Usage: node /opt/dev-worker/dist/cli/schedule.js <command> …; the answer (for Claude) on stdout, a
 * refusal as `schedule: <reason>` on stderr with exit code 1.
 * Env: STATE_BUCKET, AWS_REGION.
 */
import { AwsClients } from '../../clients/aws/AwsClients';
import { StateStore } from '../../clients/aws/StateStore';
import { createCoreContainer } from '../../di/container-config';
import { ScheduleCommand } from '../../services/schedule/ScheduleCommand';
import { ScheduledTaskStore } from '../../services/schedule/ScheduledTaskStore';

const container = createCoreContainer(process.env);
for (const service of [AwsClients, StateStore, ScheduledTaskStore, ScheduleCommand]) {
  container.bind(service).toSelf();
}
try {
  console.log(await container.get<ScheduleCommand>(ScheduleCommand).run(process.argv.slice(2)));
} catch (error) {
  console.error(`schedule: ${(error as Error).message}`);
  process.exitCode = 1;
}
