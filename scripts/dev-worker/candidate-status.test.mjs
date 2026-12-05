/** Unit tests of the pinned status in candidate mode (modules/stack/candidate.tf): `node --test`. */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { renderStatus } from './status.mjs';

const TAG = 'dev-worker-refactor-v1-20261205202735';
const MODES = {};

function lines(record) {
  const text = renderStatus(record, { modes: MODES });
  const [summary, , workerLine, fastLine] = text.split('\n');
  return { summary, workerLine, fastLine };
}

test('a running candidate worker: 🧪 in the summary and its tag on the worker line', () => {
  const { summary, workerLine, fastLine } = lines({
    worker: { state: 'running', model: 'opus', candidate: TAG },
    fastLane: { model: 'sonnet' },
  });
  assert.ok(summary.startsWith('🧪🟢'));
  assert.ok(workerLine.endsWith(`· 🧪 ${TAG}`));
  assert.ok(!fastLine.includes('🧪'));
});

test('the candidate fast lane: 🧪 in the summary and on its line, also while the worker sleeps', () => {
  const { summary, workerLine, fastLine } = lines({
    worker: { state: 'stopped', model: 'opus' },
    fastLane: { model: 'sonnet', candidate: true },
  });
  assert.ok(summary.startsWith('🧪💤'));
  assert.ok(fastLine.endsWith('· 🧪 кандидат'));
  assert.ok(!workerLine.includes('🧪'));
});

test('a stopped worker keeps its last section: its old candidate tag is not shown', () => {
  const { summary, workerLine } = lines({
    worker: { state: 'stopped', model: 'opus', candidate: TAG },
    fastLane: { model: 'sonnet' },
  });
  assert.ok(summary.startsWith('💤'));
  assert.ok(!workerLine.includes('🧪'));
});

test('no candidate: the status is as before', () => {
  const record = {
    worker: { state: 'busy', model: 'opus', task: 'x' },
    fastLane: { model: 'sonnet' },
  };
  const text = renderStatus(record, { modes: MODES });
  assert.ok(!text.includes('🧪'));
  assert.ok(text.startsWith('🔵'));
});
