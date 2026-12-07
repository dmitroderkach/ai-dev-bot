/** Ported from compact-command.test.mjs (expectations unchanged): `/compact` with the lane switch. */
import assert from 'node:assert/strict';
import { beforeEach, describe, it } from 'vitest';
import { mock, type MockProxy } from 'vitest-mock-extended';
import { Chat } from '../../services/chat/Chat';
import { CompactCommand } from '../CompactCommand';
import { compactKeyboard } from '../../utils/settings/SettingsKeyboards';
import { compactResultText } from '../../utils/claude/CompactText';
import { parseCallback } from '../../utils/telegram/TelegramFormat';
import type { InlineKeyboard } from '../../types/telegram';
import { createTestContainer, createTranslator } from '../../test-utils';

type Sent = { text?: string; html?: string; markup?: InlineKeyboard; editButtons?: number };

const en = createTranslator();
const uk = createTranslator('uk');

describe('CompactCommand (worker cases)', () => {
  let chat: MockProxy<Chat>;
  let compact: CompactCommand;
  let sent: Sent[];
  let runs: [string, string][];

  beforeEach(() => {
    sent = [];
    runs = [];
    chat = mock<Chat>();
    chat.say.mockImplementation(async (text) => {
      sent.push({ text });
      return { message_id: 0 };
    });
    chat.sayHtml.mockImplementation(async (html, markup) => {
      sent.push({ html, markup });
      return { message_id: 0 };
    });
    chat.editButtons.mockImplementation(async (id) => {
      sent.push({ editButtons: id });
    });
    const container = createTestContainer();
    container.bind(Chat).toInstance(chat);
    container.bind(CompactCommand).toSelf();
    compact = container.get<CompactCommand>(CompactCommand);
    compact.compactLane = async (lane, instructions) => runs.push([lane, instructions]);
  });

  it('the lane switch: two buttons, the instructions behind a token, one press each', async () => {
    assert.deepEqual(compactKeyboard(en).inline_keyboard[0], [
      { text: '⚡ Fast lane', callback_data: 'cmp:f' },
      { text: '🛠 Worker', callback_data: 'cmp:w' },
    ]);

    await compact.handleCommand('  keep <the> plan  ');
    const question = sent.at(-1) as Sent;
    // The instructions are shown escaped, and the buttons carry a token, not the text
    assert.match(String(question.html), /keep &lt;the&gt; plan/);
    const [fast, worker] = (question.markup as InlineKeyboard).inline_keyboard[0].map((button) =>
      String(button.callback_data)
    );
    assert.match(fast, /^cmp:f:[0-9a-f]{12}$/);
    assert.equal(worker, `cmp:w:${fast.split(':')[2]}`);

    assert.equal(await compact.handleCallback(5, parseCallback(worker)), true);
    assert.deepEqual(runs, [['w', 'keep <the> plan']]);
    assert.deepEqual(sent.at(-1), { editButtons: 5 });
    // The other button of the same question: its instructions are used up
    await compact.handleCallback(5, parseCallback(fast));
    assert.match(String(sent.at(-1)?.text), /no longer current/);
    assert.equal(runs.length, 1);

    await compact.handleCommand('');
    await compact.handleCallback(6, parseCallback('cmp:f'));
    assert.deepEqual(runs.at(-1), ['f', '']);
    await compact.handleCallback(7, parseCallback('cmp:x'));
    assert.match(String(sent.at(-1)?.text), /no longer current/);
    assert.equal(await compact.handleCallback(8, parseCallback('model:0:f')), false);
  });

  it('compactResultText: before → after, or the failure', () => {
    const before = { percentage: 61.2, totalTokens: 120_400 };
    const after = { percentage: 9, totalTokens: 18_000 };
    assert.equal(
      compactResultText(en, { subtype: 'success' }, before, after),
      '🗜 Context compacted: 61% (120k) → 9% (18k)'
    );
    assert.equal(
      compactResultText(uk, { subtype: 'success' }, null, after, 'f'),
      '🗜 Лямбда: Контекст стиснуто: ? → 9% (18k)'
    );
    assert.equal(
      compactResultText(en, { subtype: 'error_during_execution', errors: ['boom'] }, before, after),
      '⚠️ /compact failed: internal error (details in the logs)'
    );
  });
});
