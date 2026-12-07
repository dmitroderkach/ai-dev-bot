// .mjs, not TypeScript: Node loads it through NODE_OPTIONS (--import) into the lane process under test, before any TS tooling.
/**
 * Preloaded into the process under test (`node --import tests/fakes/preload.mjs …`): the scenario's pinned clock
 * (clock.mjs), the SDK fakes (loader.mjs) and
 * fetch fakes for the Bot API, GitHub, Google, the geocoder and Transcribe's transcript files, child processes tracked (processes.mjs). Everything is recorded (record.mjs); nothing leaves the machine.
 */
import { register } from 'node:module';
import { installClock } from './clock.mjs';
import { installFetchFake } from './fetch.mjs';
import { installProcessTracking } from './processes.mjs';

installClock();
register('./loader.mjs', import.meta.url);
installFetchFake();
installProcessTracking();
