/**
 * Preloaded into the process under test (`node --import golden/fakes/preload.mjs …`): the SDK fakes (loader.mjs) and
 * fetch fakes for the Bot API, GitHub and Google. Everything is recorded (record.mjs); nothing leaves the machine.
 */
import { register } from 'node:module';
import { installFetchFake } from './fetch.mjs';

register('./loader.mjs', import.meta.url);
installFetchFake();
