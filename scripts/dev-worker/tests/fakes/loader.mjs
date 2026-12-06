// .mjs, not TypeScript: a module resolution hook Node registers (preload.mjs) in the lane process under test, before any TS tooling.
/**
 * Module resolution hook of the integration tests: the external SDKs the dev worker imports resolve to the fakes in
 * this directory, so the process under test (the bundled TypeScript of dist/) runs unchanged against them.
 */
const FAKES = {
  '@anthropic-ai/claude-agent-sdk': './claude-agent-sdk.mjs',
  '@aws-sdk/client-s3': './client-s3.mjs',
  '@aws-sdk/client-sqs': './client-sqs.mjs',
  '@aws-sdk/client-lambda': './client-lambda.mjs',
  '@aws-sdk/client-secrets-manager': './client-secrets-manager.mjs',
  '@aws-sdk/client-transcribe': './client-transcribe.mjs',
};

// INTEGRATION_REAL_CLAUDE=1 (scripts/claude-update/worker-e2e.sh): the real Agent SDK and Claude, everything else faked
if (process.env.INTEGRATION_REAL_CLAUDE === '1') delete FAKES['@anthropic-ai/claude-agent-sdk'];

export async function resolve(specifier, context, next) {
  const fake = FAKES[specifier];
  if (fake) return { url: new URL(fake, import.meta.url).href, shortCircuit: true };
  return next(specifier, context);
}
