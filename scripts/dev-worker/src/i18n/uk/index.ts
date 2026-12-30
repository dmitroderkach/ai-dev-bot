import type { CatalogueSections } from '../types';
import { chat } from './chat';
import { ci } from './ci';
import { commands } from './commands';
import { failure } from './failure';
import { fastLane } from './fastLane';
import { keyboards } from './keyboards';
import { language } from './language';
import { menu } from './menu';
import { oncall } from './oncall';
import { projects } from './projects';
import { scheduled } from './scheduled';
import { settings } from './settings';
import { status } from './status';
import { steps } from './steps';
import { voice } from './voice';
import { worker } from './worker';

/** The Ukrainian catalogue by section: the same keys as the English one, section by section. */
export const UK_SECTIONS: CatalogueSections = {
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
};
