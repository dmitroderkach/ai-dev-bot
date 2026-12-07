/**
 * The layer rule of the dev worker (eslint/dev-worker-layers.js) catches what it should: each case lints an import
 * written into a file of src/ (the text is linted as if it were that file; nothing is written to disk). Run by
 * `npm run lint` (CI job lint): node --test eslint/dev-worker-layers.test.js
 */
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'node:test';
import { ESLint } from 'eslint';
import tseslint from 'typescript-eslint';
import devWorkerLayers from './dev-worker-layers.js';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const SRC = 'scripts/dev-worker/src';

// Only the layer rule, without the type-aware rules (they need the file in the TypeScript project)
const eslint = new ESLint({
  cwd: ROOT,
  overrideConfigFile: true,
  overrideConfig: [
    { files: ['**/*.ts'], languageOptions: { parser: tseslint.parser } },
    ...devWorkerLayers,
  ],
});

/** The messages of the layer rules for `code` linted as the file `file` (relative to src/). */
async function layerErrors(file, code) {
  const [result] = await eslint.lintText(code, { filePath: `${ROOT}${SRC}/${file}` });
  return result.messages
    .filter((message) => message.ruleId?.startsWith('boundaries/'))
    .map((message) => message.message);
}

async function assertCaught(file, code) {
  const errors = await layerErrors(file, code);
  assert.equal(
    errors.length,
    1,
    `expected one layer error in ${file}, got: ${JSON.stringify(errors)}`
  );
}

async function assertAllowed(file, code) {
  assert.deepEqual(await layerErrors(file, code), [], `expected no layer error in ${file}`);
}

describe('dev worker layers: violations are caught', () => {
  it('an upward import (core imports a client)', () =>
    assertCaught(
      'core/Clock.ts',
      "import { TelegramClient } from '../clients/telegram/TelegramClient';\n"
    ));

  it('an upward import (clients import a service)', () =>
    assertCaught('clients/github/GhCli.ts', "import { Chat } from '../../services/chat/Chat';\n"));

  it('an upward import (services import a command)', () =>
    assertCaught(
      'services/chat/Chat.ts',
      "import { CompactCommand } from '../../commands/CompactCommand';\n"
    ));

  it('an upward import (commands import a lane)', () =>
    assertCaught(
      'commands/CompactCommand.ts',
      "import { WorkerLane } from '../lanes/worker/WorkerLane';\n"
    ));

  it('a lane imports the other lane', () =>
    assertCaught(
      'lanes/worker/chat/WorkerChat.ts',
      "import { FastLane } from '../../fast-lane/FastLane';\n"
    ));

  it('a shared folder imports a layer (utils imports core)', () =>
    assertCaught('utils/telegram/TextClip.ts', "import { Clock } from '../../core/Clock';\n"));

  it('the container outside a composition root', () =>
    assertCaught(
      'lanes/worker/chat/WorkerChat.ts',
      "import { createCoreContainer } from '../../../di/container-config';\n"
    ));

  it('a test builds the real container', () =>
    assertCaught(
      'services/chat/__tests__/Chat.test.ts',
      "import { Container } from '../../../di/container';\nnew Container();\n"
    ));

  it('production code uses test-utils', () =>
    assertCaught(
      'services/chat/Chat.ts',
      "import { MemoryS3 } from '../../test-utils/MemoryS3';\n"
    ));

  it('src imports the integration tests', () =>
    assertCaught('services/chat/Chat.ts', "import { harness } from '../../../tests/harness';\n"));

  it('a file outside every known folder', async () => {
    const errors = await layerErrors('newfolder/Thing.ts', 'export const THING = 1;\n');
    assert.equal(errors.length, 1, JSON.stringify(errors));
  });

  it('a lane domain imports the other lane (lanes/<lane>/<domain>/)', () =>
    assertCaught(
      'lanes/fast-lane/session/FastLaneSession.ts',
      "import { TurnTracker } from '../../worker/turns/TurnTracker';\n"
    ));

  it('a client domain imports a service domain', () =>
    assertCaught(
      'clients/aws/StateStore.ts',
      "import { PinnedStatus } from '../../services/chat/PinnedStatus';\n"
    ));

  it('the container in a lane domain (not a composition root)', () =>
    assertCaught(
      'lanes/fast-lane/tools/FastLaneTools.ts',
      "import { createCoreContainer } from '../../../di/container-config';\n"
    ));

  it('the designed exception covers only its own file (another CLI imports a lane)', () =>
    assertCaught(
      'cli/worker/schedule.ts',
      "import { FastLane } from '../../lanes/fast-lane/FastLane';\n"
    ));
});

describe('dev worker layers: the allowed directions pass', () => {
  it('a lane imports every layer below, the shared folders and the decorators', () =>
    assertAllowed(
      'lanes/worker/chat/WorkerChat.ts',
      [
        "import { Clock } from '../../../core/Clock';",
        "import { GhCli } from '../../../clients/github/GhCli';",
        "import { Chat } from '../../../services/chat/Chat';",
        "import { CompactCommand } from '../../../commands/CompactCommand';",
        "import { clipText } from '../../../utils/telegram/TextClip';",
        "import { TELEGRAM } from '../../../constants/telegram';",
        "import { AppError } from '../../../errors/AppError';",
        "import { injectable } from '../../../di/decorators';",
        "import { WorkerPaths } from '../session/WorkerPaths';",
        "import { z } from 'zod';",
        '',
      ].join('\n')
    ));

  it('a CLI in a group is a composition root, and the designed exception holds', () =>
    assertAllowed(
      'cli/claude-update/fast-lane-smoke.ts',
      [
        "import { createCoreContainer } from '../../di/container-config';",
        "import { FastLane } from '../../lanes/fast-lane/FastLane';",
        "import { MemoryS3 } from '../../test-utils/MemoryS3';",
        '',
      ].join('\n')
    ));

  it('a shared domain imports another shared domain', () =>
    assertAllowed(
      'utils/schedule/ScheduledText.ts',
      "import { clipText } from '../telegram/TextClip';\nimport { AppError } from '../../errors/AppError';\n"
    ));

  it('a composition root uses the container', () =>
    assertAllowed(
      'lanes/worker/container.ts',
      "import { createCoreContainer } from '../../di/container-config';\n"
    ));

  it('a test names the container type and uses test-utils', () =>
    assertAllowed(
      'services/chat/__tests__/Chat.test.ts',
      [
        "import type { Container } from '../../../di/container';",
        "import { createTestContainer } from '../../../test-utils';",
        '',
      ].join('\n')
    ));
});
