/**
 * The steps of a shown subagent (`/agents`) as one message: `🔧 <name>`, then the same collapsed block per step as in a
 * turn's step details (StepsView), or one line per step where Telegram takes no rich message. Pure.
 */
import { STEPS_PAGE } from '../../constants/turnSteps';
import { WORKER } from '../../constants/worker';
import type { Translator } from '../../i18n/Translator';
import type { RichBlock } from '../../types/richMessage';
import type { TurnStep } from '../../types/turnSteps';
import { describeTool } from '../claude/ToolText';
import { clipText } from '../telegram/TextClip';
import { StepBlocks, fitsPage, sizeOf, type StepsContext } from './StepsView';

/** What one message shows. */
export interface AgentSteps {
  /** The subagent's name. */
  name: string;
  /** The line above it, when a replay leaves out earlier messages. */
  earlier?: string;
  steps: readonly TurnStep[];
}

const headOf = ({ name, earlier }: AgentSteps): string[] => [
  ...(earlier ? [earlier] : []),
  `🔧 ${clipText(name, STEPS_PAGE.LINE_MAX_CHARS)}`,
];

export function agentStepsBlocks(
  i18n: Translator,
  message: AgentSteps,
  context: StepsContext
): RichBlock[] {
  const view = new StepBlocks(i18n, context);
  return [
    ...headOf(message).map((text): RichBlock => ({ type: 'paragraph', text })),
    ...message.steps.map((step) => view.details(step)),
  ];
}

/** One line per step, all of them: clipped shorter where they would not fit the message. */
export function agentStepsText(message: AgentSteps): string {
  const head = headOf(message).join('\n');
  const lines = message.steps.map(({ name, input }) => describeTool(name, input));
  const text = [head, ...lines].join('\n');
  if (text.length <= WORKER.AGENT_TEXT_MAX) return text;
  const lineMax = Math.floor((WORKER.AGENT_TEXT_MAX - head.length) / lines.length) - 1;
  return [head, ...lines.map((line) => clipText(line, lineMax))].join('\n');
}

/**
 * Whether `next` still fits the message, with the results its running steps wait for: a step never moves to another
 * message, so their room is kept.
 */
export function agentStepFits(
  i18n: Translator,
  message: AgentSteps,
  next: TurnStep,
  plain: boolean
): boolean {
  const steps = [...message.steps, next];
  if (plain) {
    const lines = steps.map(({ name, input }) => describeTool(name, input));
    return [...headOf(message), ...lines].join('\n').length <= WORKER.AGENT_TEXT_MAX;
  }
  const sizes = agentStepsBlocks(i18n, { ...message, steps }, { finished: false }).map(sizeOf);
  const running = steps.filter(({ status }) => status === 'running').length;
  return fitsPage({
    chars: sizes.reduce((sum, { chars }) => sum + chars, running * STEPS_PAGE.RESULT_ROOM_CHARS),
    blocks: sizes.reduce((sum, { blocks }) => sum + blocks, 0),
  });
}
