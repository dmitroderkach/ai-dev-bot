import { beforeEach, describe, expect, it } from 'vitest';
import { languageChangedNote } from '../../../../constants/i18n';
import { createTestContainer } from '../../../../test-utils';
import { MessageDelivery } from '../MessageDelivery';
import { TurnTracker } from '../../turns/TurnTracker';
import {
  bindWorkerTurnMocks,
  type WorkerTurnMocks,
} from '../../__tests__/__mocks__/WorkerTurns.mock';

const POLISH_NOTE = languageChangedNote('pl');
const PROGRESS = { message_id: 7 };

/**
 * A chat language change in the running worker reaches Claude at once (the owner, 2026-12-06: after /language pl the
 * worker's next answer, which no owner message started, was still in the old language).
 */
describe('the language-changed note in the running worker', () => {
  let mocks: WorkerTurnMocks;
  let delivery: MessageDelivery;
  let turns: TurnTracker;

  beforeEach(() => {
    const container = createTestContainer();
    mocks = bindWorkerTurnMocks(container);
    delivery = container.get(MessageDelivery);
    turns = container.get(TurnTracker);
  });

  const sent = () => mocks.input['queue'];

  it("while a turn runs: sent into the session for the turn's next step, once", () => {
    mocks.workerChat.call.mockResolvedValue(PROGRESS);
    turns.ensureTurn();
    mocks.state.languageNote = POLISH_NOTE;

    delivery.deliverLanguageNote();
    delivery.deliverLanguageNote();

    expect(sent()).toHaveLength(1);
    expect(sent()[0]).toMatchObject({ message: { content: POLISH_NOTE }, priority: 'next' });
    expect(mocks.state.languageNote).toBeNull();
    expect(mocks.state.notesForClaude).toEqual([]);
  });

  it('while idle: a quiet turn, with no progress line and no answer in the chat', async () => {
    mocks.state.languageNote = POLISH_NOTE;

    delivery.deliverLanguageNote();
    await turns.finishTurn({ subtype: 'success', result: 'Noted.' });

    expect(sent()).toHaveLength(1);
    expect(sent()[0].message.content).toContain(POLISH_NOTE);
    expect(sent()[0]).not.toHaveProperty('priority');
    expect(mocks.workerChat.call).not.toHaveBeenCalled();
    expect(mocks.workerChat.say).not.toHaveBeenCalled();
    expect(mocks.persistence.save).toHaveBeenCalled();
    expect(mocks.state.turn).toBeNull();
  });

  it('an owner message during the quiet turn joins it: the turn is shown from then on', () => {
    mocks.workerChat.call.mockResolvedValue(PROGRESS);
    mocks.state.languageNote = POLISH_NOTE;
    delivery.deliverLanguageNote();
    expect(mocks.workerChat.call).not.toHaveBeenCalled();

    turns.claimQuietTurn();

    expect(mocks.state.turn?.quiet).toBe(false);
    expect(mocks.workerChat.call).toHaveBeenCalledWith('sendMessage', {
      text: expect.stringMatching(/Working/),
    });
  });

  it('before the session starts: kept for the first owner message', () => {
    mocks.state.session = null;
    mocks.state.languageNote = POLISH_NOTE;

    delivery.deliverLanguageNote();

    expect(sent()).toHaveLength(0);
    expect(mocks.state.languageNote).toBe(POLISH_NOTE);
  });
});
