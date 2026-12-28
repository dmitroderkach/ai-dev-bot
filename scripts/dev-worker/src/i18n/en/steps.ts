/** English: the step details of a turn ("🔍 Details" under the worker's status). Keys `steps.<name>`. */
export const steps = {
  'steps.button': '🔍 Details',
  'steps.header': '🔍 Turn of {time} · steps {from}–{to} of {total}',
  'steps.headerOne': '🔍 Turn of {time} · step {from} of {total}',
  'steps.asOf': ' · as of {time}',
  'steps.timeout': 'timeout {time}',
  'steps.timeoutDefault': 'timeout {time} (default)',
  'steps.background': 'in the background',
  'steps.running': '⏳ No result yet',
  'steps.noResult': '⏹ The turn ended before its result',
  'steps.noOutput': 'No output',
  'steps.outputDropped': 'Output not kept: this turn has too much of it',
  'steps.cut': '… {count} characters cut …',
  'steps.gone': 'ℹ️ The details of this turn are no longer kept',
  'steps.unreadable': 'ℹ️ I cannot show the details of this turn: another version saved them',
  'steps.readFailed': '⚠️ Could not read the details now: press the button again a bit later',
  'steps.document': '🔍 Turn of {time} · steps: {total}',
} as const;
