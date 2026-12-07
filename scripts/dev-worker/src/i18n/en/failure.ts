/** English: the failure lines (core/FailureReporter) and what failed (CriticalFailure.what). Keys `failure.<name>`. */
export const failure = {
  'failure.critical': '⚠️ Failed: {what} ({service})',
  'failure.degraded': '⚠️ Working with interruptions: {reason} ({service})',
  'failure.saveVoiceSettings': 'save the voice settings',
  'failure.saveLanguage': 'save the chat language',
  'failure.announceSeries': 'send the confirmation of a recurring task',
  'failure.fastLaneAnswer': 'answer in the fast lane',
  'failure.saveFastLaneSession': 'save the fast lane session',
  'failure.handOver': 'hand the task over to the worker',
  'failure.limitContinuation': "continue the task Claude's limit interrupted",
  'failure.saveContext': 'save the context to S3',
  'failure.sessionMessage': 'process a message of the Claude session',
  'failure.handleMessage': 'process a message',
  'failure.answer': 'send the answer',
  /** core/TelegramOutage: one line once Telegram answers again, then the answers it did not take. */
  'failure.telegramOutage':
    '⚠️ Telegram was unavailable for about {minutes} min (failed meanwhile: {count}); the cause was Telegram, not Claude.',
  'failure.telegramHeld': ' The answers it did not take follow ({count}).',
  'failure.telegramDropped': ' Older answers not kept (too many): {count}.',
} as const;
