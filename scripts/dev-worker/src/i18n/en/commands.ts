/** English: the fast lane's commands (lanes/fast-lane/commands/FastLaneCommands). Keys `commands.<name>`. */
export const commands = {
  // How a setting of the other lane takes effect (/model, /effort, /autocompact, /mode with the lane switch)
  'commands.workerFromNextStart': 'the worker applies it from its next start',
  'commands.passedToWorker': 'passed to the worker: it applies it at once',
  'commands.workerAtNextStart': 'the worker applies it at its next start',
  // What a hand-over is for (dev-bot shows it in the chat)
  'commands.reasonSettings': 'settings',
  'commands.reasonAgents': 'show the subagents (/agents)',
  'commands.reasonStopBackground': 'stop a background task',
  'commands.reasonStop': 'stop the current task',
  'commands.reasonCompact': 'compact the context',
  'commands.reasonSimlimit': 'simulate a Claude limit (/simlimit)',
  // /simlimit (the template's own stack only: LIMIT_SIMULATION)
  'commands.simlimitOn':
    '🧪 Simulated {window} limit until {until} ({minutes} min) in both lanes{note}. /simlimit off ends it.',
  'commands.simlimitProxyOff': ' (the worker token proxy is off: only the fast lane refuses)',
  'commands.simlimitOff':
    '🧪 Simulated limit off: the next message goes to Claude at once, in both lanes; what was queued goes now.',
  'commands.simlimitUsage': '🧪 /simlimit 5h|week [minutes] (default {minutes}) or /simlimit off',
  // /timezone
  'commands.timeZoneSet': '🕐 Time zone: {zone}, now {time}.',
  'commands.timeZoneSetPlace': '🕐 Time zone: {zone} ({place}), now {time}.',
  'commands.seriesMoved': '🔁 Recurring tasks ({count}) now follow this time.',
  'commands.oncallSchedule':
    'The daily on-call keeps its terraform schedule (18:00 Europe/Warsaw).',
  'commands.timeZoneNow':
    '🕐 Working time zone: {zone}, now {time}.\n/timezone <city> or /timezone Europe/Kyiv to change it',
  'commands.geocoderDown':
    '⚠️ Could not look up the city (the geocoder is unavailable). You can give the time zone directly: /timezone Europe/Kyiv',
  'commands.cityNotFound':
    '🔎 Did not find “{city}”. Try another spelling or /timezone Europe/Kyiv',
  'commands.wrongCity': '🔁 Wrong city?',
  'commands.whichCity': '🔎 Found several “{city}”. Which city?',
  'commands.outdated': 'ℹ️ This question is no longer current',
  // /plans
  'commands.noPlans': '📋 No saved plans (they appear in plan mode: /mode plan)',
  'commands.plansHeader': '📋 <b>Plans</b> (s3: {prefix})',
  'commands.planGone': 'ℹ️ This plan is no longer in the list: /plans',
  // /background, /agents: since when
  'commands.since': 'since {time} UTC',
  'commands.noBackground': '🧵 The worker has no background tasks',
  'commands.backgroundHeader': '🧵 Background tasks of the worker ({count}):',
  'commands.asleepNoBackground': '🧵 The worker is asleep, no background tasks',
  'commands.asleepBackgroundHeader':
    '🧵 The worker is asleep; unfinished background tasks of the previous run ({count}), it offers to restore them at start:',
  // /context
  'commands.ctxAt': 'ctx {percent}% (at {time} UTC)',
  'commands.ctxWindow': ' · window {window}',
  'commands.ctxThreshold': ', compaction from ~{threshold}',
  'commands.fiveHours': '5 h',
  'commands.week': 'week',
  'commands.contextWorker': '🛠 Worker: {ctx}',
  'commands.contextFastLane': '⚡ Fast lane: {ctx}',
  // /agents
  'commands.agentsAsleep': '🤖 The worker is asleep: no subagents',
  'commands.noAgents': '🤖 The worker has no subagents now',
  'commands.agentsHeader': '🤖 Subagents of the worker ({count}):',
  'commands.agentsRetry':
    'Could not pass /agents to the worker: try again to switch to a subagent.',
  // /background stop button, /stop
  'commands.backgroundGone': 'ℹ️ This background task is gone: /background',
  'commands.stopBackgroundSent': '⏹ Passed to the worker: stop “{task}”',
  'commands.workerIdle': 'ℹ️ The worker is not running anything now',
  // The worker's /compact
  'commands.compactAsk': '🗜 The worker is asleep. Start the worker and compact the context?',
  'commands.compactYes': '✅ Start and compact',
  'commands.compactNo': '✖️ No',
  'commands.compactOutdated': 'ℹ️ This question is no longer current: send /compact again',
  'commands.unknown': 'ℹ️ I do not know this command. There are: {commands}',
} as const;
