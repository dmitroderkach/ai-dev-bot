/** English: the fast lane (lanes/fast-lane). Keys `fastLane.<name>`. */
export const fastLane = {
  'fastLane.transcribeFailed': '🎙 Could not transcribe it here: passing the message to the worker',
  'fastLane.voiceMessageReason': 'voice message',
  'fastLane.workerStartFailed': '⚠️ Could not start the worker: send /up',
  'fastLane.answerFailed': '⚠️ The fast lane could not answer (see the logs)',
  'fastLane.compactNoSession':
    '🗜 Fast lane: no live session now, nothing to compact; the next one starts from the saved one',
  'fastLane.compactBusy': '⏳ The fast lane is answering now: /compact after the answer',
  'fastLane.limitContinuationReason': "continue the task Claude's limit interrupted",
  'fastLane.stopReason': 'stop the current task',
  'fastLane.unavailable': '⚠️ The fast lane is unavailable: passing the message to the worker',
  'fastLane.attachmentMessage': 'a message with an attachment',
  'fastLane.githubTokenExpired':
    '🔑 The fast lane’s GitHub token (github_read_token in the on-call secret) no longer works: renew it, otherwise it cannot read PRs, code and CI logs.',
  'fastLane.githubTokenExpires': {
    one: '🔑 The fast lane’s GitHub token (github_read_token in the on-call secret) expires {when} (in {count} day): renew it in advance.',
    other:
      '🔑 The fast lane’s GitHub token (github_read_token in the on-call secret) expires {when} (in {count} days): renew it in advance.',
  },
  'fastLane.reminderAction': 'reminder {when}: {text}',
  'fastLane.stopAction': 'stop the worker’s current task ({reason})',
  'fastLane.handOverAction': 'hand over to the worker: {task}',
} as const;
