/** English: scheduled tasks and series (utils/Recurrence, utils/schedule/ScheduledText, services/schedule/SeriesConfirmations, the series buttons of lanes/fast-lane/commands/FastLaneCommands). Keys `scheduled.<name>`. */
export const scheduled = {
  // A rule in words (describeRule): "every Monday at 09:00", "every 3 days at 08:30, until 31.12.2027, 10 times"
  'scheduled.ruleAt': '{rule} at {time}',
  'scheduled.daily': 'daily',
  'scheduled.everyDays': { one: 'every {count} day', other: 'every {count} days' },
  'scheduled.workdays': 'every weekday',
  'scheduled.everyMO': 'every Monday',
  'scheduled.everyTU': 'every Tuesday',
  'scheduled.everyWE': 'every Wednesday',
  'scheduled.everyTH': 'every Thursday',
  'scheduled.everyFR': 'every Friday',
  'scheduled.everySA': 'every Saturday',
  'scheduled.everySU': 'every Sunday',
  'scheduled.dayMO': 'Mon',
  'scheduled.dayTU': 'Tue',
  'scheduled.dayWE': 'Wed',
  'scheduled.dayTH': 'Thu',
  'scheduled.dayFR': 'Fri',
  'scheduled.daySA': 'Sat',
  'scheduled.daySU': 'Sun',
  'scheduled.weekly': 'weekly: {days}',
  'scheduled.everyWeeks': {
    one: 'every {count} week: {days}',
    other: 'every {count} weeks: {days}',
  },
  'scheduled.lastDay': 'on the last day',
  'scheduled.monthDay': 'on day {day}',
  'scheduled.monthly': 'monthly {day}',
  'scheduled.everyMonths': {
    one: 'every {count} month {day}',
    other: 'every {count} months {day}',
  },
  'scheduled.yearly': 'yearly on {date}',
  'scheduled.everyYears': {
    one: 'every {count} year on {date}',
    other: 'every {count} years on {date}',
  },
  'scheduled.until': 'until {date}',
  'scheduled.times': { one: '{count} time', other: '{count} times' },
  // One line of a series in /scheduled (seriesLine)
  'scheduled.stateDraft': 'draft, waiting for ✅',
  'scheduled.statePaused': 'paused',
  'scheduled.lineNext': ', next {when}',
  'scheduled.lineSkipped': ', skipped: {dates}',
  'scheduled.lineChange': ' (change waiting for ✅)',
  // The confirmation of a draft or a change (confirmationText)
  'scheduled.confirmUpdateTitle': '🔁 Change the recurring task?',
  'scheduled.confirmNewTitle': '🔁 New recurring task (draft)',
  'scheduled.confirmRule': 'Rule: {rule} ({zone})',
  'scheduled.confirmNext': 'Next: {dates}',
  'scheduled.confirmNone': 'none',
  'scheduled.confirmTask': 'Task: {text}',
  'scheduled.confirmBefore': 'Was: {rule} — {text}',
  'scheduled.confirmEach':
    'Each occurrence comes as your message; if it is work for the worker, each occurrence starts the worker.',
  'scheduled.confirmTainted':
    '⚠️ This turn read web / log text: check that it really is your request.',
  'scheduled.confirmUpdateNote': 'The change applies only after ✅.',
  'scheduled.confirmDraftNote':
    'The series starts only after ✅ Create (the draft expires in a day).',
  // The series buttons
  'scheduled.staleShown':
    'ℹ️ The series changed after I showed it: nothing applied, here is the current one',
  'scheduled.staleConflict':
    'ℹ️ The series changed while you were pressing: here is the current one',
  'scheduled.seriesGone': 'ℹ️ This series is gone: /scheduled',
  'scheduled.skipLast':
    '⏭ Skipping the occurrence of {date}; no occurrences left, the series is deleted',
  'scheduled.skip': '⏭ Skipping the occurrence of {date}',
  'scheduled.restored': '↩️ Bringing back the occurrence of {date}',
  'scheduled.restoredNext': '; next: {when}',
  'scheduled.failed': 'ℹ️ Did not work: {error}',
  'scheduled.draftExpired':
    'ℹ️ The draft is stale (over a day old): ask to create the series again',
  'scheduled.created': '✅ Series created: {rule} — {text}.\nFirst run: {when}',
  'scheduled.draftDeleted': '✖️ Draft deleted, there will be no series',
  'scheduled.changed': '✅ Series changed: {rule} — {text}',
  'scheduled.changedNext': '.\nNext run: {when}',
  'scheduled.changeCancelled': '✖️ Change cancelled: the series stays as it was',
} as const;
