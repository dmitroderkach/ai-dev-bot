// .mjs, not TypeScript: the main module of the fast lane process under test (plain node with preload.mjs, no TS loader).
/**
 * One fast lane invocation for the integration tests: imports the fast lane module given as the first argument and
 * calls its Lambda handler with the event given as JSON (second argument); prints `INTEGRATION_RESULT <json>`.
 */
/** The function's timeout (modules/stack/fast_lane.tf). */
const LAMBDA_TIMEOUT_MS = 900_000;
const [entry, event] = process.argv.slice(2);
const lane = await import(entry);
const result = await lane.handler(JSON.parse(event ?? '{}'), {
  deadline: Date.now() + LAMBDA_TIMEOUT_MS,
});
console.log(`INTEGRATION_RESULT ${JSON.stringify(result ?? null)}`);
// The kept session (a Lambda would freeze it) ends with the process
process.exit(0);
