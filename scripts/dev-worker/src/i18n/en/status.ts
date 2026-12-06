/** English: the pinned status (utils/StatusView, services/PinnedStatus). Keys `status.<name>`. */
export const status = {
  // The first line (the pinned bar shows only its start): Claude's 5-hour and weekly windows
  'status.summaryLimits': '5h {five} · wk {week}',
  'status.busyTask': '🔵 working on “{task}”',
  'status.busy': '🔵 working on a task',
  'status.running': '🟢 running, free',
  'status.starting': '⏳ starting since {time}',
  'status.stopping': '😴 going to sleep, saving the context',
  'status.stopped': '💤 asleep since {time}',
  'status.unknown': '❔ state unknown',
  'status.workerLine': '🛠 Worker: {state} · mode {mode} · {model} · effort {effort}',
  'status.fastLaneLine': '⚡ Fast lane: {model} · effort {effort}',
  'status.answerAt': ' · answer {time}',
  'status.candidate': ' · 🧪 candidate',
  'status.autoCompactLine': '🗜 Auto-compact: worker {worker} · fast lane {fastLane}',
  'status.limitsLine': '📊 5 h ↻{five} · week ↻{week}',
  'status.updated': 'updated {time}',
} as const;
