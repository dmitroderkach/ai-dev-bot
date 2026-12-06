// .mjs, not TypeScript: imported by preload.mjs into the lane process under test (plain node, no TS loader).
/**
 * Integration tests (tests/README.md): every child process the lane starts (the fake aws CLI, git, tar, gh) is recorded
 * when it starts and when it ends (`process-start` / `process-end`, left out of the record). The harness's settle waits
 * until none runs, so a quiet stretch while a child works (a save's aws calls write nothing for a while) does not count
 * as the process being done.
 */
import { ChildProcess } from 'node:child_process';
import { record } from './record.mjs';

let started = 0;

export function installProcessTracking() {
  const spawn = ChildProcess.prototype.spawn;
  ChildProcess.prototype.spawn = function trackedSpawn(options) {
    const id = `${process.pid}-${++started}`;
    record('process-start', { id, file: options?.file });
    let ended = false;
    const end = () => {
      if (ended) return;
      ended = true;
      record('process-end', { id });
    };
    this.once('close', end);
    this.once('error', end);
    try {
      return spawn.call(this, options);
    } catch (error) {
      end();
      throw error;
    }
  };
}
