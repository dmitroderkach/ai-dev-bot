/** One option of an AskUserQuestion question. */
export interface AskOption {
  label: string;
  description?: string;
  preview?: string;
}

/** One AskUserQuestion question (the fast lane's taint gate adds `buttonsOnly`: no "own answer"). */
export interface AskQuestion {
  question: string;
  header?: string;
  multiSelect?: boolean;
  buttonsOnly?: boolean;
  options: AskOption[];
}

/** A model the /model buttons offer. */
export interface ModelChoice {
  value: string;
  displayName?: string;
  description?: string;
}

/** A file of an owner's message (Telegram file id and what dev-bot knew of it). */
export interface Attachment {
  kind: 'photo' | 'document' | 'voice' | 'audio' | 'video' | string;
  file_id: string;
  file_name?: string;
  mime_type?: string;
  duration?: number;
}

/** The replied-to message, as dev-bot passes it. */
export interface ReplyContext {
  message_id?: number;
  from_bot?: boolean;
  date?: number;
  text?: string;
  quote?: string;
  /** Names of what it had ("photo", "voice"). */
  attachments?: string[];
  /** Its files, downloaded again. */
  files?: Attachment[];
}

/** A button press, as dev-bot passes it. */
export interface CallbackPress {
  data: string;
  message_id: number;
  id?: string;
}

/** A message of a lane's queue: the owner's message, a button press, a hand-over or a control message. */
export interface IncomingMessage {
  text?: string;
  attachments?: Attachment[];
  date?: number;
  message_id?: number | null;
  callback?: CallbackPress;
  reply_to?: ReplyContext;
  forwarded_from?: string;
  handover?: boolean;
  spoken?: boolean;
  control?: Record<string, unknown>;
  interrupt?: boolean;
  start?: boolean;
  reason?: string;
}

/** What the SDK's canUseTool answers. */
export type PermissionAnswer =
  | {
      behavior: 'allow';
      updatedInput: Record<string, unknown>;
      updatedPermissions?: unknown[];
    }
  | { behavior: 'deny'; message: string; interrupt?: boolean };
