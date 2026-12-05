#!/usr/bin/env node
/**
 * The fast lane Lambda's entry point (modules/stack/fast_lane.tf image_config: node /opt/dev-worker/fast-lane.mjs):
 * the code is the bundled TypeScript (src/lanes/fast-lane/handler.ts → dist/lanes/fast-lane/handler.js), which starts
 * the Lambda runtime loop when it runs inside a Lambda. Kept under this name so the image and the function's entry
 * point never disagree, whichever of the two is updated first.
 */
export { handler } from './dist/lanes/fast-lane/handler.js';
