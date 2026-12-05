import { beforeEach, describe, expect, it } from 'vitest';
import { mock, type MockProxy } from 'vitest-mock-extended';
import { Chat } from '../../services/Chat';
import { createTestContainer } from '../../test-utils';
import { compactResultText } from '../../utils/CompactText';
import { compactKeyboard } from '../../utils/Keyboards';
import { parseCallback } from '../../utils/TelegramFormat';
import { CompactCommand } from '../CompactCommand';

const QUESTION_ID = 5;
const BEFORE = { percentage: 61.2, totalTokens: 120_400 };
const AFTER = { percentage: 9, totalTokens: 18_000 };

describe('CompactCommand', () => {
  let chat: MockProxy<Chat>;
  let compact: CompactCommand;
  let runs: [string, string][];

  beforeEach(() => {
    chat = mock<Chat>();
    const container = createTestContainer();
    container.bind(Chat).toInstance(chat);
    container.bind(CompactCommand).toSelf();
    compact = container.get(CompactCommand);
    runs = [];
    compact.compactLane = async (lane, instructions) => runs.push([lane, instructions]);
  });

  it('has two buttons, the instructions behind a token, one press each', async () => {
    expect(compactKeyboard().inline_keyboard[0]).toEqual([
      { text: '⚡ Лямбда', callback_data: 'cmp:f' },
      { text: '🛠 Робочий воркер', callback_data: 'cmp:w' },
    ]);
    await compact.handleCommand('  keep <the> plan  ');
    const [html, markup] = chat.sayHtml.mock.calls[0];
    expect(html).toMatch(/keep &lt;the&gt; plan/);
    const [fast, worker] = (markup?.inline_keyboard[0] ?? []).map((button) =>
      String(button.callback_data)
    );
    expect(fast).toMatch(/^cmp:f:[0-9a-f]{12}$/);
    expect(worker).toBe(`cmp:w:${fast.split(':')[2]}`);

    expect(await compact.handleCallback(QUESTION_ID, parseCallback(worker))).toBe(true);
    expect(runs).toEqual([['w', 'keep <the> plan']]);
    expect(chat.editButtons).toHaveBeenLastCalledWith(QUESTION_ID);
    // The other button of the same question: its instructions are used up
    await compact.handleCallback(QUESTION_ID, parseCallback(fast));
    expect(chat.say).toHaveBeenLastCalledWith(expect.stringMatching(/неактуальне/));
    expect(runs).toHaveLength(1);

    await compact.handleCommand('');
    await compact.handleCallback(QUESTION_ID, parseCallback('cmp:f'));
    expect(runs.at(-1)).toEqual(['f', '']);
    await compact.handleCallback(QUESTION_ID, parseCallback('cmp:x'));
    expect(chat.say).toHaveBeenLastCalledWith(expect.stringMatching(/неактуальне/));
    expect(await compact.handleCallback(QUESTION_ID, parseCallback('model:0:f'))).toBe(false);
  });

  it('compactResultText: before → after, or the failure', () => {
    expect(compactResultText({ subtype: 'success' }, BEFORE, AFTER)).toBe(
      '🗜 Контекст стиснуто: 61% (120k) → 9% (18k)'
    );
    expect(compactResultText({ subtype: 'success' }, null, AFTER, 'Лямбда: ')).toBe(
      '🗜 Лямбда: Контекст стиснуто: ? → 9% (18k)'
    );
    expect(
      compactResultText({ subtype: 'error_during_execution', errors: ['boom'] }, BEFORE, AFTER)
    ).toBe('⚠️ /compact не вдався: внутрішня помилка (деталі в логах)');
  });
});
