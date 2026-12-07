/**
 * Claude Code PreToolUse hook (the worker's ~/.claude/settings.json): text sent to GitHub (gh pr / issue / release /
 * api) or into git history (git commit / tag) must be in English. Reads the hook event on stdin; exit 2 with the
 * reason blocks the call, exit 0 lets it run. Files passed with --body-file / --notes-file / --file / -F are read too.
 */
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { resolve } from 'node:path';
import { projectConfig } from '../../utils/Project';

/**
 * A letter of another script than Latin (Cyrillic, Greek, Arabic, CJK, …): whatever the chat language, such text is
 * not English. A chat language written in Latin script cannot be told from English by its letters.
 */
const NON_LATIN_LETTER = /(?![\p{Script=Latin}])\p{L}/u;
const GITHUB_OR_HISTORY = /\b(gh\s+(pr|issue|release|api)|git\s+(commit|tag))\b/;
const FILE_ARGS = /(?:--body-file|--notes-file|--file|-F)[=\s]+("[^"]+"|'[^']+'|\S+)/g;
const BLOCK = 2;

interface HookEvent {
  tool_name?: string;
  tool_input?: { command?: unknown };
  cwd?: string;
}

/** The text a command sends: the command itself and the files it passes. */
function sentText(command: string, cwd: string): string {
  let text = command;
  for (const match of command.matchAll(FILE_ARGS)) {
    const path = match[1].replace(/^["']|["']$/g, '').replace(/^~(?=\/)/, homedir());
    try {
      text += `\n${readFileSync(resolve(cwd, path), 'utf8')}`;
    } catch {
      // Not a file (e.g. `gh api -F key=value`): the value is in the command text already
      text += '';
    }
  }
  return text;
}

let input = '';
process.stdin.on('data', (data: Buffer) => (input += data.toString()));
process.stdin.on('end', () => {
  let event: HookEvent;
  try {
    event = JSON.parse(input) as HookEvent;
  } catch {
    process.exit(0);
  }
  const command = event?.tool_input?.command;
  if (
    event?.tool_name !== 'Bash' ||
    typeof command !== 'string' ||
    !GITHUB_OR_HISTORY.test(command)
  ) {
    process.exit(0);
  }
  const cwd = event.cwd ?? resolve(homedir(), projectConfig().repoName);
  if (NON_LATIN_LETTER.test(sentText(command, cwd))) {
    console.error(
      'Blocked: text sent to GitHub or into git history must be in English (CLAUDE.md, "Language"). ' +
        'Rewrite the title / body / comment / commit message in English and run the command again. ' +
        'Only your chat answers to the owner are in the chat language.'
    );
    process.exit(BLOCK);
  }
  process.exit(0);
});
