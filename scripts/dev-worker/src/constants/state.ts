/** Keys and prefixes of the state bucket both lanes read and write (docs/DEV_WORKER.md, "State"). */
export const STATE_KEYS = {
  META: 'state/meta.json',
  SETTINGS: 'state/settings.json',
  CHAT_LOG: 'state/chat-log.jsonl',
  PROGRESS: 'state/progress.json',
  STATUS: 'state/status.json',
  MEMORY_PREFIX: 'memory/',
  PLANS_PREFIX: 'plans/',
  BACKGROUND_PREFIX: 'state/background/',
} as const;
