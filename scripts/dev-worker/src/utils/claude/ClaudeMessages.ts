/**
 * What the lanes read from Claude Code's messages: which sent messages a result answers, a Claude API failure Claude Code
 * gave up on, in plain words, and the auto mode classifier's refusal in a tool result.
 */
import type { Translator } from '../../i18n/Translator';
import { projectConfig } from '../Project';

/** The part of the SDK's `result` that names the messages its turn read, by the uuids they were sent with. */
export interface AnsweringResult {
  user_message_uuid?: string;
  user_message_uuids?: string[];
}

/**
 * The sent messages a turn's result answers: the one that started it and every message Claude Code let it read on the way
 * (a queued one it did not read gets a turn of its own). None: a turn Claude Code started itself (a background task
 * ended), or a result written outside any turn.
 */
export function answeredMessages(result: AnsweringResult): string[] {
  return result.user_message_uuids ?? (result.user_message_uuid ? [result.user_message_uuid] : []);
}

/**
 * A Claude API failure Claude Code gave up on (after its own retries), in plain words (the chat language): { text,
 * retry } or null when the text is not a known API error. `retry`: a transient failure, worth sending the same message again.
 */
export function apiErrorKind(
  i18n: Translator,
  text: unknown
): { text: string; retry: boolean } | null {
  const value = String(text ?? '');
  if (/\b529\b|overloaded/i.test(value)) {
    return { text: i18n.t('chat.apiOverloaded'), retry: true };
  }
  if (/\b(401|403)\b|authentication|invalid (?:x-api-key|api key|token)|oauth token/i.test(value)) {
    return {
      text: i18n.t('chat.apiAuthentication', { project: projectConfig().projectName }),
      retry: false,
    };
  }
  if (
    /prompt is too long|context (?:length|window)|exceeds? the (?:maximum|context)/i.test(value)
  ) {
    return { text: i18n.t('chat.apiContextFull'), retry: false };
  }
  if (/\b429\b|rate_limit_error|too many requests/i.test(value)) {
    return { text: i18n.t('chat.apiRateLimited'), retry: true };
  }
  if (/\b5\d\d\b|api_error|internal server error|service unavailable|bad gateway/i.test(value)) {
    return { text: i18n.t('chat.apiServerError'), retry: true };
  }
  if (
    /timed? ?out|ETIMEDOUT|ECONNRESET|ECONNREFUSED|socket hang up|fetch failed|network error/i.test(
      value
    )
  ) {
    return { text: i18n.t('chat.apiNetwork'), retry: true };
  }
  return null;
}

/**
 * A tool result that is the auto mode classifier's refusal: { reason } (null when it gives none), or undefined for
 * any other result. content: the tool_result's content (a string or text blocks).
 */
export function classifierDenial(content: unknown): { reason: string | null } | undefined {
  const text = Array.isArray(content)
    ? content
        .map((block: { type?: string; text?: string }) =>
          block?.type === 'text' ? block.text : ''
        )
        .join('\n')
    : String(content ?? '');
  if (!/denied by the Claude Code auto mode classifier/i.test(text)) return undefined;
  const reason = text.match(/Reason:\s*\[?([^\]\n.]+)\]?/i)?.[1]?.trim();
  return { reason: reason || null };
}

/**
 * A background task's notification (Claude Code's `task_notification`) as Claude got it, in one line: the task (its
 * description from its `task_started`, in `starts`), how it ended and its summary.
 */
export function notificationText(
  message: Record<string, unknown>,
  starts: ReadonlyMap<string, Record<string, unknown>>
): string {
  const id = String(message.task_id ?? '');
  const description = starts.get(id)?.description;
  const name = typeof description === 'string' && description ? `"${description}" (${id})` : id;
  const summary =
    typeof message.summary === 'string' && message.summary ? `: ${message.summary}` : '';
  return `[Background task ${name} ${String(message.status ?? 'finished')}${summary}]`;
}
