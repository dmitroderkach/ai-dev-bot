import type { AnsweringResult } from '../../../utils/claude/ClaudeMessages';

/** The parts of the Agent SDK's stream messages the fast lane reads (the SDK's own union is far wider). */
export interface StreamMessage extends AnsweringResult {
  type: string;
  subtype?: string;
  session_id?: string;
  tools?: string[];
  parent_tool_use_id?: string | null;
  message?: { content?: { type: string; text?: string }[] };
  result?: unknown;
  is_error?: boolean;
  errors?: string[];
  rate_limit_info?: Record<string, unknown>;
}
