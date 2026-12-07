import { beforeEach, describe, expect, it } from 'vitest';
import { mock, type MockProxy } from 'vitest-mock-extended';
import { createTestContainer } from '../../test-utils';
import type { AskQuestion } from '../../types/chat';
import { Translator } from '../../i18n/Translator';
import { Interactions } from '../chat/Interactions';
import { NOT_CONFIRMED, TaintGate } from '../TaintGate';

const YES = 'Yes';
const NO = 'No';

describe('TaintGate', () => {
  let interactions: MockProxy<Interactions>;
  let gate: TaintGate;
  let translator: Translator;
  let runs: number;
  const act = async () => {
    runs++;
    return 'done';
  };
  /** The owner answers the gate's question with `label`. */
  const answer = (label: string) =>
    interactions.askQuestions.mockImplementation(async (input) => {
      const question = (input.questions as AskQuestion[])[0];
      return { behavior: 'allow', updatedInput: { answers: { [question.question]: label } } };
    });

  beforeEach(() => {
    interactions = mock<Interactions>();
    const container = createTestContainer();
    container.bind(Interactions).toInstance(interactions);
    container.bind(TaintGate).toSelf();
    gate = container.get(TaintGate);
    translator = container.get(Translator);
    runs = 0;
  });

  it('runs directly when the turn is clean', async () => {
    expect(await gate.guard('hand over x', act)).toBe('done');
    expect(interactions.askQuestions).not.toHaveBeenCalled();
  });

  it('after web / logs runs only with the owner yes; reset per turn', async () => {
    answer(NO);
    gate.taint('web');
    expect(await gate.guard('hand over y', act)).toBe(NOT_CONFIRMED);
    expect(runs).toBe(0);
    const question = (interactions.askQuestions.mock.calls[0][0].questions as AskQuestion[])[0];
    expect(question.question).toMatch(/\(web\)\. Run the action: hand over y\?/);
    expect(question.buttonsOnly).toBe(true);

    answer(YES);
    gate.taint('logs');
    expect(await gate.guard('stop the worker', act)).toBe('done');
    expect(gate.sources()).toEqual(['web', 'logs']);

    gate.newTurn();
    answer(NO);
    expect(await gate.guard('schedule', act)).toBe('done');
    expect(interactions.askQuestions).toHaveBeenCalledTimes(2);
  });

  it('asks in the chat language and takes its yes', async () => {
    translator.setLanguage('uk');
    answer('Так');
    gate.taint('web');
    expect(await gate.guard('передати воркеру: x', act)).toBe('done');
    const question = (interactions.askQuestions.mock.calls[0][0].questions as AskQuestion[])[0];
    expect(question.question).toBe(
      'Цей хід прочитав неперевірений текст (web). Виконати дію: передати воркеру: x?'
    );
    expect(question.header).toBe('Підтвердження');
    expect(question.options.map((option) => option.label)).toEqual(['Так', 'Ні']);
  });
});
