import type { status as en } from '../en/status';
import type { SectionOf } from '../types';

/** Ukrainian: the pinned status (utils/state/StatusView, services/chat/PinnedStatus). */
export const status: SectionOf<typeof en> = {
  'status.summaryLimits': '5г {five} · тж {week}',
  'status.busyTask': '🔵 працює над «{task}»',
  'status.busy': '🔵 працює над задачею',
  'status.running': '🟢 запущений, вільний',
  'status.starting': '⏳ піднімається з {time}',
  'status.stopping': '😴 засинає, зберігає контекст',
  'status.stopped': '💤 спить з {time}',
  'status.stoppedServer': '💤 спить з {time}, його сервер лишається до {until}',
  'status.unknown': '❔ стан невідомий',
  'status.workerLine': '🛠 Воркер: {state} · режим {mode} · {model} · effort {effort}',
  'status.fastLaneLine': '⚡ Лямбда: {model} · effort {effort}',
  'status.answerAt': ' · відповідь {time}',
  'status.candidate': ' · 🧪 кандидат',
  'status.autoCompactLine': '🗜 Автокомпакт: воркер {worker} · лямбда {fastLane}',
  'status.limitsLine': '📊 5 год ↻{five} · тиждень ↻{week}',
  'status.versionPlatform': 'платформа {version}',
  'status.versionWorker': 'воркер {version}',
  'status.versionNext': ' → з наступного старту {version}',
  'status.updated': 'оновлено {time}',
};
