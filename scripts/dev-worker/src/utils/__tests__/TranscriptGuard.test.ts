import { test } from 'vitest';
import assert from 'node:assert/strict';
import {
  MODEL_OUTPUT_TOKENS_MAX,
  TIMEOUT_MAX_MS,
  degenerateTranscript,
  transcriptTimeoutMs,
  transcriptTokenBudget,
} from '../TranscriptGuard';

test('token budget: 10 per second + 256 from the duration, else the file size; the model limit at most', () => {
  assert.equal(transcriptTokenBudget({ seconds: 60 }), 60 * 10 + 256);
  assert.equal(transcriptTokenBudget({ seconds: 60, bytes: 10 }), 60 * 10 + 256);
  assert.equal(transcriptTokenBudget({ bytes: 150000 }), 100 * 10 + 256);
  assert.equal(transcriptTokenBudget({ seconds: 15 * 60 }), 900 * 10 + 256);
  assert.equal(transcriptTokenBudget({ seconds: 10 * 3600 }), MODEL_OUTPUT_TOKENS_MAX);
  assert.equal(transcriptTokenBudget({}), MODEL_OUTPUT_TOKENS_MAX);
});

test('timeout: 20 s + 1 s per 10 s of audio, 120 s at most', () => {
  assert.equal(transcriptTimeoutMs({ seconds: 5 }), 21000);
  assert.equal(transcriptTimeoutMs({ seconds: 60 }), 26000);
  assert.equal(transcriptTimeoutMs({ seconds: 15 * 60 }), 110000);
  assert.equal(transcriptTimeoutMs({ seconds: 3600 }), TIMEOUT_MAX_MS);
  assert.equal(transcriptTimeoutMs({ bytes: 15000 }), 21000);
  assert.equal(transcriptTimeoutMs({}), TIMEOUT_MAX_MS);
});

test('ordinary speech passes, with English terms and short repetitions', () => {
  for (const text of [
    'Окей, давай тоді змерджимо PR і запустимо Terraform plan, а потім перевіримо CI.',
    'Так, так, так, так, я зрозумів. Ну давай.',
    'Ну і знову воно застрягло, глянь логи CloudWatch для fast lane, будь ласка.',
    '',
  ]) {
    assert.equal(degenerateTranscript(text, 'STOP'), null, text);
  }
});

test('the output token bound is a failure', () => {
  assert.match(String(degenerateTranscript('Окей.', 'MAX_TOKENS')), /token bound/);
});

test('a runaway transcript with leaked reasoning and a repeated question is caught', () => {
  const loop = Array.from(
    { length: 200 },
    () => `"справжній дев'ятий" or "справжній дев'ять"?`
  ).join(' ');
  const bad =
    'нерозбірливо] порядок повідомлень це справжній дев\'ять. А, окей, окей. Ну то давай це виправим, я поняв."\n' +
    '    *   Wait, let\'s listen to the very beginning: "А-а... порядок повідомлень це справжній дев\'ять."\n' +
    `    *   Actually, ${loop}`;
  assert.ok(degenerateTranscript(bad, 'STOP'));
});

test('each signal on its own', () => {
  assert.match(
    String(
      degenerateTranscript(
        'Добре. Hmm, I need to think about what was actually meant here.',
        'STOP'
      )
    ),
    /meta-text/
  );
  assert.match(String(degenerateTranscript("Окей. Wait, let's check that.", 'STOP')), /meta-text/);
  const repeated = `${'ну давай це '.repeat(40)}і все`;
  assert.match(String(degenerateTranscript(repeated, 'STOP')), /repeated/);
});

test("the model's own words about the audio are meta-text", () => {
  for (const text of [
    "Here's the transcript: окей, давай змерджимо PR.",
    'Transcription: окей, давай змерджимо PR.',
    'Окей. Let me listen again to the end.',
    'The speaker means the release, not the tag.',
  ]) {
    assert.match(String(degenerateTranscript(text, 'STOP')), /meta-text/, text);
  }
});

test('English speech is no runaway in any chat language (the owner may speak either): only the other signals count', () => {
  for (const speech of [
    'Okay so please merge the pull request and then run the terraform plan for the stack again.',
    'I need to check what the fast lane did with my last message, so show me the logs from this morning.',
    'Окей, і ще одне: please make sure that the release notes mention the new voice settings and the fallback.',
  ]) {
    assert.equal(degenerateTranscript(speech, 'STOP'), null, speech);
  }
  assert.match(String(degenerateTranscript("Okay. Wait, let's check that.", 'STOP')), /meta-text/);
  assert.match(
    String(degenerateTranscript(`${'please merge it '.repeat(40)}now`, 'STOP')),
    /repeated/
  );
  assert.match(String(degenerateTranscript('Okay so please merge', 'MAX_TOKENS')), /token bound/);
});

test('a transcript longer than the audio can hold is degenerate (the model answered a spoken instruction)', () => {
  // 6 s of "introduce yourself to a non-technical person" came back as a 370-character self-introduction
  const answer = 'x'.repeat(370);
  assert.match(String(degenerateTranscript(answer, 'STOP', 6)), /370 characters for 6 s/);
  // the same length for a 20 s message is ordinary speech; an unknown length is not judged
  assert.equal(degenerateTranscript(answer, 'STOP', 20), null);
  assert.equal(degenerateTranscript(answer, 'STOP', null), null);
});
