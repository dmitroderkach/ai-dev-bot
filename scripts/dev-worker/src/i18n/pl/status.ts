import type { status as en } from '../en/status';
import type { SectionOf } from '../types';

/** Polish: the pinned status (utils/state/StatusView, services/chat/PinnedStatus). */
export const status: SectionOf<typeof en> = {
  'status.summaryLimits': '5h {five} · tydz. {week}',
  'status.busyTask': '🔵 pracuje nad „{task}”',
  'status.busy': '🔵 pracuje nad zadaniem',
  'status.running': '🟢 uruchomiony, wolny',
  'status.starting': '⏳ uruchamia się od {time}',
  'status.stopping': '😴 zasypia, zapisuje kontekst',
  'status.stopped': '💤 śpi od {time}',
  'status.stoppedServer': '💤 śpi od {time}, jego serwer zostaje do {until}',
  'status.unknown': '❔ stan nieznany',
  'status.workerLine': '🛠 Worker: {state} · tryb {mode} · {model} · effort {effort}',
  'status.fastLaneLine': '⚡ Lambda: {model} · effort {effort}',
  'status.answerAt': ' · odpowiedź {time}',
  'status.candidate': ' · 🧪 kandydat',
  'status.autoCompactLine': '🗜 Autokompakt: worker {worker} · lambda {fastLane}',
  'status.limitsLine': '📊 5 godz. ↻{five} · tydzień ↻{week}',
  'status.versionPlatform': 'platforma {version}',
  'status.versionWorker': 'worker {version}',
  'status.versionNext': ' → od następnego startu {version}',
  'status.updated': 'zaktualizowano {time}',
};
