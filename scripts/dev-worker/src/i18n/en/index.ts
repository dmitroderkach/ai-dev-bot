import { language } from './language';
import { failure } from './failure';
import { voice } from './voice';
import { settings } from './settings';
import { keyboards } from './keyboards';
import { scheduled } from './scheduled';
import { status } from './status';
import { steps } from './steps';
import { commands } from './commands';
import { worker } from './worker';
import { fastLane } from './fastLane';
import { chat } from './chat';
import { ci } from './ci';
import { menu } from './menu';
import { oncall } from './oncall';
import { projects } from './projects';

/** The English catalogue by section: it defines the keys and the placeholders every other language implements. */
export const EN_SECTIONS = {
  language,
  failure,
  voice,
  settings,
  keyboards,
  scheduled,
  status,
  steps,
  commands,
  worker,
  fastLane,
  chat,
  ci,
  menu,
  oncall,
  projects,
} as const;
