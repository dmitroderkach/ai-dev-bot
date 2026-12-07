import { test } from 'vitest';
import assert from 'node:assert/strict';
import { cleanTranscript } from '../TranscriptCleanup';
import { degenerateTranscript } from '../../TranscriptGuard';

/** Gemini's answer to the owner's 42 s voice message (state/chat-log.jsonl, 2026-12-06), as it came. */
const SEGMENTED =
  'Такс, е-е ми, мабуть, коли робили0:02\n мультимовність, е-щось0:04\n зламали при інтеграції з Gemini0:07\n, ' +
  'тому що раніше повні повідомлення0:10\n, які е- там на дві хвилини0:13\n генерувалися, вони приходили досить ' +
  'швидко0:15\n українською. А тепер я он навіть пере0:18\nмкнув на англійську мову, а0:20\n воно, походу, так і ' +
  'навіть0:22\n на англійській мові не може впер0:24\nтися в тих самих 30 секунд.0:26\n Тому тут треба добре ' +
  'подивитися,0:29\n може щось в системній інструкції0:31\n е-е до Gemini заставляє його0:34\n е-е витрачати ' +
  'більше ресурсів0:37\n або що. Ну, типу, це занадто0:39\n довго.';
const CLEAN =
  'Такс, ми, мабуть, коли робили мультимовність, е-щось зламали при інтеграції з Gemini, тому що раніше повні ' +
  'повідомлення, які там на дві хвилини генерувалися, вони приходили досить швидко українською. А тепер я он ' +
  'навіть перемкнув на англійську мову, а воно, походу, так і навіть на англійській мові не може впертися в тих ' +
  'самих 30 секунд. Тому тут треба добре подивитися, може щось в системній інструкції до Gemini заставляє його ' +
  'витрачати більше ресурсів або що. Ну, типу, це занадто довго.';

test("the owner's segmented transcript: codes out, split words joined, standalone fillers out", () => {
  assert.equal(cleanTranscript(SEGMENTED), CLEAN);
  assert.equal(degenerateTranscript(cleanTranscript(SEGMENTED), 'STOP'), null);
});

test('other segment layouts: bracketed codes, a code opening each line', () => {
  assert.equal(
    cleanTranscript(
      '[00:01] Окей, давай [00:03] змерджимо PR [0:05 - 0:07] і запу[00:09]стимо plan.'
    ),
    'Окей, давай змерджимо PR і запустимо plan.'
  );
  assert.equal(
    cleanTranscript('0:00 Okay so please merge\n0:03 the pull request\n0:05 and run the plan.'),
    'Okay so please merge the pull request and run the plan.'
  );
});

test('a time said in a sentence stays', () => {
  for (const text of [
    'Нагадай мені о 16:30 про реліз.',
    'Zrób to o 9:15, a potem o 10:00.',
    'From 9:00 to 13:00 and from 14:00 to 18:00 (or 18:30), then stop.',
    'Зустріч о шістнадцятій тридцять, не о 16:00.',
    'The job ran for 1:02:03 in total.',
  ]) {
    assert.equal(cleanTranscript(text), text, text);
    assert.equal(degenerateTranscript(cleanTranscript(text), 'STOP'), null, text);
  }
});

test('words stay: e-words, millimetres, short words', () => {
  for (const text of [
    'Відправ це на е-пошту, а е-квиток збережи.',
    'Зроби відступ 5 мм, а не 10 mm.',
    'Ну а що, no to zrób.',
  ]) {
    assert.equal(cleanTranscript(text), text, text);
  }
  assert.equal(cleanTranscript('Uh, so um, merge it, hmm, now.'), 'so merge it, now.');
  assert.equal(cleanTranscript('Yyy, zrób to, eee, teraz.'), 'zrób to, teraz.');
});

test('codes the clean-up cannot place: a run from the start of the audio is degenerate', () => {
  assert.match(
    String(degenerateTranscript('Okay 0:02 so merge 0:04 the PR 0:06 now', 'STOP')),
    /time codes/
  );
});
