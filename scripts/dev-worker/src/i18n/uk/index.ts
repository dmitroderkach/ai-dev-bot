import type { EN_SECTIONS } from '../en';
import type { SectionOf } from '../types';
import { chat } from './chat';
import { ci } from './ci';
import { commands } from './commands';
import { failure } from './failure';
import { fastLane } from './fastLane';
import { keyboards } from './keyboards';
import { language } from './language';
import { menu } from './menu';
import { oncall } from './oncall';
import { scheduled } from './scheduled';
import { settings } from './settings';
import { status } from './status';
import { voice } from './voice';
import { worker } from './worker';

/** The Ukrainian catalogue by section: the same keys as the English one, section by section. */
export const UK_SECTIONS: { [S in keyof typeof EN_SECTIONS]: SectionOf<(typeof EN_SECTIONS)[S]> } =
  {
    language,
    failure,
    voice,
    settings,
    keyboards,
    scheduled,
    status,
    commands,
    worker,
    fastLane,
    chat,
    ci,
    menu,
    oncall,
  };
